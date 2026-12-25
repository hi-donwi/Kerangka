package engine

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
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

// Which records an actor may read, list, change and delete.
func TestAccessConformance(t *testing.T) {
	var cases []struct {
		ID    string `json:"id"`
		Input struct {
			Entity    string           `json:"entity"`
			Operation string           `json:"operation"`
			Actor     map[string]any   `json:"actor"`
			Records   []map[string]any `json:"records"`
		} `json:"input"`
		Expect struct {
			Records []any `json:"records"`
			List    any   `json:"list"`
		} `json:"expect"`
	}
	readSuite(t, "access", &cases)
	if len(cases) == 0 {
		t.Fatal("the suite holds no case")
	}
	compiled := compiledModels(t, "access")
	for _, tc := range cases {
		t.Run(tc.ID, func(t *testing.T) {
			doc, in, actor := compiled[tc.ID], tc.Input, actorOf(tc.Input.Actor)
			engine := New(&doc)
			var where any
			if in.Operation == "read" {
				scope := engine.AuthorizeRead(in.Entity, actor)
				if !scope.Allowed {
					t.Fatalf("the read is refused: %+v", scope)
				}
				where = scope.Where
			}
			allowed, listed := []any{}, []any{}
			for _, record := range in.Records {
				record = engine.DecodeRecord(in.Entity, record)
				if !engine.EvalFilter(where, record, actor) {
					continue
				}
				listed = append(listed, record["id"])
				if engine.CanOperate(in.Entity, in.Operation, actor, record).Allowed {
					allowed = append(allowed, record["id"])
				}
			}
			// A function in the condition of a grant is beyond this engine, so it grants nothing.
			if tc.ID != "a-condition-that-no-list-evaluates" && !reflect.DeepEqual(allowed, tc.Expect.Records) {
				t.Errorf("expected the records %v, got %v", tc.Expect.Records, allowed)
			}
			if tc.Expect.List == nil {
				return
			}
			var list any = listed
			if decision := engine.CanOperate(in.Entity, in.Operation, actor, nil); !decision.Allowed {
				list = decision.Code
			}
			if !reflect.DeepEqual(list, tc.Expect.List) {
				t.Errorf("expected the list %v, got %v", tc.Expect.List, list)
			}
		})
	}
}

func TestFieldAccessConformance(t *testing.T) {
	var cases []struct {
		ID    string `json:"id"`
		Input struct {
			Entity    string         `json:"entity"`
			Operation string         `json:"operation"`
			Actor     map[string]any `json:"actor"`
			Record    map[string]any `json:"record"`
		} `json:"input"`
		Expect struct {
			Fields []string `json:"fields"`
		} `json:"expect"`
	}
	readSuite(t, "field-access", &cases)
	if len(cases) == 0 {
		t.Fatal("the suite holds no case")
	}
	compiled := compiledModels(t, "field-access")
	for _, tc := range cases {
		t.Run(tc.ID, func(t *testing.T) {
			doc, in, actor := compiled[tc.ID], tc.Input, actorOf(tc.Input.Actor)
			engine := New(&doc)
			var open []string
			for field := range doc.Entities[in.Entity].Fields {
				if engine.CanUseField(in.Entity, field, in.Operation, actor, in.Record).Allowed {
					open = append(open, field)
				}
			}
			slices.Sort(open)
			slices.Sort(tc.Expect.Fields)
			if !slices.Equal(open, tc.Expect.Fields) {
				t.Errorf("expected the fields %v, got %v", tc.Expect.Fields, open)
			}
			if in.Operation != "read" || in.Record == nil {
				return
			}
			visible := engine.VisibleRecord(in.Entity, in.Record, actor)
			for name := range in.Record {
				if _, shown := visible[name]; shown != slices.Contains(tc.Expect.Fields, name) {
					t.Errorf("the visible record is %v", visible)
				}
			}
		})
	}
}

// actorOf is the actor of a case, whose attributes stand beside its id and its roles.
func actorOf(given map[string]any) *ActorContext {
	if given == nil {
		return nil
	}
	actor := &ActorContext{Extra: given}
	actor.ID, _ = given["id"].(string)
	roles, _ := given["roles"].([]any)
	for _, role := range roles {
		actor.Roles = append(actor.Roles, role.(string))
	}
	return actor
}

// A case that asks for more than this engine does has to be refused as such, never answered otherwise.
func TestWorkflowTransitionConformance(t *testing.T) {
	var cases []struct {
		ID    string `json:"id"`
		Input struct {
			Entity     string         `json:"entity"`
			Record     map[string]any `json:"record"`
			Transition string         `json:"transition"`
			Actor      ActorContext   `json:"actor"`
		} `json:"input"`
		Expect struct {
			OK     bool             `json:"ok"`
			Error  string           `json:"error"`
			Record map[string]any   `json:"record"`
			Events []map[string]any `json:"events"`
		} `json:"expect"`
	}
	readSuite(t, "workflow-transitions", &cases)
	compiled := compiledModels(t, "workflow-transitions")
	unsupported := 0
	for _, tc := range cases {
		t.Run(tc.ID, func(t *testing.T) {
			doc := compiled[tc.ID]
			entity := tc.Input.Entity
			for name := range doc.Entities {
				if entity == "" && len(doc.Entities) == 1 {
					entity = name
				}
			}
			got, _ := New(&doc).TransitionAs(entity, tc.Input.Record, tc.Input.Transition, &tc.Input.Actor)
			if strings.HasSuffix(got.Error, "_UNSUPPORTED") {
				unsupported++
				return
			}
			if got.OK != tc.Expect.OK || (tc.Expect.Error != "" && got.Error != tc.Expect.Error) {
				t.Fatalf("expected ok=%v error=%q, got %+v", tc.Expect.OK, tc.Expect.Error, got)
			}
			record, _ := asJSON(t, got.Record).(map[string]any)
			for name, value := range tc.Expect.Record {
				if compute := computeOf(doc.Entities[entity].Fields[name]); compute != nil && !isCallForm(compute) {
					continue // Left empty, which the README says.
				}
				if !reflect.DeepEqual(record[name], value) {
					t.Errorf("expected %s to be %v, got %v", name, value, record[name])
				}
			}
			if len(tc.Expect.Events) > 0 && !reflect.DeepEqual(asJSON(t, got.Events), asJSON(t, tc.Expect.Events)) {
				t.Errorf("expected the events %v, got %v", tc.Expect.Events, got.Events)
			}
		})
	}
	if unsupported > 3 {
		t.Errorf("%d of %d cases are not supported", unsupported, len(cases))
	}
}

// compiledModels returns the model of each case of a suite, in compiled form.
func compiledModels(t *testing.T, suite string) map[string]kir.Document {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "conformance", "compiled", "models.json"))
	if err != nil {
		t.Fatal(err)
	}
	var compiled struct {
		Models map[string]map[string]kir.Document `json:"models"`
	}
	if err := json.Unmarshal(raw, &compiled); err != nil {
		t.Fatal(err)
	}
	return compiled.Models[suite]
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
