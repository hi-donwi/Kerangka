package server_test

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	"github.com/hi-donwi/kerangka/sdk/go/pkg/kir"
	"github.com/hi-donwi/kerangka/sdk/go/pkg/ports"
	"github.com/hi-donwi/kerangka/sdk/go/pkg/server"
)

// pagedStore answers a list with the records from Offset on, and with Limit of them at most, as a
// store on a database does.
type pagedStore struct {
	ports.StorePort
	finds int
}

func (s *pagedStore) Find(ctx context.Context, entity string, filter map[string]any, opts ports.QueryOptions) (*ports.QueryResult[map[string]any], error) {
	s.finds++
	all, err := s.StorePort.Find(ctx, entity, filter, opts)
	if err != nil {
		return nil, err
	}
	slices.SortFunc(all.Items, func(a, b map[string]any) int { return cmp.Compare(a["id"].(string), b["id"].(string)) })
	from := min(opts.Offset, len(all.Items))
	all.Items = all.Items[from:min(from+opts.Limit, len(all.Items))]
	return all, nil
}

// notesByRole is what the compiler makes of `"read": { "admin": true, "member": "ownerId == actor.id" }`.
func notesByRole() *kir.Document {
	has := func(role string) []any { return []any{"in", []any{"literal", role}, []any{"actor", "roles"}} }
	own := []any{"==", []any{"get", "ownerId"}, []any{"actor", "id"}}
	return &kir.Document{KIR: "0.1", App: "notes", Entities: map[string]kir.Entity{"Note": {
		Fields: map[string]any{
			"id":      map[string]any{"type": "string", "required": true},
			"ownerId": map[string]any{"type": "string"},
		},
		Permissions: map[string]any{"read": map[string]any{"admin": true, "member": true}},
		ReadFilter:  []any{"or", []any{"not", has("member")}, has("admin"), []any{"and", has("member"), own}},
	}}}
}

func TestAListAppliesTheReadFilterToAllPages(t *testing.T) {
	store := &pagedStore{StorePort: server.NewMemoryStore()}
	srv := server.New(notesByRole(), store)
	for i := range 250 {
		owner := "bea"
		if i%2 == 1 {
			owner = "ann"
		}
		if w := do(t, srv, "POST", "/api/Note", "", fmt.Sprintf(`{"id":"n-%03d","ownerId":%q}`, i, owner)); w.Code != http.StatusCreated {
			t.Fatalf("seed: %d: %s", w.Code, w.Body)
		}
	}
	ask := func(path, roles, id string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("GET", path, nil)
		req.Header.Set("X-Actor-Roles", roles)
		req.Header.Set("X-Actor-Id", id)
		w := httptest.NewRecorder()
		srv.ServeHTTP(w, req)
		return w
	}

	for _, tc := range []struct {
		roles, id    string
		shown, total int
		first        string
	}{
		{"member", "ann", 100, 125, "n-001"},
		{"admin", "zoe", 100, 250, "n-000"},
		{"member,admin", "ann", 100, 250, "n-000"},
		{"member", "zoe", 0, 0, ""},
		{"member", "", 0, 0, ""},
	} {
		store.finds = 0
		w := ask("/api/Note", tc.roles, tc.id)
		var page struct {
			Items []map[string]any
			Total int
		}
		if err := json.Unmarshal(w.Body.Bytes(), &page); err != nil || w.Code != http.StatusOK || page.Items == nil {
			t.Fatalf("%s as %q: %d: %s", tc.id, tc.roles, w.Code, w.Body)
		}
		if len(page.Items) != tc.shown || page.Total != tc.total {
			t.Errorf("%s as %q: %d records of %d, want %d of %d", tc.id, tc.roles, len(page.Items), page.Total, tc.shown, tc.total)
		}
		if len(page.Items) > 0 && page.Items[0]["id"] != tc.first {
			t.Errorf("%s as %q: starts with %v, want %s", tc.id, tc.roles, page.Items[0]["id"], tc.first)
		}
		if store.finds != 3 {
			t.Errorf("%s as %q: asked the store for %d pages, want 3", tc.id, tc.roles, store.finds)
		}
	}

	for path, want := range map[string]int{
		"/api/Note/n-001": http.StatusOK,
		"/api/Note/n-000": http.StatusForbidden,
		"/api/Note/n-999": http.StatusNotFound,
	} {
		if w := ask(path, "member", "ann"); w.Code != want {
			t.Errorf("%s: got %d, want %d: %s", path, w.Code, want, w.Body)
		}
	}
	if w := ask("/api/Note", "guest", "ann"); w.Code != http.StatusForbidden {
		t.Errorf("a role without a grant: got %d, want 403", w.Code)
	}
}
