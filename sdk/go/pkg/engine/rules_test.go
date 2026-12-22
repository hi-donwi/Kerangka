package engine

import (
	"encoding/json"
	"math/big"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/hi-donwi/kerangka/sdk/go/pkg/kir"
)

func call(op string, args ...any) map[string]any { return map[string]any{"$expr": op, "args": args} }
func bind(path string) map[string]any            { return map[string]any{"$bind": path} }
func literal(value any) map[string]any           { return map[string]any{"literal": value} }

func ruledEntity(check any) kir.Entity {
	return kir.Entity{
		Key: "id",
		Fields: map[string]any{
			"qty":     map[string]any{"type": "int"},
			"price":   map[string]any{"type": "decimal", "scale": 2.0},
			"active":  map[string]any{"type": "bool"},
			"name":    map[string]any{"type": "string"},
			"start":   map[string]any{"type": "date"},
			"tags":    map[string]any{"type": "list", "element": map[string]any{"type": "int"}},
			"lines":   map[string]any{"type": "list", "element": map[string]any{"type": "ref", "target": "Line"}},
			"address": map[string]any{"type": "Address"},
			"money":   map[string]any{"type": "Money"},
			"owner":   map[string]any{"type": "ref", "target": "User"},
			"meta":    map[string]any{"type": "json"},
			// As compiled, which this engine leaves empty, and in the form it does compute.
			"total": map[string]any{"type": "decimal", "compute": call("*", bind("qty"), bind("price"))},
			"sum": map[string]any{"type": "decimal", "compute": map[string]any{
				"type": "call", "func": "sum", "args": []any{map[string]any{"type": "ref", "name": "lines"}}}},
		},
		Rules: []any{map[string]any{"id": "r", "field": "qty", "message": "m", "check": check}},
	}
}

func ruledEngine(entity kir.Entity) *ReferenceEngine {
	return New(&kir.Document{Entities: map[string]kir.Entity{
		"Thing":   entity,
		"User":    {Key: "id", Fields: map[string]any{"name": map[string]any{"type": "string"}}},
		"Line":    {Embedded: true, Fields: map[string]any{"qty": map[string]any{"type": "int"}}},
		"Address": {Embedded: true, Fields: map[string]any{"floor": map[string]any{"type": "int"}}},
	}})
}

// judged computes and validates a record of JSON text, and returns the codes of the errors.
func judged(t *testing.T, e *ReferenceEngine, record string) string {
	t.Helper()
	var values map[string]any
	if err := json.Unmarshal([]byte(record), &values); err != nil {
		t.Fatal(err)
	}
	return codes(e.Validate("Thing", e.Compute("Thing", values)))
}

func codes(result ValidationResult) string {
	var found []string
	for _, err := range result.Errors {
		found = append(found, err.Code)
	}
	if result.Valid != (len(found) == 0) {
		return "Valid does not agree with the errors"
	}
	return strings.Join(found, " ")
}

func TestARuleIsEvaluatedOnTheRecord(t *testing.T) {
	positive := call(">", bind("qty"), literal(0.0))
	notMany := call("!", call(">", bind("qty"), literal(10.0)))
	for _, c := range []struct {
		name   string
		check  any
		record string
		want   string
	}{
		{"holds", positive, `{"qty":1}`, ""},
		{"fails", positive, `{"qty":0}`, "RULE_FAILED"},
		{"nothing to compare", positive, `{}`, "RULE_FAILED"},
		{"a prefix that names the record", call(">", bind("record.qty"), literal(0.0)), `{"qty":1}`, ""},
		{"a decimal is compared by value", call(">", bind("price"), literal(9.0)), `{"price":"10.50"}`, ""},
		{"a key the entity does not list", call("==", bind("id"), literal("a")), `{"id":"b"}`, "RULE_FAILED"},
		{"no actor asks", call("==", bind("actor.id"), literal(nil)), `{}`, ""},

		// A value that is not of its type must not make a negated check hold.
		{"a number as text is that number", notMany, `{"qty":"50"}`, "RULE_FAILED"},
		{"a number as text that holds", notMany, `{"qty":"5"}`, ""},
		{"text that is no number", notMany, `{"qty":"many"}`, "TYPE_MISMATCH RULE_EVALUATION_ERROR"},
		{"a blank number is absent", call("!", call("isSet", bind("qty"))), `{"qty":""}`, ""},
		{"a blank bool is absent", call("!", bind("active")), `{"active":""}`, ""},
		{"a word for a bool", bind("active"), `{"active":"no"}`, "TYPE_MISMATCH RULE_EVALUATION_ERROR"},
		{"a number for a text", call("<=", call("len", bind("name")), literal(3.0)), `{"name":123456}`, "TYPE_MISMATCH RULE_EVALUATION_ERROR"},
		{"items as text", call("contains", bind("tags"), literal(5.0)), `{"tags":["5"]}`, ""},
		{"an item that is no number", call("contains", bind("tags"), literal(5.0)), `{"tags":["x"]}`, "TYPE_MISMATCH RULE_EVALUATION_ERROR"},
		{"inside an embedded entity", call("!", call(">", bind("address.floor"), literal(3.0))), `{"address":{"floor":"4"}}`, "RULE_FAILED"},
		{"inside a json field", call("==", bind("meta.kind"), literal("a")), `{"meta":{"kind":"a"}}`, ""},
		{"inside an absent value", call("isSet", bind("address.floor")), `{}`, "RULE_FAILED"},
		{"the operator does not take the value", call(">", call("abs", bind("name")), literal(0.0)), `{"name":"x"}`, "RULE_EVALUATION_ERROR"},

		// Outside the subset, whatever the record holds.
		{"arithmetic", call(">", call("-", bind("qty"), literal(1.0)), literal(0.0)), `{"qty":5}`, "RULE_UNSUPPORTED"},
		{"arithmetic that is not reached", call("||", positive, call("sum", bind("lines"))), `{"qty":5}`, "RULE_UNSUPPORTED"},
		{"unsupported and a wrong value", call("&&", notMany, call("sum", bind("lines"))), `{"qty":"x"}`, "TYPE_MISMATCH RULE_UNSUPPORTED"},
		{"a wrong number of arguments", call("min", bind("qty")), `{"qty":5}`, "RULE_UNSUPPORTED"},
		{"a decision table", call("grade", bind("qty")), `{"qty":5}`, "RULE_UNSUPPORTED"},
		{"an item by position", call("!=", bind("lines[0].qty"), literal(5.0)), `{"lines":[{"qty":5}]}`, "RULE_UNSUPPORTED"},
		{"the length property", call("!", call(">", bind("lines.length"), literal(0.0))), `{"lines":[{"qty":5}]}`, "RULE_UNSUPPORTED"},
		{"a value type", call("!", call(">", bind("money.amount"), literal(5.0))), `{"money":{"amount":"9.00"}}`, "RULE_UNSUPPORTED"},
		{"an object for a reference", call("!=", bind("owner.name"), literal("x")), `{"owner":{"name":"x"}}`, "TYPE_MISMATCH RULE_EVALUATION_ERROR"},
		{"a property the entity does not have", call("!", bind("data.active")), `{"active":true}`, "RULE_UNSUPPORTED"},
		{"a computed field left empty", call("!", call(">", bind("total"), literal(10.0))), `{"qty":5,"price":"9.00"}`, "RULE_UNSUPPORTED"},
		{"a stale computed field", call("!", call(">", bind("total"), literal(10.0))), `{"total":"1.00"}`, "RULE_UNSUPPORTED"},
		{"a computed field it computes", call("<", bind("sum"), literal(10.0)), `{"lines":[{"qty":2,"unitPrice":3}]}`, ""},
		{"a computed field it computes, failing", call("<", bind("sum"), literal(5.0)), `{"lines":[{"qty":2,"unitPrice":3}]}`, "RULE_FAILED"},

		// Written by hand, not compiled.
		{"source text", "qty > 0", `{"qty":5}`, "RULE_UNSUPPORTED"},
		{"a filter tuple", []any{">", []any{"get", "qty"}, 0}, `{"qty":5}`, "RULE_UNSUPPORTED"},
		{"no check", nil, `{"qty":5}`, "RULE_UNSUPPORTED"},
		{"an empty node", map[string]any{}, `{"qty":5}`, "RULE_UNSUPPORTED"},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := judged(t, ruledEngine(ruledEntity(c.check)), c.record); got != c.want {
				t.Fatalf("%s: expected %q, got %q", c.record, c.want, got)
			}
		})
	}
}

func TestEveryInvariantIsReportedAfterTheRules(t *testing.T) {
	entity := ruledEntity(call(">", bind("qty"), literal(0.0)))
	entity.Invariants = []any{
		map[string]any{"id": "a", "message": "m", "assert": call(">", bind("qty"), literal(1.0))},
		map[string]any{"id": "b", "message": "m", "assert": literal(true)},
		map[string]any{"id": "c", "message": "m", "assert": call("abs", bind("name"))},
		map[string]any{"id": "d", "message": "m", "assert": call("today")},
		map[string]any{"id": "e", "message": "m", "assert": literal(true), "when": call(">", bind("qty"), literal(1.0))},
		"qty > 0",
	}
	want := "RULE_FAILED INVARIANT_FAILED INVARIANT_EVALUATION_ERROR INVARIANT_UNSUPPORTED INVARIANT_UNSUPPORTED INVARIANT_UNSUPPORTED"
	if got := judged(t, ruledEngine(entity), `{"qty":0,"name":"x"}`); got != want {
		t.Fatalf("expected %s, got %s", want, got)
	}
}

func TestARuleIsTheVersionOfItsEffectiveDate(t *testing.T) {
	atMost := func(limit float64) any { return call("<=", bind("qty"), literal(limit)) }
	entity := ruledEntity(literal(true))
	entity.Rules = []any{map[string]any{
		"id": "limit", "message": "today", "check": atMost(1), "effectiveDate": "start",
		"versions": []any{
			map[string]any{"validFrom": "2025-01-01", "validTo": "2025-06-30", "check": atMost(10), "message": "ten"},
			map[string]any{"validFrom": "2026-01-01", "check": atMost(20)},
		},
	}}
	e := ruledEngine(entity)
	for _, c := range []struct{ record, code, message string }{
		{`{"qty":10,"start":"2025-01-01"}`, "", ""},
		{`{"qty":11,"start":"2025-06-30"}`, "RULE_FAILED", "ten"},
		{`{"qty":20,"start":"2026-01-01"}`, "", ""},
		{`{"qty":21,"start":"2030-01-01"}`, "RULE_FAILED", "today"},
		{`{"qty":1,"start":"2025-07-01"}`, "EFFECTIVE_VERSION_GAP", "No version covers 2025-07-01; the closest one ended on 2025-06-30."},
		{`{"qty":1,"start":"2024-12-31"}`, "EFFECTIVE_VERSION_BEFORE_ORIGIN", "No version covers 2024-12-31; the first one starts on 2025-01-01."},
		{`{"qty":1}`, "EFFECTIVE_DATE_MISSING", "Field 'start' selects the effective date but the record has no value for it."},
		{`{"qty":1,"start":"soon"}`, "TYPE_MISMATCH EFFECTIVE_DATE_INVALID", "'soon' is not a date, so no period can be selected."},
	} {
		var record map[string]any
		if err := json.Unmarshal([]byte(c.record), &record); err != nil {
			t.Fatal(err)
		}
		result := e.Validate("Thing", record)
		if got := codes(result); got != c.code {
			t.Fatalf("%s: expected %q, got %q", c.record, c.code, got)
		}
		if last := len(result.Errors) - 1; c.code != "" && result.Errors[last].Message != c.message {
			t.Fatalf("%s: expected the message %q, got %q", c.record, c.message, result.Errors[last].Message)
		}
	}
}

func TestARuleWithoutAnEffectiveDateIsTheVersionOfToday(t *testing.T) {
	entity := ruledEntity(literal(true))
	versions := []any{
		map[string]any{"validFrom": "2000-01-01", "check": literal(true)},
		map[string]any{"validFrom": "9999-01-01", "check": literal(false)},
	}
	entity.Rules = []any{map[string]any{"id": "r", "message": "m", "check": literal(false), "versions": versions}}
	if got := judged(t, ruledEngine(entity), `{}`); got != "" {
		t.Fatalf("expected the version of today, got %s", got)
	}
	// A list that this engine cannot read does not fall back to the check it replaces.
	entity.Rules = []any{map[string]any{"id": "r", "message": "m", "check": literal(true), "versions": map[string]any{}}}
	if got := judged(t, ruledEngine(entity), `{}`); got != "RULE_UNSUPPORTED" {
		t.Fatalf("expected RULE_UNSUPPORTED, got %q", got)
	}
}

// A store hands back what its driver reads, which is not always what JSON holds.
func TestARuleReadsTheValuesOfADriver(t *testing.T) {
	e := ruledEngine(ruledEntity(call("!", call(">", bind("qty"), literal(10.0)))))
	for _, fifty := range []any{int32(50), uint8(50), float32(50), big.NewInt(50)} {
		if got := codes(e.Validate("Thing", map[string]any{"qty": fifty})); got != "RULE_FAILED" {
			t.Fatalf("%T: expected RULE_FAILED, got %q", fifty, got)
		}
	}
	e = ruledEngine(ruledEntity(call("==", bind("start"), literal("2026-03-01"))))
	if got := codes(e.Validate("Thing", map[string]any{"start": time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC)})); got != "" {
		t.Fatalf("time.Time: expected the rule to hold, got %q", got)
	}
	e = ruledEngine(ruledEntity(call("!", call("contains", bind("tags"), literal(5.0)))))
	if got := codes(e.Validate("Thing", map[string]any{"tags": []int{5}})); got != "RULE_FAILED" {
		t.Fatalf("[]int: expected RULE_FAILED, got %q", got)
	}
}

func TestATransitionChecksInvariantsAndNotRules(t *testing.T) {
	entity := ruledEntity(literal(false))
	entity.Fields["status"] = map[string]any{"type": "string"}
	entity.Workflow = map[string]any{"field": "status", "transitions": map[string]any{
		"close": map[string]any{"from": "open", "to": "closed"},
	}}
	for assert, want := range map[*map[string]any]string{
		ptr(call("==", bind("status"), literal("closed"))): "",
		ptr(call("==", bind("status"), literal("open"))):   "INVARIANT_FAILED",
		ptr(call("abs", bind("status"))):                   "INVARIANT_EVALUATION_ERROR",
		ptr(call("today")):                                 "INVARIANT_UNSUPPORTED",
	} {
		entity.Invariants = []any{map[string]any{"id": "i", "message": "m", "assert": *assert}}
		result, err := ruledEngine(entity).Transition("Thing", map[string]any{"status": "open"}, "close", nil)
		if err != nil || result.Error != want || result.OK != (want == "") {
			t.Fatalf("%v: expected %q, got %+v, %v", *assert, want, result, err)
		}
	}
}

func ptr[T any](value T) *T { return &value }

func TestTheEvaluatorAgreesWithTheReference(t *testing.T) {
	record := map[string]any{"list": []any{1.0}, "million": 1e6}
	for _, c := range []struct {
		node any
		want any
	}{
		{call("len", literal("cafe\u0301 \U0001D11E")), 7.0},
		{call("concat", literal("n-"), bind("million")), "n-1000000"},
		{call("contains", literal("1000000"), bind("million")), true},
		{call("startsWith", bind("million"), literal("10")), true},
		{call("lower", literal(true)), "true"},
		{call(">", literal(true), literal(false)), true},
		{call("<=", literal(true), literal(false)), false},
		{call("==", bind("list"), literal(1.0)), false},
		{call("in", bind("list"), literal([]any{[]any{1.0}})), false},
	} {
		outcome := evalExpr(c.node, record)
		if !outcome.Supported || !sameValue(outcome.Value, c.want) {
			t.Fatalf("%v: expected %v, got %+v", c.node, c.want, outcome)
		}
	}
	// What it does not answer as the reference does, it does not answer.
	for _, node := range []any{
		call("concat", bind("list")),
		call("concat", literal(nil), call("abs", literal("x"))),
		call("round", literal(nil), call("abs", literal("x"))),
		call("!=", bind("list"), bind("list")),
		call("<", bind("list"), bind("list")),
		call(">", literal(10.0), bind("list")),
	} {
		if outcome := evalExpr(node, record); outcome.Supported {
			t.Fatalf("%v: expected it to be unsupported, got %+v", node, outcome)
		}
	}
}

func TestTheErrorsKeepTheOrderOfTheModel(t *testing.T) {
	entity := ruledEntity(literal(false))
	entity.Rules = nil
	for _, message := range []string{"one", "two", "three"} {
		entity.Rules = append(entity.Rules, map[string]any{"id": message, "message": message, "check": literal(false)})
	}
	var got []string
	for _, err := range ruledEngine(entity).Validate("Thing", map[string]any{}).Errors {
		got = append(got, err.Message)
	}
	if !slices.Equal(got, []string{"one", "two", "three"}) {
		t.Fatalf("expected the order of the model, got %v", got)
	}
}
