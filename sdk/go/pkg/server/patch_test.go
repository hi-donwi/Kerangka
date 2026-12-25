package server_test

// PATCH as RFC 7396 (ADR-0070). The cases follow packages/server/test/rest-parity.test.ts.

import (
	"net/http"
	"reflect"
	"testing"

	"github.com/hi-donwi/kerangka/sdk/go/pkg/kir"
	"github.com/hi-donwi/kerangka/sdk/go/pkg/server"
)

func patchDocument() *kir.Document {
	return &kir.Document{
		KIR: "0.1",
		App: "patch",
		Types: map[string]any{
			"Price": map[string]any{"fields": map[string]any{
				"amount": map[string]any{"type": "decimal", "scale": 2.0, "required": true},
				"note":   map[string]any{"type": "string"},
			}},
		},
		Entities: map[string]kir.Entity{
			"Order": {Fields: map[string]any{
				"id":    map[string]any{"type": "string", "required": true},
				"title": map[string]any{"type": "string", "required": true},
				"memo":  map[string]any{"type": "string"},
				"total": map[string]any{"type": "decimal", "scale": 2.0},
				"fee":   map[string]any{"type": "Price"},
				"tags":  map[string]any{"type": "list", "element": "string"},
				"meta":  map[string]any{"type": "json"},
			}},
		},
	}
}

func TestPatch(t *testing.T) {
	srv := server.New(patchDocument(), nil)
	anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Order",
		`{"id":"o-1","title":"One","memo":"keep","total":"10","fee":{"amount":"1","note":"x"},"tags":["a","b"],"meta":{"a":{"b":1,"c":2}}}`)

	got := anonymous.record(t, srv, http.StatusOK, "PATCH", "/api/Order/o-1",
		`{"title":"Two","memo":null,"total":11.5,"fee":{"note":null},"tags":["c"],"meta":{"a":{"b":null,"d":3},"e":null}}`)
	want := map[string]any{
		"id": "o-1", "title": "Two", "memo": nil, "total": "11.50",
		"fee": map[string]any{"amount": "1.00"}, "tags": []any{"c"},
		"meta": map[string]any{"a": map[string]any{"c": 2.0, "d": 3.0}},
	}
	for name, value := range want {
		if !reflect.DeepEqual(got[name], value) {
			t.Errorf("%s: expected %#v, got %#v", name, value, got[name])
		}
	}

	anonymous.refused(t, srv, http.StatusUnprocessableEntity, "INPUT_INVALID", "PATCH", "/api/Order/o-1", `{"title":null}`)
	anonymous.refused(t, srv, http.StatusUnprocessableEntity, "INPUT_INVALID", "PATCH", "/api/Order/o-1", `{"fee":{"amount":null}}`)
	anonymous.refused(t, srv, http.StatusUnprocessableEntity, "INPUT_INVALID", "PATCH", "/api/Order/o-1", `{"nothing":null}`, "nothing:UNKNOWN_FIELD")
	anonymous.refused(t, srv, http.StatusBadRequest, "INVALID_BODY", "PATCH", "/api/Order/o-1", `[]`)
	anonymous.refused(t, srv, http.StatusNotFound, "NOT_FOUND", "PATCH", "/api/Order/none", `{"title":"No"}`)
	if now := anonymous.record(t, srv, http.StatusOK, "GET", "/api/Order/o-1", ""); now["title"] != "Two" {
		t.Errorf("a refused patch changed the record: %v", now)
	}
}

func TestMethodNotAllowedNamesTheAllowedOnes(t *testing.T) {
	srv := server.New(patchDocument(), nil)
	w := anonymous.send(t, srv, "POST", "/api/Order/o-1", "{}")
	if allow := w.Header().Get("Allow"); w.Code != http.StatusMethodNotAllowed || allow != "DELETE, GET, HEAD, PATCH, PUT" {
		t.Fatalf("expected 405 with the methods of the route, got %d %q", w.Code, allow)
	}
}
