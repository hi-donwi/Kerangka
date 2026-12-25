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
