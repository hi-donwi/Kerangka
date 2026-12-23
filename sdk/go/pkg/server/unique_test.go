package server_test

// A `unique` field that is not the key. `assertUnique` in
// packages/ports/src/memory/memory-store.ts is the reference.

import (
	"context"
	"errors"
	"net/http"
	"testing"

	"github.com/hi-donwi/kerangka/sdk/go/pkg/ports"
	"github.com/hi-donwi/kerangka/sdk/go/pkg/server"
)

const contactModel = `{
  "kir": "0.1",
  "app": "contacts",
  "entities": {
    "Contact": {
      "key": "id",
      "fields": {
        "email": {"type": "email", "unique": true},
        "badge": {"type": "int", "unique": true},
        "nick": {"type": "string", "unique": true},
        "name": {"type": "string"},
        "status": {"type": "enum", "values": ["new", "lead"], "default": "new"}
      },
      "workflow": {
        "field": "status",
        "states": ["new", "lead"],
        "initial": "new",
        "transitions": {"promote": {"from": "new", "to": "lead", "then": [{"set": {"nick": "'lead'"}}]}}
      }
    }
  }
}`

func TestAUniqueFieldIsNotTakenTwice(t *testing.T) {
	srv := server.New(document(t, contactModel), nil)
	anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Contact", `{"id":"c-1","email":"a@example.com","badge":1000000}`)
	problem := anonymous.record(t, srv, http.StatusConflict, "POST", "/api/Contact", `{"id":"c-2","email":"a@example.com"}`)
	if want := "Contact.email must be unique: another record already has this value."; problem["code"] != "NOT_UNIQUE" || problem["detail"] != want {
		t.Fatalf("expected NOT_UNIQUE with %q, got %v", want, problem)
	}
	anonymous.refused(t, srv, http.StatusConflict, "NOT_UNIQUE", "POST", "/api/Contact", `{"id":"c-2","badge":"1000000"}`, "badge:NOT_UNIQUE")
	// Of another tenant too, in a model that has none.
	alpha.refused(t, srv, http.StatusConflict, "NOT_UNIQUE", "POST", "/api/Contact", `{"email":"a@example.com"}`, "email:NOT_UNIQUE")
	if list := anonymous.record(t, srv, http.StatusOK, "GET", "/api/Contact", ""); list["Total"] != 1.0 {
		t.Fatalf("a refused record was stored: %v", list)
	}
	// The value is free again when the record that held it is gone.
	anonymous.record(t, srv, http.StatusNoContent, "DELETE", "/api/Contact/c-1", "")
	anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Contact", `{"id":"c-2","email":"a@example.com"}`)
}

func TestTwoTenantsMayHaveTheSameUniqueValue(t *testing.T) {
	doc := document(t, contactModel)
	doc.Multitenancy = map[string]any{"strategy": "discriminator", "field": "orgId"}
	store := server.NewMemoryStoreFor(doc)
	ctx := context.Background()
	create := func(id, email, tenant string) error {
		_, err := store.Create(ctx, "Contact", map[string]any{"id": id, "email": email}, tenant)
		return err
	}
	for _, err := range []error{create("1", "a@x.org", "A"), create("2", "a@x.org", "B"), create("3", "b@x.org", "B")} {
		if err != nil {
			t.Fatal(err)
		}
	}
	var taken *ports.NotUniqueError
	if err := create("4", "a@x.org", "B"); !errors.As(err, &taken) || taken.Field != "email" {
		t.Fatalf("expected email to be taken within the tenant, got %v", err)
	}
	if _, err := store.Update(ctx, "Contact", "3", map[string]any{"email": "a@x.org"}, "B"); !errors.As(err, &taken) {
		t.Fatalf("expected an update to be refused too, got %v", err)
	}
}

func TestAnUpdateDoesNotTakeAUniqueValue(t *testing.T) {
	srv := server.New(document(t, contactModel), nil)
	anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Contact", `{"id":"c-1","email":"a@example.com"}`)
	anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Contact", `{"id":"c-2","email":"b@example.com"}`)
	anonymous.refused(t, srv, http.StatusConflict, "NOT_UNIQUE", "PUT", "/api/Contact/c-2", `{"email":"a@example.com","name":"Bo"}`, "email:NOT_UNIQUE")
	if got := anonymous.record(t, srv, http.StatusOK, "GET", "/api/Contact/c-2", ""); got["email"] != "b@example.com" || got["name"] != nil {
		t.Fatalf("a refused update was stored: %v", got)
	}
	// Its own value is not another record's.
	anonymous.record(t, srv, http.StatusOK, "PUT", "/api/Contact/c-2", `{"email":"b@example.com","name":"Bo"}`)
	anonymous.record(t, srv, http.StatusOK, "PUT", "/api/Contact/c-2", `{"email":"c@example.com"}`)
	anonymous.record(t, srv, http.StatusOK, "PUT", "/api/Contact/c-1", `{"email":"b@example.com"}`)
}

func TestATransitionDoesNotTakeAUniqueValue(t *testing.T) {
	srv := server.New(document(t, contactModel), nil)
	anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Contact", `{"id":"c-1","nick":"lead"}`)
	anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Contact", `{"id":"c-2"}`)
	anonymous.refused(t, srv, http.StatusConflict, "NOT_UNIQUE", "POST", "/api/Contact/c-2/transitions/promote", "", "nick:NOT_UNIQUE")
	if got := anonymous.record(t, srv, http.StatusOK, "GET", "/api/Contact/c-2", ""); got["status"] != "new" {
		t.Fatalf("a refused transition was stored: %v", got)
	}
}

func TestAnAbsentValueIsNotTaken(t *testing.T) {
	srv := server.New(document(t, contactModel), nil)
	for _, body := range []string{`{}`, `{}`, `{"email":null}`, `{"email":null,"badge":""}`, `{"email":""}`} {
		anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Contact", body)
	}
	// A blank text is a value like any other.
	anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Contact", `{"nick":""}`)
	anonymous.refused(t, srv, http.StatusConflict, "NOT_UNIQUE", "POST", "/api/Contact", `{"nick":""}`, "nick:NOT_UNIQUE")
}

func TestAStoreThatIsWrappedKeepsUniqueFields(t *testing.T) {
	doc := document(t, contactModel)
	store := server.NewMemoryStoreFor(doc)
	if _, err := store.Create(context.Background(), "Contact", map[string]any{"email": "a@example.com"}, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Create(context.Background(), "Contact", map[string]any{"email": "a@example.com"}, ""); !errors.Is(err, ports.ErrNotUnique) {
		t.Fatalf("expected ErrNotUnique, got %v", err)
	}
	srv := server.New(doc, struct{ ports.StorePort }{store})
	anonymous.refused(t, srv, http.StatusConflict, "NOT_UNIQUE", "POST", "/api/Contact", `{"email":"a@example.com"}`, "email:NOT_UNIQUE")
}

// takenStore is a store of a host whose database refuses every write of a value.
type takenStore struct {
	ports.StorePort
	err error
}

func (s takenStore) Update(context.Context, string, string, map[string]any, string) (map[string]any, error) {
	return nil, s.err
}

func TestAStoreMayRefuseAnUpdateThatIsNotUnique(t *testing.T) {
	doc := document(t, contactModel)
	srv := server.New(doc, takenStore{server.NewMemoryStoreFor(doc), ports.ErrNotUnique})
	anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Contact", `{"id":"c-1"}`)
	// The store did not say which field, so the answer does not either.
	problem := anonymous.record(t, srv, http.StatusConflict, "PUT", "/api/Contact/c-1", `{"name":"Bo"}`)
	if problem["code"] != "NOT_UNIQUE" || problem["errors"] != nil {
		t.Fatalf("expected NOT_UNIQUE without a field, got %v", problem)
	}
}
