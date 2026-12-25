package server_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/hi-donwi/kerangka/sdk/go/pkg/kir"
	"github.com/hi-donwi/kerangka/sdk/go/pkg/server"
)

// tips is a model in which a visitor may create what only its handler and a lead may read.
func tips() *kir.Document {
	has := func(role string) []any { return []any{"in", []any{"literal", role}, []any{"actor", "roles"}} }
	own := []any{"==", []any{"get", "handlerId"}, []any{"actor", "id"}}
	return &kir.Document{KIR: "0.1", App: "tips", Entities: map[string]kir.Entity{"Tip": {
		Key: "number",
		Fields: map[string]any{
			"number":    map[string]any{"type": "string", "required": true},
			"handlerId": map[string]any{"type": "string"},
			"text":      map[string]any{"type": "string"},
			"state":     map[string]any{"type": "string", "default": "new"},
		},
		Permissions: map[string]any{
			"create": []any{"public"},
			"read":   map[string]any{"handler": true, "lead": true},
			"update": []any{"handler"},
		},
		ReadFilter: []any{"or", []any{"not", has("handler")}, has("lead"), []any{"and", has("handler"), own}},
		Workflow: map[string]any{
			"field":   "state",
			"initial": "new",
			"transitions": map[string]any{"open": map[string]any{
				"from": "new", "to": "open",
				"then": []any{map[string]any{"emit": "TipOpened", "data": map[string]any{"text": "text"}}},
			}},
		},
	}}}
}

func TestAnAnswerToAChangeHoldsWhatItsCallerMayRead(t *testing.T) {
	srv := server.New(tips(), nil)
	ask := func(method, path, id, role, body string) map[string]any {
		t.Helper()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("X-Actor-Id", id)
		req.Header.Set("X-Actor-Roles", role)
		w := httptest.NewRecorder()
		srv.ServeHTTP(w, req)
		if w.Code != http.StatusOK && w.Code != http.StatusCreated {
			t.Fatalf("%s %s: %d: %s", method, path, w.Code, w.Body)
		}
		var got map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
			t.Fatal(err)
		}
		return got
	}
	onlyKey := func(got map[string]any) {
		t.Helper()
		if len(got) != 1 || got["number"] != "t1" {
			t.Errorf("want the key alone, got %v", got)
		}
	}

	onlyKey(ask("POST", "/api/Tip", "", "public", `{"number":"t1","handlerId":"ann","text":"By the pier"}`))
	onlyKey(ask("PUT", "/api/Tip/t1", "bob", "handler", `{"text":"By the dam"}`))
	onlyKey(ask("PATCH", "/api/Tip/t1", "bob", "handler", `{"text":"By the dam"}`))
	if got := ask("PATCH", "/api/Tip/t1", "ann", "handler", `{"text":"By the lock"}`); got["text"] != "By the lock" {
		t.Errorf("its handler may read it, got %v", got)
	}

	opened := ask("POST", "/api/Tip/t1/transitions/open", "bob", "handler", "")
	onlyKey(opened["record"].(map[string]any))
	events := opened["events"].([]any)
	if event := events[0].(map[string]any); len(events) != 1 || event["name"] != "TipOpened" || event["data"] != nil {
		t.Errorf("want an event without its data, got %v", events)
	}
}

// staff is a model in which a salary is not for everyone who may read or change a person.
func staff() *kir.Document {
	return &kir.Document{KIR: "0.1", App: "staff", Entities: map[string]kir.Entity{"Person": {
		Key: "id",
		Fields: map[string]any{
			"id":      map[string]any{"type": "string", "required": true},
			"ownerId": map[string]any{"type": "string"},
			"name":    map[string]any{"type": "string"},
			"state":   map[string]any{"type": "string", "default": "active"},
			"salary": map[string]any{"type": "decimal", "precision": 12, "scale": 2, "permissions": map[string]any{
				"read":   map[string]any{"hr": true, "clerk": "ownerId == actor.id && actor.id != null"},
				"create": []any{"hr"},
				"update": []any{"hr"},
			}},
		},
		Workflow: map[string]any{
			"field":   "state",
			"initial": "active",
			"transitions": map[string]any{"leave": map[string]any{
				"from": "active", "to": "gone",
				"then": []any{map[string]any{"emit": "PersonLeft", "data": map[string]any{"salary": "salary"}}},
			}},
		},
	}}}
}

func TestAFieldIsReadAndSetByWhomItsPermissionsName(t *testing.T) {
	srv := server.New(staff(), nil)
	ask := func(method, path, id, role, body string) (int, map[string]any) {
		t.Helper()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("X-Actor-Id", id)
		req.Header.Set("X-Actor-Roles", role)
		w := httptest.NewRecorder()
		srv.ServeHTTP(w, req)
		var got map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
			t.Fatal(err)
		}
		return w.Code, got
	}
	salary := func(want any) func(int, map[string]any) {
		return func(code int, got map[string]any) {
			t.Helper()
			if value, shown := got["salary"]; code >= 300 || value != want || shown != (want != nil) {
				t.Errorf("want the salary %v, got %d %v", want, code, got)
			}
		}
	}
	refused := func(code int, got map[string]any) {
		t.Helper()
		errs, _ := got["errors"].([]any)
		if code != http.StatusForbidden || got["code"] != "PERMISSION_DENIED" || len(errs) != 1 || errs[0].(map[string]any)["field"] != "salary" {
			t.Errorf("want a refusal that names the salary, got %d %v", code, got)
		}
	}

	salary("4000.00")(ask("POST", "/api/Person", "ann", "hr", `{"id":"p1","ownerId":"bob","name":"Bob","salary":"4000.00"}`))
	refused(ask("POST", "/api/Person", "cid", "clerk", `{"id":"p2","salary":"1.00"}`))
	salary(nil)(ask("POST", "/api/Person", "cid", "clerk", `{"id":"p2","name":"Cid"}`))

	salary("4000.00")(ask("GET", "/api/Person/p1", "bob", "clerk", ""))
	salary(nil)(ask("GET", "/api/Person/p1", "cid", "clerk", ""))
	_, list := ask("GET", "/api/Person", "cid", "clerk", "")
	for _, item := range list["Items"].([]any) {
		salary(nil)(http.StatusOK, item.(map[string]any))
	}

	// Its owner reads the salary, and may send the record back as it was read.
	salary("4000.00")(ask("PUT", "/api/Person/p1", "bob", "clerk", `{"name":"Rob","salary":"4000.00"}`))
	refused(ask("PATCH", "/api/Person/p1", "bob", "clerk", `{"salary":"9000.00"}`))
	// Who does not read it is not told whether a guess is right.
	refused(ask("PATCH", "/api/Person/p1", "cid", "clerk", `{"salary":"4000.00"}`))
	refused(ask("PATCH", "/api/Person/p1", "cid", "clerk", `{"salary":"4001.00"}`))
	salary(nil)(ask("PATCH", "/api/Person/p1", "cid", "clerk", `{"name":"Bob"}`))
	salary("4500.00")(ask("PATCH", "/api/Person/p1", "ann", "hr", `{"salary":"4500.00"}`))

	_, left := ask("POST", "/api/Person/p1/transitions/leave", "cid", "clerk", "")
	salary(nil)(http.StatusOK, left["record"].(map[string]any))
	if event := left["events"].([]any)[0].(map[string]any); event["name"] != "PersonLeft" || event["data"] != nil {
		t.Errorf("want an event without its data, got %v", event)
	}
}
