package server_test

// The key an entity declares is the address of its records, and no two of them have the same one.
// packages/ports/src/memory/memory-store.ts is the reference.

import (
	"context"
	"net/http"
	"testing"

	"github.com/hi-donwi/kerangka/sdk/go/pkg/ports"
	"github.com/hi-donwi/kerangka/sdk/go/pkg/server"
)

const shopModel = `{
  "kir": "0.1",
  "app": "shop",
  "entities": {
    "Product": {
      "key": "sku",
      "fields": {
        "sku": {"type": "string", "required": true, "unique": true},
        "name": {"type": "string"},
        "status": {"type": "enum", "values": ["draft", "live"], "default": "draft"}
      },
      "workflow": {
        "field": "status",
        "states": ["draft", "live"],
        "initial": "draft",
        "transitions": {
          "publish": {"from": "draft", "to": "live"},
          "rename": {"from": "draft", "to": "draft", "then": [{"set": {"sku": "Z9"}}]}
        }
      }
    },
    "Batch": {"key": "number", "fields": {"number": {"type": "int"}, "note": {"type": "string"}}},
    "Card": {"key": "code", "fields": {"code": {"type": "string"}, "id": {"type": "string"}}},
    "Note": {"key": "id", "fields": {"text": {"type": "string"}}}
  }
}`

func TestTheDeclaredKeyIsUnique(t *testing.T) {
	srv := server.New(document(t, shopModel), nil)
	anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Product", `{"sku":"A1","name":"Lamp"}`)
	anonymous.refused(t, srv, http.StatusConflict, "NOT_UNIQUE", "POST", "/api/Product", `{"sku":"A1","name":"Desk"}`, "sku:NOT_UNIQUE")
	if got := anonymous.record(t, srv, http.StatusOK, "GET", "/api/Product", ""); got["Total"] != 1.0 {
		t.Fatalf("expected the first record alone, got %v", got)
	}
	// Of another tenant too, as for a key called id.
	alpha.refused(t, srv, http.StatusConflict, "NOT_UNIQUE", "POST", "/api/Product", `{"sku":"A1"}`, "sku:NOT_UNIQUE")
}

func TestTheDeclaredKeyIsTheAddressOfARecord(t *testing.T) {
	srv := server.New(document(t, shopModel), nil)
	created := anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Product", `{"sku":"A1","name":"Lamp"}`)
	if created["id"] != "A1" {
		t.Fatalf("expected id to be the key, got %v", created)
	}
	anonymous.record(t, srv, http.StatusNotFound, "GET", "/api/Product/rec-1", "")
	if got := anonymous.record(t, srv, http.StatusOK, "GET", "/api/Product/A1", ""); got["name"] != "Lamp" {
		t.Fatalf("expected the record A1, got %v", got)
	}
	if got := anonymous.record(t, srv, http.StatusOK, "PUT", "/api/Product/A1", `{"name":"Desk"}`); got["name"] != "Desk" || got["sku"] != "A1" {
		t.Fatalf("expected A1 to be renamed, got %v", got)
	}
	anonymous.record(t, srv, http.StatusOK, "POST", "/api/Product/A1/transitions/publish", "")
	anonymous.record(t, srv, http.StatusNoContent, "DELETE", "/api/Product/A1", "")
	anonymous.record(t, srv, http.StatusNotFound, "GET", "/api/Product/A1", "")
	anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Product", `{"sku":"A1"}`)
	anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Product", `{"sku":"A/2 b"}`)
	anonymous.record(t, srv, http.StatusOK, "GET", "/api/Product/A%2F2%20b", "")
}

func TestANumberIsAKey(t *testing.T) {
	srv := server.New(document(t, shopModel), nil)
	anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Batch", `{"number":1000000,"note":"One"}`)
	anonymous.refused(t, srv, http.StatusConflict, "NOT_UNIQUE", "POST", "/api/Batch", `{"number":1000000}`, "number:NOT_UNIQUE")
	if got := anonymous.record(t, srv, http.StatusOK, "GET", "/api/Batch/1000000", ""); got["number"] != 1e6 || got["id"] != "1000000" {
		t.Fatalf("expected the number to stay one and id to be its text, got %v", got)
	}
	// A form sends the key back as text.
	anonymous.record(t, srv, http.StatusOK, "PUT", "/api/Batch/1000000", `{"number":"1000000","note":"Two"}`)
	anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Note", `{"id":7}`)
	anonymous.record(t, srv, http.StatusOK, "GET", "/api/Note/7", "")
}

func TestAKeyIsTextOrANumber(t *testing.T) {
	srv := server.New(document(t, shopModel), nil)
	for _, key := range []string{`{"a":1}`, `["A1"]`, `true`} {
		anonymous.refused(t, srv, http.StatusUnprocessableEntity, "INPUT_INVALID", "POST", "/api/Product", `{"sku":`+key+`}`, "sku:TYPE_MISMATCH")
		anonymous.refused(t, srv, http.StatusUnprocessableEntity, "INPUT_INVALID", "POST", "/api/Note", `{"id":`+key+`}`, "id:TYPE_MISMATCH")
	}
}

func TestAMissingKeyIsGenerated(t *testing.T) {
	srv := server.New(document(t, shopModel), nil)
	created := anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Batch", `{"note":"One"}`)
	if created["number"] != 1.0 || created["id"] != "1" {
		t.Fatalf("expected a number as the key and its text as the id, got %v", created)
	}
	anonymous.record(t, srv, http.StatusOK, "GET", "/api/Batch/"+created["id"].(string), "")
}

func TestAFieldCalledIDThatIsNotTheKeyKeepsItsValue(t *testing.T) {
	srv := server.New(document(t, shopModel), nil)
	anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Card", `{"code":"c-1","id":"mine"}`)
	if got := anonymous.record(t, srv, http.StatusOK, "GET", "/api/Card/c-1", ""); got["id"] != "mine" {
		t.Fatalf("expected the declared id to be kept, got %v", got)
	}
}

func TestATransitionDoesNotMoveARecordToAnotherKey(t *testing.T) {
	srv := server.New(document(t, shopModel), nil)
	anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Product", `{"sku":"A1"}`)
	anonymous.record(t, srv, http.StatusInternalServerError, "POST", "/api/Product/A1/transitions/rename", "")
	if got := anonymous.record(t, srv, http.StatusOK, "GET", "/api/Product/A1", ""); got["sku"] != "A1" {
		t.Fatalf("the record holds a key that is not its address: %v", got)
	}
}

func TestAStoreSeededBeforeTheServerKeepsTheDeclaredKey(t *testing.T) {
	store := server.NewMemoryStore()
	for _, record := range []map[string]any{{"sku": "A1"}, {"id": "p-2", "sku": "A2"}} {
		if _, err := store.Create(context.Background(), "Product", record, ""); err != nil {
			t.Fatal(err)
		}
	}
	srv := server.New(document(t, shopModel), store)
	anonymous.record(t, srv, http.StatusOK, "GET", "/api/Product/A1", "")
	if got := anonymous.record(t, srv, http.StatusOK, "GET", "/api/Product/A2", ""); got["id"] != "A2" {
		t.Fatalf("expected id to be the key, got %v", got)
	}
	anonymous.refused(t, srv, http.StatusConflict, "NOT_UNIQUE", "POST", "/api/Product", `{"sku":"A1"}`, "sku:NOT_UNIQUE")
}

func TestAStoreSeededWithOneKeyTwiceDoesNotServe(t *testing.T) {
	store := server.NewMemoryStore()
	for range 2 {
		if _, err := store.Create(context.Background(), "Product", map[string]any{"sku": "A1"}, ""); err != nil {
			t.Fatal(err)
		}
	}
	defer func() {
		if recover() == nil {
			t.Fatal("expected New to refuse a store that holds one key twice")
		}
	}()
	server.New(document(t, shopModel), store)
}

func TestAStoreThatIsWrappedKeepsTheDeclaredKey(t *testing.T) {
	doc := document(t, shopModel)
	srv := server.New(doc, struct{ ports.StorePort }{server.NewMemoryStoreFor(doc)})
	anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Product", `{"sku":"A1"}`)
	anonymous.refused(t, srv, http.StatusConflict, "NOT_UNIQUE", "POST", "/api/Product", `{"sku":"A1"}`, "sku:NOT_UNIQUE")
	anonymous.record(t, srv, http.StatusOK, "GET", "/api/Product/A1", "")
}

// keyType stands for what a driver has a type of its own for, such as a UUID.
type keyType struct{ text string }

func (k keyType) MarshalText() ([]byte, error) { return []byte(k.text), nil }

type typedKeyStore struct{ ports.StorePort }

func (s typedKeyStore) Get(ctx context.Context, entity, id, tenantID string) (map[string]any, error) {
	record, err := s.StorePort.Get(ctx, entity, id, tenantID)
	if record != nil {
		record["sku"] = keyType{record["sku"].(string)}
	}
	return record, err
}

func TestAStoreMayHaveATypeOfItsOwnForAKey(t *testing.T) {
	doc := document(t, shopModel)
	srv := server.New(doc, typedKeyStore{server.NewMemoryStoreFor(doc)})
	anonymous.record(t, srv, http.StatusCreated, "POST", "/api/Product", `{"sku":"A1"}`)
	anonymous.record(t, srv, http.StatusOK, "PUT", "/api/Product/A1", `{"sku":"A1","name":"Lamp"}`)
	anonymous.refused(t, srv, http.StatusUnprocessableEntity, "INPUT_INVALID", "PUT", "/api/Product/A1", `{"sku":"A2"}`, "sku:READ_ONLY_FIELD")
}
