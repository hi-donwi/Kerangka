// Package server provides a standard net/http REST adapter for Kerangka models in Go.
package server

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/hi-donwi/kerangka/sdk/go/pkg/engine"
	"github.com/hi-donwi/kerangka/sdk/go/pkg/kir"
	"github.com/hi-donwi/kerangka/sdk/go/pkg/ports"
)

// DefaultMaxBodyBytes is the largest request body a server reads unless MaxBodyBytes says otherwise.
const DefaultMaxBodyBytes = 1 << 20

// Server is the HTTP server adapter running Kerangka engine and store.
type Server struct {
	// MaxBodyBytes is the largest request body the server reads; a larger one answers 413. Set it
	// before the server takes requests. Zero is DefaultMaxBodyBytes.
	MaxBodyBytes int64

	doc    *kir.Document
	engine *engine.ReferenceEngine
	store  ports.StorePort
	mux    *http.ServeMux
}

// New creates a new Kerangka HTTP Server adapter, on an in-memory store when store is nil.
//
// A *MemoryStore is told the keys that the model declares, and the records it already holds move to
// the address of their key. New panics when two of them have the same key, because only one could be
// served. A store that wraps a MemoryStore is not told: give it one made by NewMemoryStoreFor.
func New(doc *kir.Document, store ports.StorePort) *Server {
	if store == nil {
		store = NewMemoryStore()
	}
	if memory, ok := store.(*MemoryStore); ok {
		memory.keepKeysOf(doc)
	}
	s := &Server{
		doc:    doc,
		engine: engine.New(doc),
		store:  store,
		mux:    http.NewServeMux(),
	}
	s.routes()
	return s
}

// ServeHTTP implements http.Handler.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mux.ServeHTTP(w, r)
}

func (s *Server) routes() {
	s.mux.HandleFunc("GET /health", s.handleHealth)
	s.mux.HandleFunc("GET /api/{entity}", s.handleList)
	s.mux.HandleFunc("POST /api/{entity}", s.handleCreate)
	s.mux.HandleFunc("GET /api/{entity}/{id}", s.handleGet)
	s.mux.HandleFunc("PUT /api/{entity}/{id}", s.handleUpdate)
	s.mux.HandleFunc("DELETE /api/{entity}/{id}", s.handleDelete)
	s.mux.HandleFunc("POST /api/{entity}/{id}/transitions/{transition}", s.handleTransition)
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"status": "ok",
		"app":    s.doc.App,
		"kir":    s.doc.KIR,
	})
}

func (s *Server) handleList(w http.ResponseWriter, r *http.Request) {
	entity, actor, ok := s.open(w, r)
	if !ok || !s.authorizeRead(w, entity, actor) {
		return
	}

	result, err := s.store.Find(r.Context(), entity, nil, ports.QueryOptions{
		TenantID: actor.TenantID,
		Limit:    100,
	})
	if err != nil {
		fail(w, r, err)
		return
	}

	for i, item := range result.Items {
		// The page and the total of a store that does not keep tenants apart count records of
		// others, so leaving those out would still not be the answer.
		if !s.inTenant(entity, item, actor.TenantID) {
			fail(w, r, errOtherTenant)
			return
		}
		result.Items[i] = s.engine.EncodeRecord(entity, item)
	}
	writeJSON(w, http.StatusOK, result)
}

func (s *Server) handleGet(w http.ResponseWriter, r *http.Request) {
	entity, actor, ok := s.open(w, r)
	if !ok || !s.authorizeRead(w, entity, actor) {
		return
	}
	record, ok := s.load(w, r, entity, actor)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, s.engine.EncodeRecord(entity, record))
}

func (s *Server) handleCreate(w http.ResponseWriter, r *http.Request) {
	entity, actor, ok := s.open(w, r)
	if !ok || !s.authorize(w, entity, "create", actor) {
		return
	}
	body, ok := s.readBody(w, r)
	if !ok {
		return
	}

	accepted := s.engine.AcceptWrite(entity, body, engine.WriteContext{TenantID: actor.TenantID})
	if !accepted.OK {
		writeRefusal(w, accepted)
		return
	}
	if s.engine.IsTenantScoped(entity) {
		accepted.Values[s.engine.TenantField(entity)] = actor.TenantID
	}
	record, ok := s.complete(w, entity, accepted.Values, actor, true)
	if !ok {
		return
	}

	created, err := s.store.Create(r.Context(), entity, record, actor.TenantID)
	if errors.Is(err, ports.ErrNotUnique) {
		key := s.doc.Entities[entity].Key
		if key == "" {
			key = "id"
		}
		detail := fmt.Sprintf("Another record of '%s' already has this key", entity)
		writeProblem(w, http.StatusConflict, "NOT_UNIQUE", "Not Unique", detail,
			engine.ValidationError{Field: key, Code: "NOT_UNIQUE", Message: detail})
		return
	}
	if err != nil {
		fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, s.engine.EncodeRecord(entity, created))
}

func (s *Server) handleUpdate(w http.ResponseWriter, r *http.Request) {
	entity, actor, ok := s.open(w, r)
	if !ok || !s.authorize(w, entity, "update", actor) {
		return
	}
	body, ok := s.readBody(w, r)
	if !ok {
		return
	}
	existing, ok := s.load(w, r, entity, actor)
	if !ok {
		return
	}

	accepted := s.engine.AcceptWrite(entity, body, engine.WriteContext{Existing: existing, TenantID: actor.TenantID})
	if !accepted.OK {
		writeRefusal(w, accepted)
		return
	}

	// The record as it will be stored is held to the same rules as a created one; an update
	// used to be written without any validation.
	merged := cloneMap(existing)
	for name, value := range accepted.Values {
		merged[name] = value
	}
	record, ok := s.complete(w, entity, merged, actor, false)
	if !ok {
		return
	}
	if updated, ok := s.save(w, r, entity, existing, record, actor); ok {
		writeJSON(w, http.StatusOK, s.engine.EncodeRecord(entity, updated))
	}
}

func (s *Server) handleDelete(w http.ResponseWriter, r *http.Request) {
	entity, actor, ok := s.open(w, r)
	if !ok || !s.authorize(w, entity, "delete", actor) {
		return
	}
	if _, ok := s.load(w, r, entity, actor); !ok {
		return
	}
	if err := s.store.Delete(r.Context(), entity, r.PathValue("id"), actor.TenantID); err != nil {
		failOrNotFound(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleTransition(w http.ResponseWriter, r *http.Request) {
	entity, actor, ok := s.open(w, r)
	if !ok {
		return
	}
	existing, ok := s.load(w, r, entity, actor)
	if !ok {
		return
	}

	result, err := s.engine.Transition(entity, existing, r.PathValue("transition"), actor.Roles)
	if err != nil || !result.OK {
		status := http.StatusUnprocessableEntity
		switch result.Error {
		case "PERMISSION_DENIED":
			status = http.StatusForbidden
		case "GUARD_UNSUPPORTED", "INVARIANT_UNSUPPORTED":
			status = http.StatusNotImplemented
		}
		detail := result.Message
		if detail == "" && err != nil {
			detail = err.Error()
		}
		writeProblem(w, status, result.Error, "Transition Failed", detail)
		return
	}

	record := s.engine.KeepSystemFields(entity, result.Record, actor, time.Now(), false)
	if updated, ok := s.save(w, r, entity, existing, record, actor); ok {
		writeJSON(w, http.StatusOK, map[string]any{
			"record": s.engine.EncodeRecord(entity, updated),
			"events": result.Events,
		})
	}
}

// open reads who asks for what. It writes the refusal and returns false for an entity the model
// does not have, and for one that belongs to tenants when the request names none: without a tenant
// to narrow by, it would reach the records of all of them.
func (s *Server) open(w http.ResponseWriter, r *http.Request) (string, *engine.ActorContext, bool) {
	entity := r.PathValue("entity")
	if _, ok := s.doc.Entities[entity]; !ok {
		writeProblem(w, http.StatusNotFound, "UNKNOWN_ENTITY", "Entity Not Found", fmt.Sprintf("Unknown entity '%s'", entity))
		return "", nil, false
	}
	actor := &engine.ActorContext{
		ID:       r.Header.Get("X-Actor-Id"),
		TenantID: r.Header.Get("X-Tenant-ID"),
		Roles:    actorRoles(r),
	}
	if actor.TenantID == "" && s.engine.IsTenantScoped(entity) {
		writeProblem(w, http.StatusForbidden, "TENANT_REQUIRED", "Forbidden",
			fmt.Sprintf("'%s' is tenant-scoped and the request established no tenant", entity))
		return "", nil, false
	}
	return entity, actor, true
}

// readBody reads the request body as one JSON object, or writes the refusal and returns false.
func (s *Server) readBody(w http.ResponseWriter, r *http.Request) (map[string]any, bool) {
	limit := s.MaxBodyBytes
	if limit <= 0 {
		limit = DefaultMaxBodyBytes
	}
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		writeProblem(w, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Payload Too Large",
			fmt.Sprintf("The request body is larger than %d bytes.", limit))
		return nil, false
	}
	if err != nil {
		writeProblem(w, http.StatusBadRequest, "INVALID_BODY", "Bad Request", "The request body could not be read.")
		return nil, false
	}
	var value any
	if err := json.Unmarshal(raw, &value); err != nil {
		writeProblem(w, http.StatusBadRequest, "INVALID_JSON", "Bad Request", "The request body is not valid JSON.")
		return nil, false
	}
	body, ok := value.(map[string]any)
	if !ok {
		writeProblem(w, http.StatusBadRequest, "INVALID_BODY", "Bad Request", "The request body must be a JSON object.")
	}
	return body, ok
}

// load is the record of the request's path, when it exists in the caller's tenant.
func (s *Server) load(w http.ResponseWriter, r *http.Request, entity string, actor *engine.ActorContext) (map[string]any, bool) {
	record, err := s.store.Get(r.Context(), entity, r.PathValue("id"), actor.TenantID)
	if err != nil {
		failOrNotFound(w, r, err)
		return nil, false
	}
	if record != nil && !s.inTenant(entity, record, actor.TenantID) {
		logFailure(r, errOtherTenant)
		record = nil
	}
	if record == nil {
		writeNotFound(w, r)
		return nil, false
	}
	return record, true
}

var errOtherTenant = errors.New("the store returned a record that does not carry the tenant it was asked for (see ports.StorePort)")

// inTenant checks the store: a record of a tenant-scoped entity that does not carry the caller's
// tenant is not answered, whatever the store made of the tenant it was given.
func (s *Server) inTenant(entity string, record map[string]any, tenantID string) bool {
	if !s.engine.IsTenantScoped(entity) {
		return true
	}
	owner := record[s.engine.TenantField(entity)]
	return owner != nil && fmt.Sprint(owner) == tenantID
}

// complete adds what the server sets itself to a record, and checks the record as it will be
// stored. It writes the refusal and returns false when the record is not valid.
func (s *Server) complete(w http.ResponseWriter, entity string, record map[string]any, actor *engine.ActorContext, creating bool) (map[string]any, bool) {
	record = s.engine.Compute(entity, s.engine.KeepSystemFields(entity, record, actor, time.Now(), creating))
	result := s.engine.Validate(entity, record)
	if result.Unsupported() {
		writeProblem(w, http.StatusNotImplemented, "UNSUPPORTED", "Not Supported By This Engine",
			fmt.Sprintf("'%s' declares a rule or an invariant that this engine cannot evaluate yet", entity), result.Errors...)
		return nil, false
	}
	if !result.Valid {
		writeProblem(w, http.StatusUnprocessableEntity, "INPUT_INVALID", "Validation Failed",
			"One or more validation constraints were violated", result.Errors...)
		return nil, false
	}
	return record, true
}

// save writes what differs between the record as it was read and as it is to be, so that it does
// not undo what another request, such as a transition, stored in between.
func (s *Server) save(w http.ResponseWriter, r *http.Request, entity string, existing, record map[string]any, actor *engine.ActorContext) (map[string]any, bool) {
	changes := s.engine.Changes(entity, existing, record)
	if len(changes) == 0 {
		return existing, true
	}
	updated, err := s.store.Update(r.Context(), entity, r.PathValue("id"), changes, actor.TenantID)
	if err != nil {
		failOrNotFound(w, r, err)
		return nil, false
	}
	return updated, true
}

// actorRoles reads the caller's roles from X-Actor-Roles, as the TypeScript adapter does.
func actorRoles(r *http.Request) []string {
	var roles []string
	if header := r.Header.Get("X-Actor-Roles"); header != "" {
		for _, role := range strings.Split(header, ",") {
			if role = strings.TrimSpace(role); role != "" {
				roles = append(roles, role)
			}
		}
	}
	return roles
}

// authorize writes the refusal and returns false when the caller may not perform the
// operation: 403 when it is denied, 501 when deciding needs what this engine cannot do yet.
func (s *Server) authorize(w http.ResponseWriter, entity, operation string, actor *engine.ActorContext) bool {
	decision := s.engine.Authorize(entity, operation, actor.Roles)
	if decision.Allowed {
		return true
	}
	if decision.Code == "UNSUPPORTED" {
		writeProblem(w, http.StatusNotImplemented, "UNSUPPORTED", "Not Supported By This Engine", decision.Reason)
		return false
	}
	writeProblem(w, http.StatusForbidden, "PERMISSION_DENIED", "Permission Denied", decision.Reason)
	return false
}

// authorizeRead adds the read filter to the read permission: a filter this engine cannot apply
// refuses the read, because skipping it would return every row (ADR-0040).
func (s *Server) authorizeRead(w http.ResponseWriter, entity string, actor *engine.ActorContext) bool {
	if !s.authorize(w, entity, "read", actor) {
		return false
	}
	if s.engine.HasReadFilter(entity) {
		writeProblem(w, http.StatusNotImplemented, "UNSUPPORTED", "Not Supported By This Engine",
			fmt.Sprintf("'%s' declares a readFilter, which this engine cannot apply yet", entity))
		return false
	}
	return true
}

// writeRefusal answers a write that sets what its caller cannot set (ADR-0056).
func writeRefusal(w http.ResponseWriter, refusal engine.WriteDecision) {
	if refusal.Code == "PERMISSION_DENIED" {
		writeProblem(w, http.StatusForbidden, refusal.Code, "Permission Denied", refusal.Reason)
		return
	}
	writeProblem(w, http.StatusUnprocessableEntity, refusal.Code, "Validation Failed", refusal.Reason, refusal.Errors...)
}

func writeNotFound(w http.ResponseWriter, r *http.Request) {
	writeProblem(w, http.StatusNotFound, "NOT_FOUND", "Not Found",
		fmt.Sprintf("Record '%s' not found in entity '%s'", r.PathValue("id"), r.PathValue("entity")))
}

// fail answers a failure of the store. Its message may hold a connection string, a path, or a
// fragment of SQL: the operator is told, the caller is not.
func fail(w http.ResponseWriter, r *http.Request, err error) {
	logFailure(r, err)
	writeProblem(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Internal Server Error", "The request could not be completed.")
}

func failOrNotFound(w http.ResponseWriter, r *http.Request, err error) {
	if errors.Is(err, ports.ErrNotFound) {
		writeNotFound(w, r)
		return
	}
	fail(w, r, err)
}

func logFailure(r *http.Request, err error) {
	log.Printf("[ERROR] %s %q: %v", r.Method, r.URL.Path, err)
}

func writeJSON(w http.ResponseWriter, status int, data any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(data)
}

// writeProblem answers with an RFC 9457 problem that carries a code of spec/semantics/errors.md,
// and one entry in `errors` for each field that is at fault, in the order that document asks for.
func writeProblem(w http.ResponseWriter, status int, code, title, detail string, errs ...engine.ValidationError) {
	problem := map[string]any{
		"type":   "https://kerangka.dev/errors/" + code,
		"title":  title,
		"status": status,
		"detail": detail,
		"code":   code,
	}
	if len(errs) > 0 {
		errs = slices.Clone(errs)
		// Stable, so that two rules of one field stay in the order of the model.
		slices.SortStableFunc(errs, func(a, b engine.ValidationError) int {
			return cmp.Or(cmp.Compare(a.Field, b.Field), cmp.Compare(a.Code, b.Code))
		})
		fields := make([]map[string]any, len(errs))
		// The same list under the names this server gave it before it had `errors`.
		params := make([]map[string]any, len(errs))
		for i, e := range errs {
			fields[i] = map[string]any{"field": e.Field, "code": e.Code, "message": e.Message}
			params[i] = map[string]any{"name": e.Field, "code": e.Code, "reason": e.Message}
			if e.ID != "" {
				fields[i]["id"] = e.ID
			}
		}
		problem["errors"] = fields
		problem["invalid-params"] = params
	}
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(problem)
}

// MemoryStore is an in-memory thread-safe implementation of ports.StorePort. A record created with
// a tenant is found, changed and deleted only in that tenant, or by a call that names none; one
// created without a tenant belongs to no one, and every call reaches it.
//
// A record is kept under the text of its key, which is the property the model declares once the
// store knows the model (NewMemoryStoreFor, New), and `id` until then. `id` is that text as well,
// unless the entity has a field of that name which is not its key.
type MemoryStore struct {
	mu   sync.RWMutex
	data map[string]map[string]storedRecord // entity -> id -> record
	// generated is the last number handed out as a key, by entity, so that the key of a deleted
	// record is not handed out again.
	generated map[string]int
	entities  map[string]kir.Entity
}

type storedRecord struct {
	tenantID string
	values   map[string]any
}

func (r storedRecord) reachableFrom(tenantID string) bool {
	return r.tenantID == "" || tenantID == "" || r.tenantID == tenantID
}

// NewMemoryStore creates a thread-safe in-memory store.
func NewMemoryStore() *MemoryStore {
	return &MemoryStore{
		data:      make(map[string]map[string]storedRecord),
		generated: make(map[string]int),
	}
}

// NewMemoryStoreFor creates a store that keeps the records of a model under their declared keys.
// New does the same for the store it is given; this is for a host that wraps the store in its own.
func NewMemoryStoreFor(doc *kir.Document) *MemoryStore {
	m := NewMemoryStore()
	m.keepKeysOf(doc)
	return m
}

func (m *MemoryStore) keepKeysOf(doc *kir.Document) {
	m.mu.Lock()
	defer m.mu.Unlock()

	m.entities = doc.Entities
	for entityName, records := range m.data {
		kept := make(map[string]storedRecord, len(records))
		for _, record := range records {
			id := m.identify(entityName, record.values)
			if _, taken := kept[id]; taken {
				panic(fmt.Sprintf("server: the store holds two records of '%s' with the same '%s'", entityName, m.keyOf(entityName)))
			}
			kept[id] = record
		}
		m.data[entityName] = kept
	}
}

func (m *MemoryStore) keyOf(entityName string) string {
	return cmp.Or(m.entities[entityName].Key, "id")
}

// identify returns the address of a record, and writes it to the record. One without a key takes
// the `id` it was given, or else a generated one.
func (m *MemoryStore) identify(entityName string, values map[string]any) string {
	key := m.keyOf(entityName)
	id, _ := engine.KeyText(values[key])
	if id == "" {
		if id, _ = engine.KeyText(values["id"]); id == "" {
			id = m.nextID(entityName)
		}
		values[key] = id
	}
	if _, declared := m.entities[entityName].Fields["id"]; key != "id" && !declared {
		values["id"] = id
	}
	return id
}

// Get implements ports.StorePort.
func (m *MemoryStore) Get(ctx context.Context, entityName string, id string, tenantID string) (map[string]any, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()

	record, ok := m.data[entityName][id]
	if !ok || !record.reachableFrom(tenantID) {
		return nil, nil
	}
	return cloneMap(record.values), nil
}

// Find implements ports.StorePort.
func (m *MemoryStore) Find(ctx context.Context, entityName string, filter map[string]any, opts ports.QueryOptions) (*ports.QueryResult[map[string]any], error) {
	m.mu.RLock()
	defer m.mu.RUnlock()

	var items []map[string]any
	for _, record := range m.data[entityName] {
		if record.reachableFrom(opts.TenantID) {
			items = append(items, cloneMap(record.values))
		}
	}
	return &ports.QueryResult[map[string]any]{
		Items: items,
		Total: len(items),
		Limit: opts.Limit,
	}, nil
}

// Create implements ports.StorePort.
func (m *MemoryStore) Create(ctx context.Context, entityName string, record map[string]any, tenantID string) (map[string]any, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	records, ok := m.data[entityName]
	if !ok {
		records = make(map[string]storedRecord)
		m.data[entityName] = records
	}

	values := cloneMap(record)
	id := m.identify(entityName, values)
	if _, taken := records[id]; taken {
		return nil, ports.ErrNotUnique
	}

	records[id] = storedRecord{tenantID: tenantID, values: values}
	return cloneMap(values), nil
}

// nextID is the first key after every one handed out before that no record has.
func (m *MemoryStore) nextID(entityName string) string {
	for {
		m.generated[entityName]++
		id := fmt.Sprintf("rec-%d", m.generated[entityName])
		if _, taken := m.data[entityName][id]; !taken {
			return id
		}
	}
}

var errKeyChanged = errors.New("the key of a stored record cannot change")

// Update implements ports.StorePort.
func (m *MemoryStore) Update(ctx context.Context, entityName string, id string, patch map[string]any, tenantID string) (map[string]any, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	record, ok := m.data[entityName][id]
	if !ok || !record.reachableFrom(tenantID) {
		return nil, ports.ErrNotFound
	}
	// The record would keep the address of the key it no longer has.
	if value, given := patch[m.keyOf(entityName)]; given {
		if key, _ := engine.KeyText(value); key != id {
			return nil, errKeyChanged
		}
	}
	for k, v := range patch {
		record.values[k] = v
	}
	return cloneMap(record.values), nil
}

// Delete implements ports.StorePort.
func (m *MemoryStore) Delete(ctx context.Context, entityName string, id string, tenantID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()

	record, ok := m.data[entityName][id]
	if !ok || !record.reachableFrom(tenantID) {
		return ports.ErrNotFound
	}
	delete(m.data[entityName], id)
	return nil
}

// Transaction implements ports.StorePort.
func (m *MemoryStore) Transaction(ctx context.Context, fn func(txStore ports.StorePort) error) error {
	return fn(m)
}

func cloneMap(m map[string]any) map[string]any {
	res := make(map[string]any, len(m))
	for k, v := range m {
		res[k] = v
	}
	return res
}
