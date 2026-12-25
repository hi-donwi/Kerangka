package engine

import (
	"encoding/json"
	"fmt"
	"slices"
	"testing"

	"github.com/hi-donwi/kerangka/sdk/go/pkg/kir"
)

func TestRowsOfEmbeddedEntities(t *testing.T) {
	var doc kir.Document
	model := `{"kir":"0.1","app":"rows","entities":{
		"Part":{"embedded":true,"fields":{"qty":{"type":"int","required":true},"unitPrice":{"type":"int","required":true}}},
		"Line":{"embedded":true,"fields":{"qty":{"type":"int","required":true},"parts":{"type":"list","element":{"type":"ref","target":"Part"}},
			"unitPrice":{"type":"int","compute":{"type":"call","func":"sum","args":[{"type":"ref","name":"parts"}]}}},
			"rules":[{"id":"qty","message":"a quantity","field":"qty","check":{"$expr":">","args":[{"$bind":"qty"},{"literal":0}]}}],
			"invariants":[{"id":"few","message":"at most 10","assert":{"$expr":"<=","args":[{"$bind":"qty"},{"literal":10}]}}]},
		"Order":{"fields":{"status":{"type":"string"},"lines":{"type":"list","element":{"type":"ref","target":"Line"}},
			"total":{"type":"int","compute":{"type":"call","func":"sum","args":[{"type":"ref","name":"lines"}]}}},
			"workflow":{"field":"status","initial":"draft","transitions":{"place":{"from":"draft","to":"placed"}}}}}}`
	if err := json.Unmarshal([]byte(model), &doc); err != nil {
		t.Fatal(err)
	}
	engine := New(&doc)
	read := func(text string) map[string]any {
		var record map[string]any
		if err := json.Unmarshal([]byte(text), &record); err != nil {
			t.Fatal(err)
		}
		return record
	}

	for _, test := range []struct {
		record string
		want   []string
	}{
		{`{"lines":[{"qty":1}]}`, nil},
		{`{"lines":[{"qty":1},{"qty":0}]}`, []string{"RULE_FAILED lines.1.qty"}},
		{`{"lines":[{"qty":11}]}`, []string{"INVARIANT_FAILED lines.0"}},
		{`{"lines":[{"qty":"x"}]}`, []string{"TYPE_MISMATCH lines.0.qty"}},
	} {
		var got []string
		for _, found := range engine.Validate("Order", read(test.record)).Errors {
			got = append(got, fmt.Sprintf("%s %s", found.Code, found.Field))
		}
		if !slices.Equal(got, test.want) {
			t.Errorf("%s: got %v, want %v", test.record, got, test.want)
		}
	}

	record := read(`{"lines":[{"qty":2,"unitPrice":99,"parts":[{"qty":3,"unitPrice":4}]}]}`)
	computed, _ := json.Marshal(engine.Compute("Order", record))
	want := `{"lines":[{"parts":[{"qty":3,"unitPrice":4}],"qty":2,"unitPrice":12}],"total":24}`
	if string(computed) != want {
		t.Errorf("got %s, want %s", computed, want)
	}
	if sent, _ := record["lines"].([]any)[0].(map[string]any); sent["unitPrice"] != float64(99) {
		t.Errorf("the record that was sent was changed: %v", sent)
	}

	done, _ := engine.TransitionAs("Order", read(`{"status":"draft","lines":[{"qty":11}]}`), "place", nil)
	if done.OK || done.Error != "INVARIANT_FAILED" {
		t.Errorf("a row invariant holds after a transition: %+v", done)
	}
}
