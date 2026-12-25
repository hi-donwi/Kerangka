package server_test

// What a caller may set on a record, and whose records it may reach (ADR-0056). The cases follow
// packages/server/test/write-boundary.test.ts, which holds the TypeScript servers to the same.

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/hi-donwi/kerangka/sdk/go/pkg/kir"
	"github.com/hi-donwi/kerangka/sdk/go/pkg/ports"
	"github.com/hi-donwi/kerangka/sdk/go/pkg/server"
)

type caller struct{ tenant, id string }

var (
	alpha     = caller{tenant: "A", id: "u-a"}
	beta      = caller{tenant: "B", id: "u-b"}
	anonymous = caller{}
)

func (c caller) send(t *testing.T, srv http.Handler, method, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if c.tenant != "" {
		req.Header.Set("X-Tenant-ID", c.tenant)
	}
	if c.id != "" {
		req.Header.Set("X-Actor-Id", c.id)
	}
	w := httptest.NewRecorder()
	srv.ServeHTTP(w, req)
	return w
}

// record sends a request that must answer with status, and returns the body as an object.
func (c caller) record(t *testing.T, srv http.Handler, status int, method, path, body string) map[string]any {
	t.Helper()
	w := c.send(t, srv, method, path, body)
	if w.Code != status {
		t.Fatalf("%s %s %s: expected %d, got %d: %s", method, path, body, status, w.Code, w.Body.String())
	}
	if w.Body.Len() == 0 {
		return nil
	}
	var out map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatalf("%s %s: the answer is not a JSON object: %v", method, path, err)
	}
	return out
}

// refused is record for a problem: it also checks the code, and "field:CODE" of each error.
func (c caller) refused(t *testing.T, srv http.Handler, status int, code, method, path, body string, fields ...string) {
	t.Helper()
	problem := c.record(t, srv, status, method, path, body)
	if problem["code"] != code {
		t.Fatalf("%s %s %s: expected code %s, got %v", method, path, body, code, problem)
	}
	var got []string
	errs, _ := problem["errors"].([]any)
	for _, raw := range errs {
		e, _ := raw.(map[string]any)
		got = append(got, e["field"].(string)+":"+e["code"].(string))
	}
	if len(fields) > 0 && strings.Join(got, " ") != strings.Join(fields, " ") {
		t.Fatalf("%s %s %s: expected errors %v, got %v", method, path, body, fields, got)
	}
}

// tenantDocument is shaped as the compiler writes a model with multitenancy: the key and the tenant
// are not among the fields, and a trait marks what the server keeps as `system`.
func tenantDocument() *kir.Document {
	workflow := map[string]any{
		"field":   "status",
		"states":  []any{"draft", "submitted", "approved"},
		"initial": "draft",
		"transitions": map[string]any{
			"submit": map[string]any{"from": "draft", "to": "submitted"},
		},
	}
	status := map[string]any{"type": "enum", "values": []any{"draft", "submitted", "approved"}, "default": "draft"}
	return &kir.Document{
		KIR:          "0.1",
		App:          "write-boundary",
		Multitenancy: map[string]any{"strategy": "discriminator", "field": "orgId"},
		Entities: map[string]kir.Entity{
			"Leave": {
				Key: "id",
				Fields: map[string]any{
					"title":  map[string]any{"type": "string", "required": true},
					"cost":   map[string]any{"type": "decimal", "scale": float64(2)},
					"days":   map[string]any{"type": "int"},
					"status": status,
				},
				Workflow: workflow,
			},
			// With the fields that std:auditable adds.
			"Contract": {
				Key: "id",
				Fields: map[string]any{
					"title":     map[string]any{"type": "string", "required": true},
					"status":    status,
					"createdAt": map[string]any{"type": "datetime", "required": true, "system": true, "immutable": true, "default": "now()"},
					"createdBy": map[string]any{"type": "string", "required": true, "system": true, "immutable": true, "default": "actor.id"},
					"updatedBy": map[string]any{"type": "string", "required": true, "system": true, "default": "actor.id"},
				},
				Workflow: workflow,
			},
			"Item": {
				Key: "sku",
				Fields: map[string]any{
					"sku":  map[string]any{"type": "string", "required": true, "unique": true},
					"name": map[string]any{"type": "string", "required": true},
				},
			},
		},
	}
}

func withLeave(t *testing.T) http.Handler {
	t.Helper()
	srv := server.New(tenantDocument(), nil)
	alpha.record(t, srv, http.StatusCreated, "POST", "/api/Leave", `{"id":"l-1","title":"One"}`)
	return srv
}

func TestAnUpdateDoesNotMoveTheWorkflowState(t *testing.T) {
	srv := server.New(sampleDocument(), nil)
	alpha.record(t, srv, 201, "POST", "/api/Task", `{"id":"1","title":"One"}`)
	alpha.refused(t, srv, 422, "INPUT_INVALID", "PUT", "/api/Task/1", `{"status":"COMPLETED"}`, "status:READ_ONLY_FIELD")
	alpha.refused(t, srv, 422, "INPUT_INVALID", "PUT", "/api/Task/1", `{"status":null}`, "status:READ_ONLY_FIELD")
	if got := alpha.record(t, srv, 200, "GET", "/api/Task/1", ""); got["status"] != "PENDING" {
		t.Fatalf("the state moved without its transition: %v", got)
	}
}

func TestACreateStartsInAStartingState(t *testing.T) {
	srv := server.New(sampleDocument(), nil)
	alpha.refused(t, srv, 422, "INPUT_INVALID", "POST", "/api/Task", `{"id":"1","title":"One","status":"COMPLETED","nosuch":1}`,
		"nosuch:UNKNOWN_FIELD", "status:READ_ONLY_FIELD")
	alpha.record(t, srv, 404, "GET", "/api/Task/1", "")
	alpha.record(t, srv, 201, "POST", "/api/Task", `{"id":"1","title":"One","status":"PENDING"}`)
}

func TestAnUndeclaredFieldIsNamedAndNothingIsStored(t *testing.T) {
	srv := withLeave(t)
	alpha.refused(t, srv, 422, "INPUT_INVALID", "PUT", "/api/Leave/l-1", `{"title":"Changed","evil":"1"}`, "evil:UNKNOWN_FIELD")
	alpha.refused(t, srv, 422, "INPUT_INVALID", "POST", "/api/Leave", `{"id":"l-2","title":"Two","titel":"typo"}`, "titel:UNKNOWN_FIELD")
	if got := alpha.record(t, srv, 200, "GET", "/api/Leave/l-1", ""); got["title"] != "One" {
		t.Fatalf("a refused update was stored: %v", got)
	}
}

func TestAnUpdateDoesNotChangeTheKey(t *testing.T) {
	srv := withLeave(t)
	alpha.refused(t, srv, 422, "INPUT_INVALID", "PUT", "/api/Leave/l-1", `{"id":"l-9"}`, "id:READ_ONLY_FIELD")

	item := alpha.record(t, srv, 201, "POST", "/api/Item", `{"sku":"s-1","name":"Bolt"}`)
	alpha.refused(t, srv, 422, "INPUT_INVALID", "PUT", "/api/Item/"+item["id"].(string), `{"sku":"s-2"}`, "sku:READ_ONLY_FIELD")
}

func TestACreateDoesNotReplaceARecord(t *testing.T) {
	srv := withLeave(t)
	alpha.record(t, srv, 200, "POST", "/api/Leave/l-1/transitions/submit", "")
	for _, who := range []caller{alpha, beta} {
		who.refused(t, srv, 409, "NOT_UNIQUE", "POST", "/api/Leave", `{"id":"l-1","title":"Mine now"}`)
	}
	if got := alpha.record(t, srv, 200, "GET", "/api/Leave/l-1", ""); got["title"] != "One" || got["status"] != "submitted" {
		t.Fatalf("a create replaced the record: %v", got)
	}
}

func TestAGeneratedKeyIsNotHandedOutTwice(t *testing.T) {
	srv := server.New(tenantDocument(), nil)
	first := alpha.record(t, srv, 201, "POST", "/api/Leave", `{"title":"One"}`)
	second := alpha.record(t, srv, 201, "POST", "/api/Leave", `{"title":"Two"}`)
	alpha.record(t, srv, 204, "DELETE", "/api/Leave/"+first["id"].(string), "")
	third := alpha.record(t, srv, 201, "POST", "/api/Leave", `{"title":"Three"}`)
	if third["id"] == first["id"] || third["id"] == second["id"] {
		t.Fatalf("the key %v was handed out before", third["id"])
	}
}

func TestACallerDoesNotChooseTheTenant(t *testing.T) {
	srv := withLeave(t)
	for _, name := range []string{"orgId", "org_id", "tenantId", "tenant_id"} {
		alpha.refused(t, srv, 403, "PERMISSION_DENIED", "PUT", "/api/Leave/l-1", `{"`+name+`":"B"}`)
		alpha.refused(t, srv, 403, "PERMISSION_DENIED", "POST", "/api/Leave", `{"id":"l-2","title":"Two","`+name+`":"B"}`)
	}
	alpha.record(t, srv, 200, "PUT", "/api/Leave/l-1", `{"orgId":"A","title":"One b"}`)

	// Not even where the model has no tenants.
	open := server.New(sampleDocument(), nil)
	alpha.record(t, open, 201, "POST", "/api/Task", `{"id":"1","title":"One"}`)
	alpha.refused(t, open, 403, "PERMISSION_DENIED", "PUT", "/api/Task/1", `{"tenantId":"B"}`)
	beta.refused(t, open, 404, "NOT_FOUND", "GET", "/api/Task/1", "")
}

func TestARecordStaysInItsTenant(t *testing.T) {
	srv := withLeave(t)
	beta.record(t, srv, 201, "POST", "/api/Leave", `{"id":"l-b","title":"Of B"}`)

	beta.refused(t, srv, 404, "NOT_FOUND", "GET", "/api/Leave/l-1", "")
	beta.refused(t, srv, 404, "NOT_FOUND", "PUT", "/api/Leave/l-1", `{"title":"Taken"}`)
	beta.refused(t, srv, 404, "NOT_FOUND", "DELETE", "/api/Leave/l-1", "")
	beta.refused(t, srv, 404, "NOT_FOUND", "POST", "/api/Leave/l-1/transitions/submit", "")

	listed := beta.record(t, srv, 200, "GET", "/api/Leave", "")
	items, _ := listed["Items"].([]any)
	if len(items) != 1 || listed["Total"] != float64(1) || items[0].(map[string]any)["id"] != "l-b" {
		t.Fatalf("tenant B lists more than its own records: %v", listed)
	}
	got := alpha.record(t, srv, 200, "GET", "/api/Leave/l-1", "")
	if got["title"] != "One" || got["status"] != "draft" || got["orgId"] != "A" {
		t.Fatalf("tenant A's record was changed: %v", got)
	}
}

func TestATenantScopedEntityNeedsATenant(t *testing.T) {
	srv := withLeave(t)
	for _, request := range [][3]string{
		{"GET", "/api/Leave", ""},
		{"GET", "/api/Leave/l-1", ""},
		{"POST", "/api/Leave", `{"id":"l-2","title":"Two"}`},
		{"PUT", "/api/Leave/l-1", `{"title":"Taken"}`},
		{"DELETE", "/api/Leave/l-1", ""},
		{"POST", "/api/Leave/l-1/transitions/submit", ""},
	} {
		anonymous.refused(t, srv, 403, "TENANT_REQUIRED", request[0], request[1], request[2])
	}
	alpha.record(t, srv, 200, "GET", "/api/Leave/l-1", "")
}

// tenantBlindStore is a store that never looks at the tenant it is given.
type tenantBlindStore struct{ ports.StorePort }

func (s tenantBlindStore) Get(ctx context.Context, entity, id, _ string) (map[string]any, error) {
	return s.StorePort.Get(ctx, entity, id, "")
}

func (s tenantBlindStore) Find(ctx context.Context, entity string, filter map[string]any, opts ports.QueryOptions) (*ports.QueryResult[map[string]any], error) {
	opts.TenantID = ""
	return s.StorePort.Find(ctx, entity, filter, opts)
}

func TestAStoreThatIgnoresTheTenantDoesNotOpenIt(t *testing.T) {
	srv := server.New(tenantDocument(), tenantBlindStore{server.NewMemoryStore()})
	alpha.record(t, srv, 201, "POST", "/api/Leave", `{"id":"l-1","title":"Secret of A"}`)
	alpha.record(t, srv, 200, "GET", "/api/Leave/l-1", "")

	beta.refused(t, srv, 404, "NOT_FOUND", "GET", "/api/Leave/l-1", "")
	beta.refused(t, srv, 404, "NOT_FOUND", "PUT", "/api/Leave/l-1", `{"title":"Taken"}`)
	beta.refused(t, srv, 404, "NOT_FOUND", "DELETE", "/api/Leave/l-1", "")
	// Its page and its total count other tenants' records, so there is no right answer to give.
	beta.refused(t, srv, 500, "INTERNAL_ERROR", "GET", "/api/Leave", "")
	if w := beta.send(t, srv, "GET", "/api/Leave", ""); strings.Contains(w.Body.String(), "Secret of A") {
		t.Fatalf("tenant B was answered with a record of tenant A: %s", w.Body.String())
	}
}

func TestWhatTheServerKeepsIsNotTheCallersToSet(t *testing.T) {
	srv := server.New(tenantDocument(), nil)
	forged := `"createdBy":"boss","updatedBy":"boss","createdAt":"2001-01-01T00:00:00Z","version":404040,"deleted":true,"created_by":"boss"`
	created := alpha.record(t, srv, 201, "POST", "/api/Contract", `{"id":"c-1","title":"One",`+forged+`}`)
	if created["createdBy"] != "u-a" || created["updatedBy"] != "u-a" {
		t.Fatalf("the create is not signed by its caller: %v", created)
	}
	updated := caller{tenant: "A", id: "u-2"}.record(t, srv, 200, "PUT", "/api/Contract/c-1", `{"title":"One b",`+forged+`}`)
	if updated["createdBy"] != "u-a" || updated["updatedBy"] != "u-2" || updated["createdAt"] != created["createdAt"] {
		t.Fatalf("the update did not keep who created the record, or who changed it: %v", updated)
	}
	text := alpha.send(t, srv, "GET", "/api/Contract/c-1", "").Body.String()
	// No value here may be part of a time of day, for the answer has two.
	for _, value := range []string{"boss", "2001-01-01", "404040", "deleted", "now()", "actor.id"} {
		if strings.Contains(text, value) {
			t.Fatalf("%q was stored: %s", value, text)
		}
	}
	moved := caller{tenant: "A", id: "u-3"}.record(t, srv, 200, "POST", "/api/Contract/c-1/transitions/submit", "")
	if record, _ := moved["record"].(map[string]any); record["updatedBy"] != "u-3" || record["createdBy"] != "u-a" {
		t.Fatalf("the transition is not signed by its caller: %v", moved)
	}

	// A record that must be signed is not stored when no one is there to sign it.
	caller{tenant: "A"}.refused(t, srv, 422, "INPUT_INVALID", "POST", "/api/Contract", `{"id":"c-2","title":"Two"}`,
		"createdBy:REQUIRED_FIELD", "updatedBy:REQUIRED_FIELD")
}

func TestAComputedFieldIsNotTheCallersToSet(t *testing.T) {
	compute := map[string]any{"type": "call", "func": "sum", "args": []any{map[string]any{"type": "ref", "name": "lines"}}}
	doc := &kir.Document{KIR: "0.1", App: "computed", Entities: map[string]kir.Entity{
		"Order": {Fields: map[string]any{
			"lines": map[string]any{"type": "list"},
			"total": map[string]any{"type": "decimal", "scale": float64(2), "compute": compute},
			// An expression this engine does not compute: absent is right, the caller's value is not.
			"margin": map[string]any{"type": "decimal", "scale": float64(2), "compute": map[string]any{"$expr": "*", "args": []any{}}},
		}},
	}}
	srv := server.New(doc, nil)
	lines := `"lines":[{"qty":2,"unitPrice":5}]`
	alpha.record(t, srv, 201, "POST", "/api/Order", `{"id":"o-1","total":1,"margin":99,`+lines+`}`)
	alpha.record(t, srv, 200, "PUT", "/api/Order/o-1", `{"total":1,"margin":99,"lines":[{"qty":3,"unitPrice":5}]}`)
	got := alpha.record(t, srv, 200, "GET", "/api/Order/o-1", "")
	if got["total"] != "15.00" || got["margin"] != nil {
		t.Fatalf("a computed field holds what the caller sent, or what it was before the update: %v", got)
	}
}

func TestARecordCanBeSentBackWhole(t *testing.T) {
	srv := server.New(tenantDocument(), nil)
	alpha.record(t, srv, 201, "POST", "/api/Leave", `{"id":"l-1","title":"One","cost":"12.50","days":3}`)
	for _, title := range []string{"One b", "One c"} {
		read := alpha.record(t, srv, 200, "GET", "/api/Leave/l-1", "")
		read["title"] = title
		body, err := json.Marshal(read)
		if err != nil {
			t.Fatal(err)
		}
		if got := alpha.record(t, srv, 200, "PUT", "/api/Leave/l-1", string(body)); got["title"] != title || got["cost"] != "12.50" {
			t.Fatalf("expected the title %q and the cost 12.50, got %v", title, got)
		}
		if title == "One b" {
			alpha.record(t, srv, 200, "POST", "/api/Leave/l-1/transitions/submit", "")
		}
	}
	if got := alpha.record(t, srv, 200, "GET", "/api/Leave/l-1", ""); got["status"] != "submitted" {
		t.Fatalf("the state did not survive the update: %v", got)
	}
}

// interleavedStore runs a request of its own between the read and the write of an update.
type interleavedStore struct {
	ports.StorePort
	between func()
}

func (s *interleavedStore) Update(ctx context.Context, entity, id string, patch map[string]any, tenantID string) (map[string]any, error) {
	if between := s.between; between != nil {
		s.between = nil
		between()
	}
	return s.StorePort.Update(ctx, entity, id, patch, tenantID)
}

func TestAnUpdateDoesNotUndoATransitionThatRanMeanwhile(t *testing.T) {
	store := &interleavedStore{StorePort: server.NewMemoryStore()}
	srv := server.New(tenantDocument(), store)
	alpha.record(t, srv, 201, "POST", "/api/Leave", `{"id":"l-1","title":"One"}`)
	store.between = func() {
		alpha.record(t, srv, 200, "POST", "/api/Leave/l-1/transitions/submit", "")
	}
	alpha.record(t, srv, 200, "PUT", "/api/Leave/l-1", `{"title":"One b"}`)
	if got := alpha.record(t, srv, 200, "GET", "/api/Leave/l-1", ""); got["status"] != "submitted" || got["title"] != "One b" {
		t.Fatalf("the update wrote back the state it had read: %v", got)
	}
}
