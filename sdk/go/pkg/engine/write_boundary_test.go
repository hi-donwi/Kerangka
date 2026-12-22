package engine

import (
	"reflect"
	"testing"

	"github.com/hi-donwi/kerangka/sdk/go/pkg/kir"
)

func TestTheTenantFieldIsTheOneTheModelNames(t *testing.T) {
	eng := New(&kir.Document{
		Multitenancy: map[string]any{"field": "orgId"},
		Entities: map[string]kir.Entity{
			"Leave": {Fields: map[string]any{"title": map[string]any{"type": "string"}}},
			"Own":   {Fields: map[string]any{"tenantId": map[string]any{"type": "string"}}},
		},
	})
	for entity, field := range map[string]string{"Leave": "orgId", "Own": "tenantId"} {
		scope := eng.AuthorizeRead(entity, &ActorContext{TenantID: "A"})
		if !reflect.DeepEqual(scope.Where, []any{"==", []any{"get", field}, "A"}) {
			t.Fatalf("%s: expected the scope to read %s, got %v", entity, field, scope.Where)
		}
	}

	traits := New(&kir.Document{Entities: map[string]kir.Entity{"Note": {Traits: []string{"std:tenantScoped"}}, "Open": {}}})
	if !traits.IsTenantScoped("Note") || traits.IsTenantScoped("Open") || traits.IsTenantScoped("Unknown") {
		t.Fatal("an entity is scoped by its trait, and one without any declaration is not")
	}
}

func TestAnUnchangedValueIsNotAWrite(t *testing.T) {
	eng := New(&kir.Document{Entities: map[string]kir.Entity{"Order": {
		Key: "number",
		Fields: map[string]any{
			"number": map[string]any{"type": "int"},
			"total":  map[string]any{"type": "decimal"},
			"lines":  map[string]any{"type": "list"},
			"tags":   map[string]any{"type": "list"},
		},
	}}})
	// As a store may hold it: integers, decimals as text, and a slice of its own type.
	existing := map[string]any{
		"number": int64(7),
		"total":  "12.50",
		"lines":  []any{map[string]any{"qty": 2, "note": nil}},
		"tags":   []string{"a"},
	}
	accepted := eng.AcceptWrite("Order", map[string]any{
		"number": "7",
		"total":  12.5,
		"lines":  []any{map[string]any{"qty": float64(2)}},
		"tags":   []any{"b"},
	}, WriteContext{Existing: existing})
	if !accepted.OK || !reflect.DeepEqual(accepted.Values, map[string]any{"tags": []any{"b"}}) {
		t.Fatalf("expected only the tags to be written, got %+v", accepted)
	}
	if changes := eng.Changes("Order", existing, existing); len(changes) != 0 {
		t.Fatalf("a record differs from itself: %v", changes)
	}
}
