package server_test

// What the server does with a request body and with a store that fails, before and after any rule
// of the model is asked (ADR-0056). The cases follow packages/server/test/request-safety.test.ts.

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/hi-donwi/kerangka/sdk/go/pkg/ports"
	"github.com/hi-donwi/kerangka/sdk/go/pkg/server"
)

func TestABodyOverTheLimitIsRefused(t *testing.T) {
	srv := server.New(sampleDocument(), nil)
	body := func(id string, size int) string {
		head, tail := `{"id":"`+id+`","title":"`, `"}`
		return head + strings.Repeat("a", size-len(head)-len(tail)) + tail
	}
	const limit = 1 << 20
	alpha.record(t, srv, 201, "POST", "/api/Task", body("fits", limit))
	alpha.refused(t, srv, 413, "PAYLOAD_TOO_LARGE", "POST", "/api/Task", body("over", limit+1))
	alpha.refused(t, srv, 413, "PAYLOAD_TOO_LARGE", "PUT", "/api/Task/fits", body("fits", limit+1))
	alpha.record(t, srv, 404, "GET", "/api/Task/over", "")
}

func TestTheBodyLimitCanBeSet(t *testing.T) {
	srv := server.New(sampleDocument(), nil)
	srv.MaxBodyBytes = 40
	alpha.record(t, srv, 201, "POST", "/api/Task", `{"id":"1","title":"One"}`)
	alpha.refused(t, srv, 413, "PAYLOAD_TOO_LARGE", "POST", "/api/Task", `{"id":"2","title":"Longer than forty bytes"}`)
}

func TestABodyThatIsNotOneObjectIsRefused(t *testing.T) {
	srv := server.New(sampleDocument(), nil)
	alpha.record(t, srv, 201, "POST", "/api/Task", `{"id":"1","title":"One"}`)
	for body, code := range map[string]string{
		`{"title":`:                    "INVALID_JSON",
		`{"title":"a"}{"title":"b"}`:   "INVALID_JSON",
		`null`:                         "INVALID_BODY",
		`[{"id":"2","title":"Two"}]`:   "INVALID_BODY",
		`"{\"id\":\"2\",\"title\":1}"`: "INVALID_BODY",
	} {
		alpha.refused(t, srv, 400, code, "POST", "/api/Task", body)
		alpha.refused(t, srv, 400, code, "PUT", "/api/Task/1", body)
	}
}

// failingStore fails the calls it is told to, with the wording of a driver.
type failingStore struct {
	ports.StorePort
	failing string
	err     error
}

func (s *failingStore) fail(call string) error {
	if s.failing == call {
		return s.err
	}
	return nil
}

func (s *failingStore) Get(ctx context.Context, entity, id, tenantID string) (map[string]any, error) {
	if err := s.fail("get"); err != nil {
		return nil, err
	}
	return s.StorePort.Get(ctx, entity, id, tenantID)
}

func (s *failingStore) Find(ctx context.Context, entity string, filter map[string]any, opts ports.QueryOptions) (*ports.QueryResult[map[string]any], error) {
	if err := s.fail("find"); err != nil {
		return nil, err
	}
	return s.StorePort.Find(ctx, entity, filter, opts)
}

func (s *failingStore) Create(ctx context.Context, entity string, record map[string]any, tenantID string) (map[string]any, error) {
	if err := s.fail("create"); err != nil {
		return nil, err
	}
	return s.StorePort.Create(ctx, entity, record, tenantID)
}

func (s *failingStore) Update(ctx context.Context, entity, id string, patch map[string]any, tenantID string) (map[string]any, error) {
	if err := s.fail("update"); err != nil {
		return nil, err
	}
	return s.StorePort.Update(ctx, entity, id, patch, tenantID)
}

func (s *failingStore) Delete(ctx context.Context, entity, id, tenantID string) error {
	if err := s.fail("delete"); err != nil {
		return err
	}
	return s.StorePort.Delete(ctx, entity, id, tenantID)
}

func TestAStorageFailureDoesNotShowItsMessage(t *testing.T) {
	store := &failingStore{
		StorePort: server.NewMemoryStore(),
		err:       errors.New("dial tcp db.internal:5432: password authentication failed for app_owner"),
	}
	srv := server.New(sampleDocument(), store)
	alpha.record(t, srv, 201, "POST", "/api/Task", `{"id":"1","title":"One"}`)
	for _, request := range [][4]string{
		{"find", "GET", "/api/Task", ""},
		{"get", "GET", "/api/Task/1", ""},
		{"get", "PUT", "/api/Task/1", `{"title":"Two"}`},
		{"get", "DELETE", "/api/Task/1", ""},
		{"get", "POST", "/api/Task/1/transitions/complete", ""},
		{"create", "POST", "/api/Task", `{"id":"2","title":"Two"}`},
		{"update", "PUT", "/api/Task/1", `{"title":"Two"}`},
		{"update", "POST", "/api/Task/1/transitions/complete", ""},
		{"delete", "DELETE", "/api/Task/1", ""},
	} {
		store.failing = request[0]
		alpha.refused(t, srv, 500, "INTERNAL_ERROR", request[1], request[2], request[3])
		text := alpha.send(t, srv, request[1], request[2], request[3]).Body.String()
		for _, internal := range []string{"db.internal", "app_owner", "dial tcp"} {
			if strings.Contains(text, internal) {
				t.Fatalf("%s %s while %s fails: the answer holds %q: %s", request[1], request[2], request[0], internal, text)
			}
		}
	}
}

func TestARecordThatIsGoneIsNotAFailure(t *testing.T) {
	store := &failingStore{StorePort: server.NewMemoryStore(), err: fmt.Errorf("tasks: %w", ports.ErrNotFound)}
	srv := server.New(sampleDocument(), store)
	alpha.record(t, srv, 201, "POST", "/api/Task", `{"id":"1","title":"One"}`)
	for _, request := range [][4]string{
		{"get", "GET", "/api/Task/1", ""},
		{"update", "PUT", "/api/Task/1", `{"title":"Two"}`},
		{"delete", "DELETE", "/api/Task/1", ""},
	} {
		store.failing = request[0]
		alpha.refused(t, srv, 404, "NOT_FOUND", request[1], request[2], request[3])
	}
}

func TestADeleteThatRemovesNothingSaysSo(t *testing.T) {
	srv := server.New(sampleDocument(), nil)
	alpha.refused(t, srv, 404, "NOT_FOUND", "DELETE", "/api/Task/none", "")
}
