package engine

import (
	"encoding/json"
	"math/big"
	"strings"
	"testing"
	"time"

	"github.com/hi-donwi/kerangka/sdk/go/pkg/kir"
)

// The declared types, bounds and formats of ADR-0054. The cases follow
// packages/engine-ts/test/field-validation.test.ts, which holds the reference to the same.

const typedModel = `{
  "types": {"Money": {"fields": {"amount": {"type": "decimal", "precision": 12, "scale": 2, "required": true}}}},
  "entities": {
    "Thing": {
      "key": "id",
      "fields": {
        "string": {"type": "string", "min": 2, "max": 4},
        "text": {"type": "text"},
        "email": {"type": "email"},
        "url": {"type": "url"},
        "uuid": {"type": "uuid"},
        "int": {"type": "int", "min": 1, "max": 10},
        "wide": {"type": "integer"},
        "float": {"type": "float", "min": 0.5},
        "decimal": {"type": "decimal", "scale": 2, "min": 0.01, "max": 100},
        "bool": {"type": "bool"},
        "date": {"type": "date"},
        "datetime": {"type": "datetime"},
        "enum": {"type": "enum", "values": ["a", "b"]},
        "tags": {"type": "list", "element": {"type": "string"}, "min": 1, "max": 2},
        "lines": {"type": "list", "element": {"type": "ref", "target": "Line"}},
        "address": {"type": "Address"},
        "contact": {"type": "Email"},
        "money": {"type": "Money"},
        "owner": {"type": "ref", "target": "User"},
        "json": {"type": "json"},
        "shape": {"type": "Undeclared"}
      }
    },
    "User": {"key": "id", "fields": {}},
    "Line": {"embedded": true, "fields": {
      "qty": {"type": "int", "min": 1, "required": true},
      "price": {"type": "decimal", "scale": 2},
      "notes": {"type": "list", "element": {"type": "string"}}
    }},
    "Address": {"embedded": true, "fields": {"floor": {"type": "int"}, "rent": {"type": "decimal", "scale": 2}}},
    "Email": {"embedded": true, "fields": {"kind": {"type": "string", "required": true}}}
  }
}`

func typedEngine(t *testing.T) *ReferenceEngine {
	t.Helper()
	var doc kir.Document
	if err := json.Unmarshal([]byte(typedModel), &doc); err != nil {
		t.Fatal(err)
	}
	return New(&doc)
}

// found is "field:CODE" of each error, in the order the engine reports them.
func found(result ValidationResult) string {
	var errs []string
	for _, err := range result.Errors {
		errs = append(errs, err.Field+":"+err.Code)
	}
	return strings.Join(errs, " ")
}

func TestAValueIsOfTheTypeItsFieldDeclares(t *testing.T) {
	e := typedEngine(t)
	for _, c := range []struct{ record, want string }{
		{`{"string":5}`, "string:TYPE_MISMATCH"},
		{`{"string":["abc"]}`, "string:TYPE_MISMATCH"},
		{`{"text":true}`, "text:TYPE_MISMATCH"},
		{`{"email":5}`, "email:TYPE_MISMATCH"},
		{`{"int":"many"}`, "int:TYPE_MISMATCH"},
		{`{"int":1.5}`, "int:TYPE_MISMATCH"},
		{`{"int":true}`, "int:TYPE_MISMATCH"},
		{`{"int":{"a":1}}`, "int:TYPE_MISMATCH"},
		{`{"int":" 7 "}`, ""},
		{`{"int":7.0}`, ""},
		{`{"wide":9007199254740991}`, ""},
		{`{"wide":9007199254740993}`, "wide:TYPE_MISMATCH"},
		{`{"wide":"9007199254740992"}`, "wide:TYPE_MISMATCH"},
		{`{"float":"1.5"}`, ""},
		{`{"float":"much"}`, "float:TYPE_MISMATCH"},
		{`{"decimal":"many"}`, "decimal:INVALID_DECIMAL"},
		{`{"decimal":"12.50"}`, ""},
		{`{"bool":"yes"}`, "bool:TYPE_MISMATCH"},
		{`{"bool":0}`, "bool:TYPE_MISMATCH"},
		{`{"date":"2026-12-06"}`, ""},
		{`{"date":"2026-02-30"}`, "date:TYPE_MISMATCH"},
		{`{"date":"2026-12-06T00:00:00Z"}`, "date:TYPE_MISMATCH"},
		{`{"date":"tomorrow"}`, "date:TYPE_MISMATCH"},
		{`{"datetime":"2026-12-06T04:50:10Z"}`, ""},
		{`{"datetime":"2026-12-06T04:50:10.123456789Z"}`, ""},
		{`{"datetime":"2026-12-06T04:50:10+07:00"}`, "datetime:TYPE_MISMATCH"},
		{`{"datetime":"2026-12-06T24:00:00Z"}`, "datetime:TYPE_MISMATCH"},
		{`{"datetime":"2026-12-06"}`, "datetime:TYPE_MISMATCH"},
		{`{"enum":"c"}`, "enum:INVALID_ENUM_VALUE"},
		{`{"enum":["a"]}`, "enum:INVALID_ENUM_VALUE"},
		{`{"tags":"a"}`, "tags:TYPE_MISMATCH"},
		{`{"tags":["a",5]}`, "tags.1:TYPE_MISMATCH"},
		{`{"lines":{"qty":1}}`, "lines:TYPE_MISMATCH"},
		{`{"lines":["line-1"]}`, "lines.0:TYPE_MISMATCH"},
		{`{"address":"Main Street"}`, "address:TYPE_MISMATCH"},
		{`{"contact":"home"}`, "contact:TYPE_MISMATCH"},
		{`{"contact":{"kind":"home"}}`, ""},
		{`{"money":"12.50"}`, "money:TYPE_MISMATCH"},
		{`{"money":{"amount":"12.50"}}`, ""},
		{`{"owner":"u-1"}`, ""},
		{`{"owner":7}`, ""},
		{`{"owner":{"id":"u-1"}}`, "owner:TYPE_MISMATCH"},
		{`{"json":{"any":["thing",1]}}`, ""},
		{`{"shape":5}`, ""},
	} {
		if got := found(e.Validate("Thing", record(t, c.record))); got != c.want {
			t.Errorf("%s: expected %q, got %q", c.record, c.want, got)
		}
	}
}

func TestAFormatIsChecked(t *testing.T) {
	e := typedEngine(t)
	for _, c := range []struct{ record, want string }{
		{`{"email":"name@example.com"}`, ""},
		{`{"email":"name"}`, "email:INVALID_FORMAT"},
		{`{"email":"na me@example.com"}`, "email:INVALID_FORMAT"},
		{`{"email":"na\u00a0me@example.com"}`, "email:INVALID_FORMAT"},
		{`{"email":"a@b@example.com"}`, "email:INVALID_FORMAT"},
		{`{"url":"https://example.com/100%/a?b=c#d"}`, ""},
		{`{"url":"HTTP://localhost:8080"}`, ""},
		{`{"url":"example.com"}`, "url:INVALID_FORMAT"},
		{`{"url":"javascript:alert(1)"}`, "url:INVALID_FORMAT"},
		{`{"url":"ftp://example.com"}`, "url:INVALID_FORMAT"},
		{`{"url":"https://"}`, "url:INVALID_FORMAT"},
		{`{"url":"https://exa mple.com"}`, "url:INVALID_FORMAT"},
		{`{"url":"https://example.com:99999"}`, "url:INVALID_FORMAT"},
		{`{"uuid":"123E4567-e89b-12d3-a456-426614174000"}`, ""},
		{`{"uuid":"123e4567e89b12d3a456426614174000"}`, "uuid:INVALID_FORMAT"},
	} {
		if got := found(e.Validate("Thing", record(t, c.record))); got != c.want {
			t.Errorf("%s: expected %q, got %q", c.record, c.want, got)
		}
	}
}

func TestABoundIsChecked(t *testing.T) {
	e := typedEngine(t)
	for _, c := range []struct{ record, want, message string }{
		{`{"int":0}`, "int:MIN_CONSTRAINT", "Field 'int' must be >= 1"},
		{`{"int":"11"}`, "int:MAX_CONSTRAINT", "Field 'int' must be <= 10"},
		{`{"int":10}`, "", ""},
		{`{"float":0.25}`, "float:MIN_CONSTRAINT", "Field 'float' must be >= 0.5"},
		{`{"decimal":"0.001"}`, "decimal:MIN_CONSTRAINT", "Field 'decimal' must be >= 0.01"},
		{`{"decimal":"100.01"}`, "decimal:MAX_CONSTRAINT", "Field 'decimal' must be <= 100"},
		{`{"string":"a"}`, "string:MIN_CONSTRAINT", "Field 'string' must have at least 2 characters"},
		{`{"string":"abcde"}`, "string:MAX_CONSTRAINT", "Field 'string' must have at most 4 characters"},
		// Code points, not bytes or UTF-16 units (spec/semantics/strings.md).
		{`{"string":"\ud834\udd1e\ud834\udd1e\ud834\udd1e\ud834\udd1e"}`, "", ""},
		{`{"string":"\ud834\udd1e"}`, "string:MIN_CONSTRAINT", "Field 'string' must have at least 2 characters"},
		{`{"tags":[]}`, "tags:MIN_CONSTRAINT", "Field 'tags' must have at least 1 item"},
		{`{"tags":["a","b","c"]}`, "tags:MAX_CONSTRAINT", "Field 'tags' must have at most 2 items"},
	} {
		result := e.Validate("Thing", record(t, c.record))
		if got := found(result); got != c.want {
			t.Errorf("%s: expected %q, got %q", c.record, c.want, got)
		} else if c.want != "" && result.Errors[0].Message != c.message {
			t.Errorf("%s: expected the message %q, got %q", c.record, c.message, result.Errors[0].Message)
		}
	}
}

func TestARowOfAnEmbeddedEntityIsChecked(t *testing.T) {
	e := typedEngine(t)
	for _, c := range []struct{ record, want string }{
		{`{"lines":[{"qty":1,"price":"2.50"},{"qty":"2"}]}`, ""},
		{`{"lines":[{"qty":1},{"qty":0},{}]}`, "lines.1.qty:MIN_CONSTRAINT lines.2.qty:REQUIRED_FIELD"},
		{`{"lines":[{"qty":1,"price":"much","notes":["a",5]}]}`, "lines.0.notes.1:TYPE_MISMATCH lines.0.price:INVALID_DECIMAL"},
		{`{"address":{"floor":"up","rent":"10.00"}}`, "address.floor:TYPE_MISMATCH"},
	} {
		if got := found(e.Validate("Thing", record(t, c.record))); got != c.want {
			t.Errorf("%s: expected %q, got %q", c.record, c.want, got)
		}
	}
}

// A form sends "" for what it left empty, and no value of these types is blank.
func TestABlankIsNoValue(t *testing.T) {
	e := typedEngine(t)
	blank := record(t, `{"int":"","float":"","decimal":"","bool":"","date":"","datetime":"","email":"","url":"","uuid":"","enum":"","owner":""}`)
	if got := found(e.Validate("Thing", blank)); got != "" {
		t.Fatalf("expected blanks to be absent, got %q", got)
	}
	for name, value := range e.DecodeRecord("Thing", blank) {
		if value != nil {
			t.Errorf("%s: expected a blank to be stored as null, got %#v", name, value)
		}
	}
	if got := e.DecodeRecord("Thing", map[string]any{"string": ""}); got["string"] != "" {
		t.Fatalf("expected a blank text to stay one, got %#v", got)
	}
}

// A store hands back what its driver reads, which is not always what JSON holds.
func TestAValueOfADriverIsOfItsType(t *testing.T) {
	type label string
	e := typedEngine(t)
	now := time.Date(2026, 3, 1, 10, 0, 0, 0, time.FixedZone("WIB", 7*3600))
	for _, c := range []struct {
		field string
		value any
		want  string
	}{
		{"int", int32(5), ""},
		{"int", uint8(50), "int:MAX_CONSTRAINT"},
		{"int", big.NewInt(5), ""},
		{"int", json.Number("5"), ""},
		{"float", float32(1.5), ""},
		{"date", now, ""},
		{"datetime", now, ""},
		{"int", now, "int:TYPE_MISMATCH"},
		{"string", label("abc"), ""},
		{"enum", label("a"), ""},
		{"enum", label("c"), "enum:INVALID_ENUM_VALUE"},
		{"tags", []string{"a", "b"}, ""},
		{"tags", []string{"a", "b", "c"}, "tags:MAX_CONSTRAINT"},
		{"tags", []int{1}, "tags.0:TYPE_MISMATCH"},
		{"lines", []map[string]any{{"qty": 0}}, "lines.0.qty:MIN_CONSTRAINT"},
	} {
		if got := found(e.Validate("Thing", map[string]any{c.field: c.value})); got != c.want {
			t.Errorf("%s %T: expected %q, got %q", c.field, c.value, c.want, got)
		}
	}
}

func TestADecimalInsideAnEmbeddedEntityIsReadAndWritten(t *testing.T) {
	e := typedEngine(t)
	decoded := e.DecodeRecord("Thing", record(t, `{"address":{"rent":"10.50"},"tags":[]}`))
	if rent := decoded["address"].(map[string]any)["rent"]; rent != 10.5 {
		t.Fatalf("expected the rent to be a number, got %#v", rent)
	}
	encoded, err := json.Marshal(e.EncodeRecord("Thing", decoded))
	if err != nil || string(encoded) != `{"address":{"rent":"10.50"},"tags":[]}` {
		t.Fatalf("expected the wire form, got %s, %v", encoded, err)
	}
}

func record(t *testing.T, text string) map[string]any {
	t.Helper()
	var values map[string]any
	if err := json.Unmarshal([]byte(text), &values); err != nil {
		t.Fatal(err)
	}
	return values
}
