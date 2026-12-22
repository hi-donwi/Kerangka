package engine

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/hi-donwi/kerangka/sdk/go/pkg/kir"
)

// A guard and an effect that this engine cannot evaluate refuse the transition (ADR-0008). The cell
// rule is spec/semantics/cells.md, and `resolveCell` in packages/engine-ts/src/engine.ts its reference.

// moved runs a transition from open to closed that is declared with the given `when` and `then`.
func moved(t *testing.T, transition, values string) ExecutionResult {
	t.Helper()
	var doc kir.Document
	if err := json.Unmarshal([]byte(`{
	  "decisions": {"grade": {"inputs": [{"name": "qty"}], "outputs": [{"name": "grade"}], "rows": []}},
	  "entities": {"Thing": {"key": "id", "fields": {
	    "status": {"type": "string"},
	    "title": {"type": "string"},
	    "note": {"type": "string"},
	    "state": {"type": "string"},
	    "qty": {"type": "int"},
	    "price": {"type": "decimal", "scale": 2},
	    "closed": {"type": "bool"},
	    "closedAt": {"type": "datetime"},
	    "closedOn": {"type": "date"},
	    "meta": {"type": "json"}
	  }, "workflow": {"field": "status", "transitions": {"close": `+transition+`}}}}}`), &doc); err != nil {
		t.Fatal(err)
	}
	result, err := New(&doc).Transition("Thing", record(t, values), "close", nil)
	if err != nil {
		t.Fatal(err)
	}
	if !result.OK && (result.Record != nil || result.Events != nil) {
		t.Fatalf("%s: a refused transition has a record or events: %+v", transition, result)
	}
	return result
}

func TestAGuardThatWasNotCompiledIsRefused(t *testing.T) {
	for _, when := range []string{
		`"qty > 100"`,
		`"false"`,
		`""`,
		`{"$expr":"&&","args":[{"literal":true},"qty > 100"]}`,
		`{"$expr":"||","args":["qty > 100",{"literal":false}]}`,
		`{"$expr":"!","args":[{"$expr":"!","args":["qty > 100"]}]}`,
		`["and",["==",["get","qty"],5],"qty > 100"]`,
	} {
		got := moved(t, `{"from":"open","to":"closed","when":`+when+`}`, `{"status":"open","qty":5}`)
		if got.OK || got.Error != "GUARD_UNSUPPORTED" {
			t.Errorf("%s: expected GUARD_UNSUPPORTED, got %+v", when, got)
		}
	}
	// Text that a comparison holds against is a value, not a guard.
	for _, when := range []string{`["==",["get","status"],"open"]`, `{"$expr":"==","args":[{"$bind":"status"},{"literal":"open"}]}`, `true`} {
		if got := moved(t, `{"from":"open","to":"closed","when":`+when+`}`, `{"status":"open"}`); !got.OK {
			t.Errorf("%s: expected the guard to hold, got %+v", when, got)
		}
	}
}

func TestAnEffectThisEngineCannotRunIsRefused(t *testing.T) {
	for _, c := range []struct{ then, want string }{
		{`[{"call":"notify","with":{"id":"id"}}]`, "STATEMENT_UNSUPPORTED"},
		{`[{"append":{"tags":"title"}}]`, "STATEMENT_UNSUPPORTED"},
		{`[{"remove":{"tags":"title"}}]`, "STATEMENT_UNSUPPORTED"},
		{`[{"create":{"entity":"Thing","values":{}}}]`, "STATEMENT_UNSUPPORTED"},
		{`[{"transition":"reopen"}]`, "STATEMENT_UNSUPPORTED"},
		{`[{"fail":{"code":"NO"}}]`, "STATEMENT_UNSUPPORTED"},
		{`[{"if":"qty > 1","then":[{"set":{"title":"'many'"}}]}]`, "STATEMENT_UNSUPPORTED"},
		{`[{"timer":"P1D"}]`, "STATEMENT_UNSUPPORTED"},
		{`[{"after":"P1D","action":"Thing.reopen"}]`, "STATEMENT_UNSUPPORTED"},
		// It comes after what the engine does run, and beside it.
		{`[{"set":{"qty":7}},{"emit":"Closed"},{"call":"notify"}]`, "STATEMENT_UNSUPPORTED"},
		{`[{"emit":"Closed","call":"notify"}]`, "STATEMENT_UNSUPPORTED"},
		{`[{"increment":{"qty":1}}]`, "STATEMENT_UNKNOWN"},
		{`[{}]`, "STATEMENT_UNKNOWN"},
		{`["emit Closed"]`, "STATEMENT_UNKNOWN"},
		{`[{"set":"qty"}]`, "STATEMENT_UNKNOWN"},
		{`[{"emit":{"name":5}}]`, "STATEMENT_UNKNOWN"},
		{`{"set":{"qty":7}}`, "STATEMENT_UNKNOWN"},
	} {
		got := moved(t, `{"from":"open","to":"closed","then":`+c.then+`}`, `{"id":"t-1","status":"open","qty":5}`)
		if got.OK || got.Error != c.want {
			t.Errorf("%s: expected %s, got %+v", c.then, c.want, got)
		}
	}
	for _, then := range []string{`null`, `[]`} {
		if got := moved(t, `{"from":"open","to":"closed","then":`+then+`}`, `{"status":"open"}`); !got.OK {
			t.Errorf("%s: expected the transition to run, got %+v", then, got)
		}
	}
}

func TestASetIsResolvedByTheCellRule(t *testing.T) {
	const values = `{"id":"t-1","status":"open","title":"Lamp","qty":5,"price":"2.50","closed":false}`
	for _, c := range []struct {
		field, cell string
		want        any
	}{
		{"qty", `7`, 7.0},
		{"closed", `true`, true},
		{"note", `null`, nil},
		{"note", `"'sent'"`, "sent"},
		{"note", `"\"sent\""`, "sent"},
		{"note", `{"literal":"title"}`, "title"},
		// Text that is no expression, or one without a value, is what it says.
		{"note", `"sent"`, "sent"},
		{"note", `"high-risk"`, "high-risk"},
		{"note", `"INV-o-1"`, "INV-o-1"},
		{"note", `"N/A"`, "N/A"},
		{"note", `"Closed by the owner."`, "Closed by the owner."},
		{"note", `"Closed (auto)"`, "Closed (auto)"},
		{"note", `"-"`, "-"},
		{"note", `""`, ""},
		{"note", `"5"`, "5"},
		{"note", `"record.missing"`, "record.missing"},
		// The rest is computed.
		{"note", `"title"`, "Lamp"},
		{"note", `"record.title"`, "Lamp"},
		{"note", `"status"`, "closed"},
		{"note", `"concat(title, '-', qty)"`, "Lamp-5"},
		{"note", `{"$bind":"title"}`, "Lamp"},
		{"note", `{"$expr":"upper","args":[{"$bind":"title"}]}`, "LAMP"},
		{"note", `{"operator":"lower","args":["title"]}`, "lamp"},
		{"note", `{"operator":"concat","args":[{"path":"title"},"!"]}`, "Lamp!"},
		{"closed", `"qty >= 5 && !closed"`, true},
		{"qty", `"-qty"`, -5.0},
		{"price", `"max(price, 3)"`, 3.0},
		{"meta", `{"by":"title","at":["qty","'qty'"]}`, map[string]any{"by": "Lamp", "at": []any{5.0, "qty"}}},
	} {
		got := moved(t, `{"from":"open","to":"closed","then":[{"set":{"`+c.field+`":`+c.cell+`}}]}`, values)
		if !got.OK || !reflect.DeepEqual(got.Record[c.field], c.want) {
			t.Errorf("%s = %s: expected %#v, got %#v (%s %s)", c.field, c.cell, c.want, got.Record[c.field], got.Error, got.Message)
		}
	}
}

func TestACellThisEngineCannotEvaluateIsRefused(t *testing.T) {
	const values = `{"id":"t-1","status":"open","title":"Lamp","qty":5,"price":"2.50","state":"x","closedOn":"2026-12-22"}`
	for _, set := range []string{
		`{"closedOn":"addDays(closedOn, 30)"}`,
		`{"qty":"qty + 1"}`,
		`{"qty":{"$expr":"+","args":[{"$bind":"qty"},{"literal":1}]}}`,
		`{"qty":{"operator":"multiply","args":[{"path":"qty"},"2"]}}`,
		`{"note":"grade(qty)"}`,
		`{"note":"actor.id"}`,
		`{"note":"input.reason"}`,
		`{"note":"concat('by ', actor.id)"}`,
		`{"note":"coalesce(title, input.reason)"}`,
		`{"note":"abs(title)"}`,
		`{"note":"coalesce(title, unheard(qty))"}`,
		`{"note":"startsWith(title, 'L', unheard(qty))"}`,
		// What stays unresolved is not stored in place of a value.
		`{"note":{"$bind":"missing"}}`,
		`{"note":{"$expr":"upper"}}`,
		`{"note":{"$expr":"unheard","args":[]}}`,
		`{"meta":{"by":"title","rest":["qty + 1"]}}`,
		// Which comes first is lost with the order of the object, and the answer depends on it.
		`{"title":"'Desk'","note":"title"}`,
		`{"title":"'Desk'","note":"concat('was ', record.title)"}`,
	} {
		got := moved(t, `{"from":"open","to":"closed","then":[{"set":`+set+`}]}`, values)
		if got.OK || got.Error != "STATEMENT_UNSUPPORTED" {
			t.Errorf("%s: expected STATEMENT_UNSUPPORTED, got %+v", set, got)
		}
	}
	// A cell may read its own field, and what a statement before it set.
	got := moved(t, `{"from":"open","to":"closed","then":[{"set":{"title":"lower(title)"}},{"set":{"note":"title"}}]}`, values)
	if !got.OK || got.Record["note"] != "lamp" {
		t.Errorf("expected the title that was set, got %+v", got)
	}
}

func TestTheTimeOfATransitionIsOneMoment(t *testing.T) {
	before := time.Now().UTC().Truncate(time.Second)
	got := moved(t, `{"from":"open","to":"closed","then":[{"set":{"closedAt":"now()","closedOn":"today()"}},{"emit":"Closed","data":{"at":"now()"}}]}`, `{"status":"open"}`)
	at, err := time.Parse(time.RFC3339, got.Record["closedAt"].(string))
	if err != nil || at.Before(before) || at.After(time.Now()) {
		t.Fatalf("expected the time of the call, got %+v, %v", got, err)
	}
	if got.Record["closedOn"] != at.Format(time.DateOnly) || got.Events[0]["data"].(map[string]any)["at"] != got.Record["closedAt"] {
		t.Fatalf("expected one moment, got %+v", got)
	}
}

func TestTheDataOfAnEventIsResolvedByTheCellRule(t *testing.T) {
	const values = `{"id":"t-1","status":"open","title":"Lamp","qty":5}`
	got := moved(t, `{"from":"open","to":"closed","then":[
	  {"set":{"title":"'Desk'"}},
	  {"emit":"Closed","data":{"thing":"id","title":"title","state":"record.status","kind":"manual","by":"actor.id"}},
	  {"emit":{"event":"Archived"}}]}`, values)
	want := []map[string]any{
		// An event has no actor in its scope, so that one is text.
		{"name": "Closed", "data": map[string]any{"thing": "t-1", "title": "Desk", "state": "closed", "kind": "manual", "by": "actor.id"}},
		{"name": "Archived", "data": nil},
	}
	if !got.OK || !reflect.DeepEqual(got.Events, want) {
		t.Fatalf("expected %v, got %+v", want, got)
	}
	got = moved(t, `{"from":"open","to":"closed","then":[{"emit":"Closed","data":{"next":"qty + 1"}}]}`, values)
	if got.OK || got.Error != "STATEMENT_UNSUPPORTED" || !strings.Contains(got.Message, "close") {
		t.Fatalf("expected STATEMENT_UNSUPPORTED, got %+v", got)
	}
}
