package server_test

// Whatever this server cannot decide (a guard outside the subset it evaluates, a conditional
// permission, a read filter that was not compiled) it must refuse rather than skip: skipping
// grants what the model forbids (ADR-0008, ADR-0044).

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/hi-donwi/kerangka/sdk/go/pkg/kir"
	"github.com/hi-donwi/kerangka/sdk/go/pkg/server"
)

func guardedDocument() *kir.Document {
	return &kir.Document{
		KIR: "0.1",
		App: "fail-closed",
		Entities: map[string]kir.Entity{
			"Invoice": {
				Fields: map[string]any{
					"id":     map[string]any{"type": "string", "required": true},
					"number": map[string]any{"type": "string", "required": true},
					"status": map[string]any{"type": "enum", "values": []any{"draft", "sent"}, "default": "draft"},
				},
				Permissions: map[string]any{
					"read":   []any{"admin", "billing", "viewer"},
					"create": []any{"admin", "billing"},
					"update": map[string]any{"admin": true, "billing": "status == 'draft'"},
					"delete": []any{},
				},
				Workflow: map[string]any{
					"field": "status",
					"transitions": map[string]any{
						"send": map[string]any{"from": "draft", "to": "sent", "when": map[string]any{"$expr": "today", "args": []any{}}},
					},
				},
			},
			"Note": {
				Fields:     map[string]any{"id": map[string]any{"type": "string", "required": true}},
				ReadFilter: []any{"==", []any{"get", "ownerId"}, []any{"actor", "id"}},
			},
			"Draft": {
				Fields:     map[string]any{"id": map[string]any{"type": "string", "required": true}},
				ReadFilter: "ownerId == actor.id",
			},
		},
	}
}

func do(t *testing.T, srv http.Handler, method, path, roles, body string) *httptest.ResponseRecorder {
	t.Helper()
	var reader *bytes.Buffer
	if body != "" {
		reader = bytes.NewBufferString(body)
	} else {
		reader = bytes.NewBufferString("")
	}
	req := httptest.NewRequest(method, path, reader)
	if roles != "" {
		req.Header.Set("X-Actor-Roles", roles)
	}
	w := httptest.NewRecorder()
	srv.ServeHTTP(w, req)
	return w
}

func seeded(t *testing.T) http.Handler {
	t.Helper()
	srv := server.New(guardedDocument(), nil)
	if w := do(t, srv, "POST", "/api/Invoice", "admin", `{"id":"inv-1","number":"A-1","status":"draft"}`); w.Code != http.StatusCreated {
		t.Fatalf("seed: expected 201, got %d: %s", w.Code, w.Body.String())
	}
	return srv
}

func TestCreateRequiresAListedRole(t *testing.T) {
	srv := server.New(guardedDocument(), nil)
	if w := do(t, srv, "POST", "/api/Invoice", "viewer", `{"id":"x","number":"X"}`); w.Code != http.StatusForbidden {
		t.Fatalf("viewer create: expected 403, got %d", w.Code)
	}
	if w := do(t, srv, "POST", "/api/Invoice", "", `{"id":"x","number":"X"}`); w.Code != http.StatusForbidden {
		t.Fatalf("anonymous create: expected 403, got %d", w.Code)
	}
}

func TestUpdateHonoursTheRoleMap(t *testing.T) {
	srv := seeded(t)
	if w := do(t, srv, "PUT", "/api/Invoice/inv-1", "viewer", `{"number":"V"}`); w.Code != http.StatusForbidden {
		t.Fatalf("viewer update: expected 403, got %d", w.Code)
	}
	if w := do(t, srv, "PUT", "/api/Invoice/inv-1", "admin", `{"number":"A-2"}`); w.Code != http.StatusOK {
		t.Fatalf("admin update: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	// billing's grant is a condition this engine cannot evaluate: refused, not guessed.
	if w := do(t, srv, "PUT", "/api/Invoice/inv-1", "billing", `{"number":"B"}`); w.Code != http.StatusNotImplemented {
		t.Fatalf("billing update: expected 501, got %d", w.Code)
	}
}

func TestUpdateIsValidated(t *testing.T) {
	srv := seeded(t)
	if w := do(t, srv, "PUT", "/api/Invoice/inv-1", "admin", `{"number":""}`); w.Code != http.StatusUnprocessableEntity {
		t.Fatalf("invalid update: expected 422, got %d", w.Code)
	}
}

func TestAnEmptyListGrantsNoOne(t *testing.T) {
	srv := seeded(t)
	if w := do(t, srv, "DELETE", "/api/Invoice/inv-1", "admin", ""); w.Code != http.StatusForbidden {
		t.Fatalf("admin delete: expected 403, got %d", w.Code)
	}
}

func TestAGuardIsRefusedNotSkipped(t *testing.T) {
	srv := seeded(t)
	if w := do(t, srv, "POST", "/api/Invoice/inv-1/transitions/send", "admin", ""); w.Code != http.StatusNotImplemented {
		t.Fatalf("guarded transition: expected 501, got %d: %s", w.Code, w.Body.String())
	}
}

func TestAReadFilterThatWasNotCompiledIsRefusedNotSkipped(t *testing.T) {
	srv := server.New(guardedDocument(), nil)
	for _, path := range []string{"/api/Draft", "/api/Draft/n-1"} {
		if w := do(t, srv, "GET", path, "admin", ""); w.Code != http.StatusForbidden || !strings.Contains(w.Body.String(), "READ_FILTER_NOT_COMPILED") {
			t.Errorf("%s: expected 403 READ_FILTER_NOT_COMPILED, got %d: %s", path, w.Code, w.Body)
		}
	}
}

// A model may declare `create`, `update` or `delete` as an action. Its roles hold for the routes that
// write records, and what this engine does not run of it is refused and not skipped (ADR-0064).
func TestADeclaredActionHoldsForTheRoutesThatWrite(t *testing.T) {
	today := map[string]any{"$expr": "today", "args": []any{}}
	fields := map[string]any{"id": map[string]any{"type": "string", "required": true}, "by": map[string]any{"type": "string"}}
	entity := func(actions map[string]any) kir.Entity { return kir.Entity{Fields: fields, Actions: actions} }
	srv := server.New(&kir.Document{KIR: "0.1", App: "declared", Entities: map[string]kir.Entity{
		"Invoice": entity(map[string]any{
			"create": map[string]any{"roles": []any{"system"}},
			"delete": map[string]any{"roles": []any{"admin"}},
		}),
		"Report": entity(map[string]any{
			"create": map[string]any{"do": []any{map[string]any{"set": map[string]any{"by": "actor.id"}}}},
		}),
		"Letter": entity(map[string]any{
			"create": map[string]any{"then": []any{map[string]any{"set": map[string]any{"by": "actor.id"}}}},
		}),
		"Lock": entity(map[string]any{
			"update": map[string]any{"when": today},
			"delete": map[string]any{"when": today},
		}),
	}}, server.NewMemoryStore())

	for _, tc := range []struct {
		method, path, role, body string
		want                     int
	}{
		{"POST", "/api/Invoice", "customer", `{"id":"i-1"}`, http.StatusForbidden},
		{"POST", "/api/Invoice", "", `{"id":"i-1"}`, http.StatusForbidden},
		{"POST", "/api/Invoice", "system", `{"id":"i-1"}`, http.StatusCreated},
		{"DELETE", "/api/Invoice/i-1", "customer", "", http.StatusForbidden},
		{"DELETE", "/api/Invoice/i-1", "admin", "", http.StatusNoContent},
		{"POST", "/api/Report", "admin", `{"id":"r-1"}`, http.StatusNotImplemented},
		{"POST", "/api/Letter", "admin", `{"id":"r-1"}`, http.StatusNotImplemented},
		{"POST", "/api/Lock", "admin", `{"id":"l-1"}`, http.StatusCreated},
		{"PUT", "/api/Lock/l-1", "admin", `{"by":"u-1"}`, http.StatusNotImplemented},
		{"DELETE", "/api/Lock/l-1", "admin", "", http.StatusNotImplemented},
	} {
		if got := do(t, srv, tc.method, tc.path, tc.role, tc.body); got.Code != tc.want {
			t.Errorf("%s %s by %q: got %d, want %d: %s", tc.method, tc.path, tc.role, got.Code, tc.want, got.Body)
		}
	}
}
