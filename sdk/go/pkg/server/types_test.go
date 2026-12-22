package server_test

// The types, bounds and formats that the model declares hold for what a request stores (ADR-0054).

import (
	"net/http"
	"regexp"
	"testing"

	"github.com/hi-donwi/kerangka/sdk/go/pkg/server"
)

const bookingModel = `{
  "kir": "0.1",
  "app": "booking",
  "entities": {
    "Booking": {
      "key": "id",
      "fields": {
        "guests": {"type": "int", "min": 1, "max": 8},
        "email": {"type": "email"},
        "arrival": {"type": "date"},
        "requestedAt": {"type": "datetime", "default": "now()"},
        "requestedOn": {"type": "date", "default": "today()"},
        "rooms": {"type": "list", "element": {"type": "ref", "target": "Room"}}
      }
    },
    "Room": {"embedded": true, "fields": {"beds": {"type": "int", "min": 1}, "rate": {"type": "decimal", "scale": 2}}},
    "Reminder": {"key": "id", "fields": {"dueOn": {"type": "date", "default": "addDays(today(), 30)"}, "note": {"type": "string"}}},
    "Claim": {"key": "id", "fields": {"owner": {"type": "uuid", "default": "actor.id"}, "note": {"type": "string"}}},
    "Seat": {"key": "number", "fields": {"number": {"type": "int"}, "note": {"type": "string"}}},
    "Pass": {"key": "code", "fields": {"code": {"type": "uuid"}, "note": {"type": "string"}}},
    "Route": {
      "key": "id",
      "fields": {
        "days": {"type": "int"},
        "approver": {"type": "string", "compute": {"type": "call", "func": "routing", "args": [{"type": "ref", "name": "days"}]}}
      }
    }
  },
  "decisions": {"routing": {
    "inputs": [{"name": "days", "type": "int"}],
    "outputs": [{"name": "approver", "type": "string"}],
    "rows": [{"days": "<= 3", "approver": "lead"}, {"days": "> 3", "approver": "head"}]
  }}
}`

func TestAWriteIsHeldToTheDeclaredTypes(t *testing.T) {
	srv := server.New(document(t, bookingModel), nil)
	const wrong = `{"guests":"many","email":"nobody","arrival":"soon","rooms":[{"beds":0}]}`
	fields := []string{"arrival:TYPE_MISMATCH", "email:INVALID_FORMAT", "guests:TYPE_MISMATCH", "rooms.0.beds:MIN_CONSTRAINT"}
	anonymous.refused(t, srv, http.StatusUnprocessableEntity, "INPUT_INVALID", "POST", "/api/Booking", wrong, fields...)
	if list := anonymous.record(t, srv, http.StatusOK, "GET", "/api/Booking", ""); list["Total"] != 0.0 {
		t.Fatalf("a refused record was stored: %v", list)
	}

	created := anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Booking",
		`{"guests":"2","email":"","arrival":"2026-12-24","rooms":[{"beds":2,"rate":"90.00"}]}`)
	if created["guests"] != 2.0 || created["email"] != nil {
		t.Fatalf("expected the number that the text names and no email, got %v", created)
	}
	path := "/api/Booking/" + created["id"].(string)
	anonymous.refused(t, srv, http.StatusUnprocessableEntity, "INPUT_INVALID", "PUT", path, wrong, fields...)
	anonymous.refused(t, srv, http.StatusUnprocessableEntity, "INPUT_INVALID", "PUT", path, `{"guests":9}`, "guests:MAX_CONSTRAINT")
	if got := anonymous.record(t, srv, http.StatusOK, "GET", path, ""); got["guests"] != 2.0 || got["arrival"] != "2026-12-24" {
		t.Fatalf("a refused update was stored: %v", got)
	}
	anonymous.record(t, srv, http.StatusOK, "PUT", path, `{"guests":8}`)
}

func TestADefaultIsOfTheTypeOfItsField(t *testing.T) {
	srv := server.New(document(t, bookingModel), nil)
	created := anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Booking", `{}`)
	at, _ := created["requestedAt"].(string)
	if !regexp.MustCompile(`^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$`).MatchString(at) || created["requestedOn"] != at[:10] {
		t.Fatalf("expected the time of the request, got %v", created)
	}
	// The caller did nothing wrong: it is this engine that has no value for the default.
	anonymous.refused(t, srv, http.StatusNotImplemented, "UNSUPPORTED", "POST", "/api/Reminder", `{}`, "dueOn:DEFAULT_UNSUPPORTED")
	anonymous.refused(t, srv, http.StatusNotImplemented, "UNSUPPORTED", "POST", "/api/Claim", `{}`, "owner:DEFAULT_UNSUPPORTED")
	anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Reminder", `{"dueOn":"2026-12-24"}`)
}

func TestAGeneratedKeyIsOfTheTypeOfItsField(t *testing.T) {
	srv := server.New(document(t, bookingModel), nil)
	for _, entity := range []string{"Seat", "Pass", "Booking"} {
		for range 2 {
			created := anonymous.record(t, srv, http.StatusCreated, "POST", "/api/"+entity, `{}`)
			path := "/api/" + entity + "/" + created["id"].(string)
			body := `{"note":"kept"}`
			if entity == "Booking" {
				body = `{"guests":3}`
			}
			anonymous.record(t, srv, http.StatusOK, "PUT", path, body)
		}
	}
	anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Seat", `{"number":3}`)
	if created := anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Seat", `{}`); created["number"] != 4.0 {
		t.Fatalf("expected the first number that is free, got %v", created)
	}
}

func TestADecisionWithOneOutputIsAValue(t *testing.T) {
	srv := server.New(document(t, bookingModel), nil)
	if created := anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Route", `{"days":5}`); created["approver"] != "head" {
		t.Fatalf("expected the output of the table, got %v", created)
	}
}
