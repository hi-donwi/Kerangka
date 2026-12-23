package engine

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/hi-donwi/kerangka/sdk/go/pkg/kir"
)

func document(t *testing.T, text string) *kir.Document {
	t.Helper()
	var doc kir.Document
	if err := json.Unmarshal([]byte(text), &doc); err != nil {
		t.Fatal(err)
	}
	return &doc
}

func TestGuardsKnowTheActor(t *testing.T) {
	stored := map[string]any{"id": "d-1", "status": "open", "createdBy": "u-1"}
	author := &ActorContext{ID: "u-1", Roles: []string{"intern"}, Extra: map[string]any{"teams": []string{"sales"}}}
	other := &ActorContext{ID: "u-2", Roles: []string{"lead"}}
	bind := func(path string) string { return `{"$bind": "` + path + `"}` }
	call := func(op string, args ...string) string {
		return `{"$expr": "` + op + `", "args": [` + strings.Join(args, ",") + `]}`
	}
	notTheAuthor := call("!=", bind("actor.id"), bind("createdBy"))
	noIntern := call("!", call("in", `{"literal": "intern"}`, bind("actor.roles")))
	notInSales := call("!", call("contains", bind("actor.teams"), `{"literal": "sales"}`))

	for _, tc := range []struct {
		name, guard string
		actor       *ActorContext
		code        string
	}{
		{"the author approves their own document", notTheAuthor, author, "GUARD_FAILED"},
		{"another person approves it", notTheAuthor, other, ""},
		{"a role that is excluded", noIntern, author, "GUARD_FAILED"},
		{"a role that is not", noIntern, other, ""},
		{"an attribute that is a list", notInSales, author, "GUARD_FAILED"},
		{"someone without an id", call("isSet", bind("actor.id")), &ActorContext{Roles: []string{"lead"}}, "GUARD_FAILED"},
		{"no actor", call("isSet", bind("actor.id")), nil, "GUARD_FAILED"},
		{"the input, which this engine does not take", call("!", bind("input.blocked")), other, "GUARD_UNSUPPORTED"},
		{"a computed field that stays empty", call("!", bind("locked")), other, "GUARD_UNSUPPORTED"},
		{"one that decides nothing", call("||", call("==", bind("actor.id"), `{"literal": "u-2"}`), bind("locked")), other, ""},
		{"the same in the form of a list", `["not", ["get", "locked"]]`, other, "GUARD_UNSUPPORTED"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			doc := document(t, `{"entities": {"Doc": {"key": "id", "fields": {
				"id": {"type": "string"}, "status": {"type": "string"}, "createdBy": {"type": "string"},
				"locked": {"type": "bool", "compute": {"$expr": "==", "args": [{"$bind": "status"}, {"literal": "open"}]}}
			}, "workflow": {"field": "status", "transitions": {"approve": {"from": "open", "to": "approved", "when": `+tc.guard+`}}}}}}`)
			got, err := New(doc).TransitionAs("Doc", stored, "approve", tc.actor)
			if err != nil || got.Error != tc.code || got.OK != (tc.code == "") {
				t.Fatalf("expected %q, got %+v (%v)", tc.code, got, err)
			}
			if strings.Contains(tc.guard, "actor.id") {
				got, _ = New(doc).Transition("Doc", stored, "approve", []string{"lead"})
				if got.Error != "GUARD_UNSUPPORTED" {
					t.Fatalf("a caller that gives only roles: %+v", got)
				}
			}
		})
	}
}

func TestPermissionsRefuseWhatTheyCannotRead(t *testing.T) {
	doc := document(t, `{"entities": {"Doc": {"key": "id", "fields": {
		"status": {"type": "string"},
		"locked": {"type": "bool", "compute": {"$expr": "==", "args": [{"$bind": "status"}, {"literal": "open"}]}}
	}, "permissions": {"update": {"lead": "!locked", "clerk": "status == 'open'", "guest": null}}}}}`)
	stored := map[string]any{"id": "d-1", "status": "open"}
	for role, allowed := range map[string]bool{"lead": false, "clerk": true, "guest": false} {
		if got := New(doc).CanOperate("Doc", "update", &ActorContext{Roles: []string{role}}, stored); got.Allowed != allowed {
			t.Errorf("%s: %+v", role, got)
		}
	}
}

func TestListConditions(t *testing.T) {
	eng := New(document(t, `{"entities": {"Doc": {"key": "id", "fields": {"team": {"type": "string"}, "deleted": {"type": "bool"}}}}}`))
	sameTeam := []any{"==", []any{"get", "team"}, []any{"actor", "team"}}
	kept := []any{"==", []any{"get", "deleted"}, false}
	inSales := &ActorContext{ID: "u-1", Extra: map[string]any{"team": "sales"}}
	noTeam := &ActorContext{ID: "u-2"}
	for _, tc := range []struct {
		name   string
		where  any
		record map[string]any
		actor  *ActorContext
		keeps  bool
	}{
		{"the team of the actor", sameTeam, map[string]any{"team": "sales"}, inSales, true},
		{"another team", sameTeam, map[string]any{"team": "legal"}, inSales, false},
		{"neither has a team", sameTeam, map[string]any{}, noTeam, false},
		{"neither has a team, inside another condition", []any{"and", kept, sameTeam}, map[string]any{}, noTeam, false},
		{"no actor", sameTeam, map[string]any{}, nil, false},
		{"a flag that was never set", kept, map[string]any{}, inSales, true},
		{"a flag that is null", kept, map[string]any{"deleted": nil}, inSales, true},
		{"a flag that is set", kept, map[string]any{"deleted": true}, inSales, false},
		{"one of two", []any{"or", sameTeam, kept}, map[string]any{"team": "legal"}, inSales, true},
		{"the opposite", []any{"not", kept}, map[string]any{}, inSales, false},
		{"an operator this engine lacks", []any{"or", []any{"matches", "team", "x"}, kept}, map[string]any{}, inSales, false},
	} {
		if got := eng.EvalFilter(tc.where, tc.record, tc.actor); got != tc.keeps {
			t.Errorf("%s: expected %v", tc.name, tc.keeps)
		}
	}
}

func TestReadFilterThatIsNoCondition(t *testing.T) {
	for _, filter := range []string{`false`, `true`, `"team == 'x'"`, `""`, `{"$bind": "team"}`} {
		eng := New(document(t, `{"entities": {"Doc": {"key": "id", "fields": {"team": {"type": "string"}}, "readFilter": `+filter+`}}}`))
		if got := eng.AuthorizeRead("Doc", nil); got.Allowed || got.Code != "READ_FILTER_NOT_COMPILED" {
			t.Errorf("%s: %+v", filter, got)
		}
	}
}

func TestEventsThatATransitionNames(t *testing.T) {
	run := func(emit string) ExecutionResult {
		doc := document(t, `{"entities": {"Doc": {"key": "id", "fields": {"status": {"type": "string"}, "title": {"type": "string"}},
			"workflow": {"field": "status", "transitions": {"close": {"from": "open", "to": "closed",
				"then": [{"set": {"title": "'Final'"}}, {"emit": "First"}], "emit": `+emit+`}}}}}}`)
		result, err := New(doc).Transition("Doc", map[string]any{"id": "d-1", "status": "open", "title": "Draft"}, "close", nil)
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	doc := document(t, `{"entities": {"Doc": {"key": "id", "fields": {"status": {"type": "string"},
		"open": {"type": "bool", "compute": {"$expr": "==", "args": [{"$bind": "status"}, {"literal": "open"}]}}},
		"workflow": {"field": "status", "transitions": {"close": {"from": "open", "to": "closed", "emit": [{"name": "Closed", "data": "record"}]}}}}}}`)
	if got, _ := New(doc).Transition("Doc", map[string]any{"id": "d-1", "status": "open"}, "close", nil); got.Error != "STATEMENT_UNSUPPORTED" {
		t.Errorf("a record without its computed field: %+v", got)
	}
	got := run(`["Closed", {"name": "Named", "data": {"title": "title", "to": "'x'"}}, {"event": "Other"}]`)
	const want = `[{"data":null,"name":"First"},{"data":{},"name":"Closed"},{"data":{"title":"Final","to":"x"},"name":"Named"},{"data":null,"name":"Other"}]`
	if events := describe(got.Events); !got.OK || events != want {
		t.Fatalf("got %s in %+v", events, got)
	}
	for emit, code := range map[string]string{
		`"Closed"`:       "STATEMENT_UNKNOWN",
		`[{"data": {}}]`: "STATEMENT_UNKNOWN",
		`[7]`:            "STATEMENT_UNKNOWN",
		`[{"name": "Closed", "data": {"due": "addDays(today(), 3)"}}]`: "STATEMENT_UNSUPPORTED",
	} {
		if got := run(emit); got.OK || got.Error != code || got.Record != nil {
			t.Errorf("%s: %+v", emit, got)
		}
	}
}

func TestTodayIsTheDayOfTheApplication(t *testing.T) {
	late := time.Date(2026, 3, 1, 20, 0, 0, 0, time.UTC)
	for zone, want := range map[string]string{"": "2026-03-01", "UTC": "2026-03-01", "Asia/Jakarta": "2026-03-02", "America/New_York": "2026-03-01", "Mars/Olympus": ""} {
		doc := document(t, `{"meta": {"timezone": "`+zone+`"}, "entities": {}}`)
		day, known := New(doc).today(late)
		if day != want || known != (want != "") {
			t.Errorf("%q: got %q, %v", zone, day, known)
		}
	}
	doc := document(t, `{"meta": {"timezone": "Mars/Olympus"}, "entities": {"Doc": {"key": "id", "fields": {"on": {"type": "date", "default": "today()"}}}}}`)
	if got := New(doc).Validate("Doc", map[string]any{"id": "d-1"}); got.Valid || got.Errors[0].Code != "DEFAULT_UNSUPPORTED" {
		t.Errorf("a zone without data: %+v", got)
	}
}
