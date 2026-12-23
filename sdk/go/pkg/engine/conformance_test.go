package engine

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/hi-donwi/kerangka/sdk/go/pkg/kir"
)

// readSuite returns the cases of a shared conformance suite, which every engine answers alike.
func readSuite(t *testing.T, name string, cases any) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "conformance", "cases", name+".json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &struct {
		Cases any `json:"cases"`
	}{cases}); err != nil {
		t.Fatal(err)
	}
}

func TestDecisionTableConformance(t *testing.T) {
	var cases []struct {
		ID    string `json:"id"`
		Input struct {
			Table  map[string]any `json:"table"`
			Values map[string]any `json:"values"`
		} `json:"input"`
		Expect struct {
			Matched bool   `json:"matched"`
			Code    string `json:"code"`
			Outputs any    `json:"outputs"`
		} `json:"expect"`
	}
	readSuite(t, "decision-tables", &cases)
	if len(cases) == 0 {
		t.Fatal("the suite holds no case")
	}
	engine := New(&kir.Document{})
	for _, tc := range cases {
		t.Run(tc.ID, func(t *testing.T) {
			got := engine.Decide(tc.Input.Table, tc.Input.Values)
			if got.Matched != tc.Expect.Matched || got.Code != tc.Expect.Code {
				t.Fatalf("expected matched=%v code=%q, got %+v", tc.Expect.Matched, tc.Expect.Code, got)
			}
			if outputs := asJSON(t, got.Outputs); !reflect.DeepEqual(outputs, tc.Expect.Outputs) {
				t.Fatalf("expected outputs %v, got %v", tc.Expect.Outputs, outputs)
			}
		})
	}
}

// asJSON is a value as a reader of its JSON sees it, so a typed map compares with a decoded one.
func asJSON(t *testing.T, value any) any {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	var out any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	return out
}
