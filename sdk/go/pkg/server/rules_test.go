package server_test

// Rules and invariants hold for what is stored, whichever request stores it, and one this engine
// cannot evaluate is refused, not skipped (ADR-0008).

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/hi-donwi/kerangka/sdk/go/pkg/kir"
	"github.com/hi-donwi/kerangka/sdk/go/pkg/server"
)

// document reads a model as the compiler writes it.
func document(t *testing.T, text string) *kir.Document {
	t.Helper()
	var doc kir.Document
	if err := json.Unmarshal([]byte(text), &doc); err != nil {
		t.Fatalf("the model is not valid JSON: %v", err)
	}
	return &doc
}

const stockModel = `{
  "kir": "0.1",
  "app": "stock",
  "entities": {
    "Stock": {
      "key": "sku",
      "fields": {
        "sku": {"type": "string", "required": true, "unique": true},
        "name": {"type": "string"},
        "qty": {"type": "int", "required": true},
        "status": {"type": "enum", "values": ["open", "closed"], "default": "open"}
      },
      "rules": [
        {"id": "name-is-short", "field": "name", "message": "At most five characters",
         "check": {"$expr": "<=", "args": [{"$expr": "len", "args": [{"$bind": "name"}]}, {"literal": 5}]}},
        {"id": "qty-positive", "field": "qty", "message": "Quantity must be positive",
         "check": {"$expr": ">", "args": [{"$bind": "qty"}, {"literal": 0}]}}
      ],
      "invariants": [
        {"id": "stock-is-real", "message": "Stock is never negative",
         "assert": {"$expr": ">=", "args": [{"$bind": "qty"}, {"literal": 0}]}},
        {"id": "closed-is-small", "message": "A closed stock holds at most ten",
         "assert": {"$expr": "||", "args": [
           {"$expr": "!=", "args": [{"$bind": "status"}, {"literal": "closed"}]},
           {"$expr": "<=", "args": [{"$bind": "qty"}, {"literal": 10}]}]}}
      ],
      "workflow": {
        "field": "status",
        "states": ["open", "closed"],
        "initial": "open",
        "transitions": {"close": {"from": "open", "to": "closed"}}
      }
    }
  }
}`

func TestACreateIsHeldToRulesAndInvariants(t *testing.T) {
	srv := server.New(document(t, stockModel), nil)
	problem := anonymous.record(t, srv, http.StatusUnprocessableEntity, "POST", "/api/Stock", `{"sku":"A1","name":"Lamp","qty":-5}`)
	if problem["code"] != "INPUT_INVALID" {
		t.Fatalf("expected INPUT_INVALID, got %v", problem)
	}
	got, _ := json.Marshal(problem["errors"])
	want := `[{"code":"INVARIANT_FAILED","field":"","id":"stock-is-real","message":"Stock is never negative"},` +
		`{"code":"RULE_FAILED","field":"qty","id":"qty-positive","message":"Quantity must be positive"}]`
	if string(got) != want {
		t.Fatalf("expected the errors\n%s\ngot\n%s", want, got)
	}
	if list := anonymous.record(t, srv, http.StatusOK, "GET", "/api/Stock", ""); list["Total"] != 0.0 {
		t.Fatalf("a refused record was stored: %v", list)
	}
	anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Stock", `{"sku":"A1","name":"Lamp","qty":5}`)
}

func TestAnUpdateIsHeldToRulesAndInvariants(t *testing.T) {
	srv := server.New(document(t, stockModel), nil)
	created := anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Stock", `{"sku":"A1","qty":5}`)
	path := "/api/Stock/" + created["id"].(string)
	anonymous.refused(t, srv, http.StatusUnprocessableEntity, "INPUT_INVALID", "PUT", path, `{"qty":0}`, "qty:RULE_FAILED")
	if got := anonymous.record(t, srv, http.StatusOK, "GET", path, ""); got["qty"] != 5.0 {
		t.Fatalf("a refused update was stored: %v", got)
	}
}

func TestATransitionIsHeldToTheInvariants(t *testing.T) {
	srv := server.New(document(t, stockModel), nil)
	created := anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Stock", `{"sku":"A1","qty":50}`)
	path := "/api/Stock/" + created["id"].(string)
	problem := anonymous.record(t, srv, http.StatusUnprocessableEntity, "POST", path+"/transitions/close", "")
	if problem["code"] != "INVARIANT_FAILED" || problem["detail"] != "A closed stock holds at most ten" {
		t.Fatalf("expected the invariant to refuse the transition, got %v", problem)
	}
	if got := anonymous.record(t, srv, http.StatusOK, "GET", path, ""); got["status"] != "open" {
		t.Fatalf("the refused transition was stored: %v", got)
	}
	anonymous.record(t, srv, http.StatusOK, "PUT", path, `{"qty":9}`)
	anonymous.record(t, srv, http.StatusOK, "POST", path+"/transitions/close", "")
}

func TestARuleThisEngineCannotEvaluateIsRefusedNotSkipped(t *testing.T) {
	srv := server.New(document(t, `{
	  "kir": "0.1", "app": "orders",
	  "entities": {
	    "Order": {
	      "key": "id",
	      "fields": {"lines": {"type": "json"}, "title": {"type": "string", "required": true}},
	      "rules": [{"id": "has-total", "field": "lines", "message": "An order has a total",
	        "check": {"$expr": ">", "args": [{"$expr": "sum", "args": [{"$bind": "lines"}]}, {"literal": 0}]}}]
	    },
	    "Shipment": {
	      "key": "id",
	      "fields": {"status": {"type": "enum", "values": ["packed", "sent"], "default": "packed"}},
	      "invariants": [{"id": "sent-today", "message": "m",
	        "assert": {"$expr": "isSet", "args": [{"$expr": "today", "args": []}]}}],
	      "workflow": {"field": "status", "states": ["packed", "sent"], "transitions": {"send": {"from": "packed", "to": "sent"}}}
	    }
	  }
	}`), nil)
	// The rest of the record is wrong too, but the record cannot be judged at all.
	anonymous.refused(t, srv, http.StatusNotImplemented, "UNSUPPORTED", "POST", "/api/Order", `{"id":"o-1"}`,
		"lines:RULE_UNSUPPORTED", "title:REQUIRED_FIELD")
	anonymous.refused(t, srv, http.StatusNotImplemented, "UNSUPPORTED", "POST", "/api/Shipment", `{"id":"s-1"}`,
		":INVARIANT_UNSUPPORTED")
}

func TestATransitionWithAnUnsupportedInvariantIsRefused(t *testing.T) {
	doc := document(t, stockModel)
	store := server.NewMemoryStore()
	srv := server.New(doc, store)
	created := anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Stock", `{"sku":"A1","qty":5}`)

	stock := doc.Entities["Stock"]
	stock.Invariants = append(stock.Invariants, map[string]any{"id": "x", "message": "m",
		"assert": map[string]any{"$expr": "today", "args": []any{}}})
	doc.Entities["Stock"] = stock
	path := "/api/Stock/" + created["id"].(string)
	anonymous.refused(t, server.New(doc, store), http.StatusNotImplemented, "INVARIANT_UNSUPPORTED", "POST", path+"/transitions/close", "")
}
