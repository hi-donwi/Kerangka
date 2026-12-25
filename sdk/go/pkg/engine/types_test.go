package engine

import (
	"encoding/json"
	"fmt"
	"slices"
	"testing"

	"github.com/hi-donwi/kerangka/sdk/go/pkg/kir"
)

func TestValuesOfObjectTypes(t *testing.T) {
	var doc kir.Document
	model := `{"kir":"0.1","app":"types","types":{
		"Money":{"fields":{"amount":{"type":"decimal","required":true},"currency":{"type":"string","required":true,"default":"USD"}},
			"rules":[{"id":"Money_rule_1","message":"three letters","check":{"$expr":"==","args":[{"$expr":"len","args":[{"$bind":"currency"}]},{"literal":3}]}}]},
		"Period":{"fields":{"startDate":{"type":"date","required":true},"endDate":{"type":"date","required":true}},
			"rules":[{"id":"Period_rule_1","message":"in order","check":{"$expr":">=","args":[{"$bind":"endDate"},{"$bind":"startDate"}]}}]}},
		"entities":{"Doc":{"key":"id","embedded":false,"fields":{"total":{"type":"Money","required":false},"stay":{"type":"Period","required":false},
			"parts":{"type":"list","required":false,"element":{"type":"Money","required":true}}}}}}`
	if err := json.Unmarshal([]byte(model), &doc); err != nil {
		t.Fatal(err)
	}
	engine := New(&doc)
	for _, test := range []struct {
		record string
		want   []string
	}{
		{`{"total":{"amount":"1.00"},"stay":{"startDate":"2026-05-01","endDate":"2026-05-01"}}`, nil},
		{`{"total":"1.00"}`, []string{"TYPE_MISMATCH total"}},
		{`{"total":{"amount":"1.00","currency":"TOOLONG"}}`, []string{"RULE_FAILED total"}},
		{`{"total":{"amount":"1.00","extra":1}}`, []string{"UNKNOWN_FIELD total.extra"}},
		{`{"parts":[{"currency":"USD"}]}`, []string{"REQUIRED_FIELD parts.0.amount"}},
		{`{"stay":{"startDate":"2026-05-02","endDate":"2026-05-01"}}`, []string{"RULE_FAILED stay"}},
	} {
		var record map[string]any
		if err := json.Unmarshal([]byte(test.record), &record); err != nil {
			t.Fatal(err)
		}
		var got []string
		for _, found := range engine.Validate("Doc", record).Errors {
			got = append(got, fmt.Sprintf("%s %s", found.Code, found.Field))
		}
		if !slices.Equal(got, test.want) {
			t.Errorf("%s: got %v, want %v", test.record, got, test.want)
		}
	}
}
