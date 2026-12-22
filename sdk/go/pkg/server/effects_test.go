package server_test

// A transition this engine cannot run as the model declares it is refused, and nothing of it is
// stored (ADR-0008).

import (
	"net/http"
	"testing"

	"github.com/hi-donwi/kerangka/sdk/go/pkg/server"
)

const ticketModel = `{
  "kir": "0.1",
  "app": "tickets",
  "entities": {
    "Ticket": {
      "key": "id",
      "fields": {
        "title": {"type": "string"},
        "qty": {"type": "int"},
        "dueOn": {"type": "date"},
        "status": {"type": "enum", "values": ["open", "closed"], "default": "open"}
      },
      "workflow": {
        "field": "status",
        "states": ["open", "closed"],
        "initial": "open",
        "transitions": {
          "guarded": {"from": "open", "to": "closed", "when": "qty > 100"},
          "notify": {"from": "open", "to": "closed", "then": [{"set": {"title": "'Told'"}}, {"call": "notify"}]},
          "schedule": {"from": "open", "to": "closed", "then": [{"set": {"dueOn": "addDays(dueOn, 30)"}}]},
          "misspelt": {"from": "open", "to": "closed", "then": [{"sett": {"title": "'Told'"}}]},
          "close": {"from": "open", "to": "closed", "then": [{"set": {"title": "concat(title, '!')"}}, {"emit": "Closed", "data": {"ticket": "id"}}]}
        }
      }
    }
  }
}`

func TestATransitionThisEngineCannotRunIsRefused(t *testing.T) {
	srv := server.New(document(t, ticketModel), nil)
	anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Ticket", `{"id":"t-1","title":"Lamp","qty":5,"dueOn":"2026-12-24"}`)
	for _, c := range []struct {
		transition string
		status     int
		code       string
	}{
		{"guarded", http.StatusNotImplemented, "GUARD_UNSUPPORTED"},
		{"notify", http.StatusNotImplemented, "STATEMENT_UNSUPPORTED"},
		{"schedule", http.StatusNotImplemented, "STATEMENT_UNSUPPORTED"},
		{"misspelt", http.StatusUnprocessableEntity, "STATEMENT_UNKNOWN"},
	} {
		anonymous.refused(t, srv, c.status, c.code, "POST", "/api/Ticket/t-1/transitions/"+c.transition, "")
		got := anonymous.record(t, srv, http.StatusOK, "GET", "/api/Ticket/t-1", "")
		if got["status"] != "open" || got["title"] != "Lamp" || got["dueOn"] != "2026-12-24" {
			t.Fatalf("%s: a refused transition was stored: %v", c.transition, got)
		}
	}

	got := anonymous.record(t, srv, http.StatusOK, "POST", "/api/Ticket/t-1/transitions/close", "")
	record, _ := got["record"].(map[string]any)
	events, _ := got["events"].([]any)
	if record["title"] != "Lamp!" || record["status"] != "closed" || len(events) != 1 {
		t.Fatalf("expected the transition to run, got %v", got)
	}
	if data := events[0].(map[string]any)["data"].(map[string]any); data["ticket"] != "t-1" {
		t.Fatalf("expected the event to name the ticket, got %v", data)
	}
}
