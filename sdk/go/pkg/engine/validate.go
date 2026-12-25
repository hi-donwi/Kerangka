package engine

import (
	"cmp"
	"encoding"
	"fmt"
	"math/big"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// The declared type, bounds and format of a field (ADR-0054). The codes, the messages and what
// counts as blank follow `validateFields` in packages/engine-ts/src/engine.ts, the reference.

// maxDepth is how deep embedded entities are followed, so that one that holds itself ends.
const maxDepth = 16

// maxSafeInteger is the largest whole number that every engine holds exactly: 2^53 - 1.
const maxSafeInteger = 1<<53 - 1

// isBlankAbsent reports whether no value of a type is blank. A form sends "" for what it left empty.
func isBlankAbsent(typeName string) bool {
	switch typeName {
	case "bool", "boolean", "date", "datetime", "instant", "time", "email", "url", "uuid", "enum", "ref", "decimal":
		return true
	}
	return isWhole(typeName) || isFloat(typeName)
}

func isWhole(typeName string) bool { return typeName == "int" || typeName == "integer" }

func isFloat(typeName string) bool {
	return typeName == "float" || typeName == "number" || typeName == "double"
}

// typeOf is the type a field declares: the name of an entity or of a value type as the model writes
// it, and any other in lower case.
func (e *ReferenceEngine) typeOf(def any) string {
	name := fieldTypeName(def)
	if _, ok := e.doc.Entities[name]; ok {
		return name
	}
	if _, ok := e.doc.Types[name]; ok {
		return name
	}
	return strings.ToLower(name)
}

// plainValue is a value in the form JSON has for it, when a driver or the host has a type of its
// own. What it has no form for stays as it is.
func plainValue(typeName string, value any) any {
	switch v := value.(type) {
	case nil, string, bool, float64, Decimal, []any, map[string]any:
		return value
	case time.Time:
		if typeName == "date" {
			return v.Format(time.DateOnly)
		}
		return v.UTC().Format(time.RFC3339Nano)
	}
	held := reflect.ValueOf(value)
	if held.Kind() == reflect.Pointer && held.IsNil() {
		return nil
	}
	if at, ok := value.(*time.Time); ok {
		return plainValue(typeName, *at)
	}
	if own, ok := value.(encoding.TextMarshaler); ok {
		if text, err := own.MarshalText(); err == nil {
			return string(text)
		}
		return value
	}
	switch held.Kind() {
	case reflect.Pointer:
		return plainValue(typeName, held.Elem().Interface())
	case reflect.String:
		return held.String()
	case reflect.Bool:
		return held.Bool()
	case reflect.Slice:
		if held.Type().Elem().Kind() == reflect.Uint8 {
			return value
		}
		items := make([]any, held.Len())
		for i := range items {
			items[i] = held.Index(i).Interface()
		}
		return items
	case reflect.Map:
		if held.Type().Key().Kind() != reflect.String {
			return value
		}
		entries := make(map[string]any, held.Len())
		for _, name := range held.MapKeys() {
			entries[name.String()] = held.MapIndex(name).Interface()
		}
		return entries
	}
	return value
}

// problem is what is wrong with a value of a field.
type problem struct{ code, message string }

func mismatch(expected string) *problem { return &problem{"TYPE_MISMATCH", "must be " + expected} }
func misformed(expected string) *problem {
	return &problem{"INVALID_FORMAT", "must be " + expected}
}

// validateFields reports what is wrong with the fields of a record, or of a row of an embedded
// entity, whose errors name the field by its path (`lines.0.qty`).
func (e *ReferenceEngine) validateFields(defs, record map[string]any, prefix string, depth int) []ValidationError {
	var errs []ValidationError
	for _, name := range sortedNames(defs) {
		path := prefix + name
		def, _ := defs[name].(map[string]any)
		value := record[name]
		required, _ := def["required"].(bool)
		switch _, given := record[name]; {
		case !given && prefix == "" && !e.hasKnownDefault(def):
			errs = append(errs, ValidationError{Field: path, Code: "DEFAULT_UNSUPPORTED",
				Message: fmt.Sprintf("Field '%s' has a default this engine cannot evaluate yet; give the field a value, or run it through the reference engine", path)})
		case required && isBlank(value):
			errs = append(errs, ValidationError{Field: path, Code: "REQUIRED_FIELD", Message: fmt.Sprintf("Field '%s' is required", path)})
		default:
			errs = append(errs, e.validateValue(defs[name], value, path, depth)...)
		}
	}
	return errs
}

// validateValue reports what is wrong with a value of a field, or of an item of a list. A value of
// the wrong type is not also held to the bounds.
func (e *ReferenceEngine) validateValue(def, value any, path string, depth int) []ValidationError {
	typeName := e.typeOf(def)
	value = e.decodeValue(def, plainValue(typeName, value), depth)
	if isBlank(value) || depth > maxDepth {
		return nil
	}
	var errs []ValidationError
	report := func(found problem) {
		errs = append(errs, ValidationError{Field: path, Code: found.code, Message: fmt.Sprintf("Field '%s' %s", path, found.message)})
	}
	if wrong := e.valueProblem(def, typeName, value); wrong != nil {
		report(*wrong)
		return errs
	}
	for _, broken := range boundProblems(def, typeName, value) {
		report(broken)
	}

	switch held := value.(type) {
	case []any:
		if element := elementOf(def); typeName == "list" && element != nil {
			for i, item := range held {
				errs = append(errs, e.validateValue(element, item, path+"."+strconv.Itoa(i), depth+1)...)
			}
		}
	case map[string]any:
		if name := e.embeddedIn(def); e.doc.Entities[name].Embedded {
			entity := e.doc.Entities[name]
			broken := e.validateFields(entity.Fields, held, path+".", depth+1)
			// As for a value type: a rule is only asked about a row whose fields hold.
			if len(broken) == 0 {
				broken = e.checkHeld(name, entity, held, path)
			}
			errs = append(errs, broken...)
		}
		if of, typed := e.valueType(targetName(def)); typed {
			errs = append(errs, e.validateTyped(targetName(def), of, held, path, depth)...)
		}
	}
	return errs
}

// valueProblem is what keeps a value from being one of its type, or nil. A type this engine does
// not know, such as json, takes any value.
func (e *ReferenceEngine) valueProblem(def any, typeName string, value any) *problem {
	text, isText := value.(string)
	switch typeName {
	case "string", "text", "email", "url", "uuid":
		switch {
		case !isText:
			return mismatch("text")
		case typeName == "email" && !emailShape.MatchString(text):
			return misformed(`an email address, such as "name@example.com"`)
		case typeName == "url" && !isWebURL(text):
			return misformed(`a web address starting with http:// or https://, such as "https://example.com"`)
		case typeName == "uuid" && !uuidShape.MatchString(text):
			return misformed(`a UUID, such as "123e4567-e89b-12d3-a456-426614174000"`)
		}
	case "int", "integer":
		number, ok := toRat(value)
		if !ok || !number.IsInt() || new(big.Int).Abs(number.Num()).Cmp(big.NewInt(maxSafeInteger)) > 0 {
			return mismatch("a whole number between -9007199254740991 and 9007199254740991")
		}
	case "float", "number", "double":
		if _, ok := toRat(value); !ok {
			return mismatch("a number")
		}
	case "decimal":
		if _, ok := toRat(value); !ok {
			return &problem{"INVALID_DECIMAL", `must be a decimal number, such as "12.50"`}
		}
	case "bool", "boolean":
		if _, ok := value.(bool); !ok {
			return mismatch("true or false")
		}
	case "date":
		if !dateShape.MatchString(text) || dayOf(text) == "" {
			return mismatch(`a date written YYYY-MM-DD, such as "2026-12-06"`)
		}
	case "datetime", "instant":
		if !instantShape.MatchString(text) || dayOf(text) == "" {
			return mismatch(`a UTC datetime written YYYY-MM-DDTHH:MM:SSZ, such as "2026-12-06T04:50:10.000Z"`)
		}
	case "enum":
		if values := enumValues(def); values != nil {
			given, known := textOf(value)
			if !known || !slices.Contains(values, given) {
				return &problem{"INVALID_ENUM_VALUE", "must be one of: " + strings.Join(values, ", ")}
			}
		}
	case "list":
		if _, ok := value.([]any); !ok {
			return mismatch("a list")
		}
	default:
		target := e.embeddedIn(def)
		if _, ok := value.(map[string]any); target != "" && !ok {
			return mismatch("an object")
		}
		if typeName == "ref" && target == "" {
			if _, isNumber := toRat(value); !isText && !isNumber {
				d, _ := def.(map[string]any)
				of, _ := d["target"].(string)
				return mismatch(fmt.Sprintf("the key of a %s record", cmp.Or(of, "referenced")))
			}
		}
	}
	return nil
}

// boundProblems are the bounds a value is outside of. They measure what the type measures: the
// value of a number, the code points of a text, the items of a list.
func boundProblems(def any, typeName string, value any) []problem {
	d, _ := def.(map[string]any)
	var measured *big.Rat
	unit := ""
	switch held := value.(type) {
	case string:
		if typeName != "string" && typeName != "text" && typeName != "email" && typeName != "url" {
			return nil
		}
		measured, unit = new(big.Rat).SetInt64(int64(utf8.RuneCountInString(held))), "character"
	case []any:
		if typeName != "list" {
			return nil
		}
		measured, unit = new(big.Rat).SetInt64(int64(len(held))), "item"
	default:
		number, ok := toRat(value)
		if !ok {
			return nil
		}
		measured = number
	}

	var broken []problem
	for _, bound := range []struct {
		name, code, number, size string
		side                     int
	}{
		{"min", "MIN_CONSTRAINT", ">=", "at least", -1},
		{"max", "MAX_CONSTRAINT", "<=", "at most", 1},
	} {
		limit, ok := boundOf(d[bound.name])
		if !ok || measured.Cmp(limit) != bound.side {
			continue
		}
		text := formatDecimal(limit, -1)
		message := fmt.Sprintf("must be %s %s", bound.number, text)
		if unit != "" {
			message = fmt.Sprintf("must have %s %s %s", bound.size, text, unit)
			if text != "1" {
				message += "s"
			}
		}
		broken = append(broken, problem{bound.code, message})
	}
	return broken
}

func boundOf(declared any) (*big.Rat, bool) {
	if text, ok := declared.(string); ok && decimalWireRegex.MatchString(text) {
		return new(big.Rat).SetString(text)
	}
	return toRat(declared)
}

func elementOf(def any) any {
	d, _ := def.(map[string]any)
	return d["element"]
}

func enumValues(def any) []string {
	d, _ := def.(map[string]any)
	declared, ok := plainValue("list", d["values"]).([]any)
	if !ok {
		return nil
	}
	values := make([]string, 0, len(declared))
	for _, value := range declared {
		if text, ok := textOf(value); ok {
			values = append(values, text)
		}
	}
	return values
}

// embeddedIn is the embedded entity or the value type that a field holds an object of, and empty
// for a field that holds neither.
func (e *ReferenceEngine) embeddedIn(def any) string {
	target := targetName(def)
	if _, ok := e.doc.Types[target]; ok || e.doc.Entities[target].Embedded {
		return target
	}
	return ""
}

var (
	dateShape    = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)
	instantShape = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,9})?Z$`)
	uuidShape    = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	// The white space of Unicode, of which \s holds the ASCII part alone.
	emailShape = regexp.MustCompile(`^[^\s\v\p{Z}\x{FEFF}@]+@[^\s\v\p{Z}\x{FEFF}@]+\.[^\s\v\p{Z}\x{FEFF}@]+$`)
	webURL     = regexp.MustCompile(`(?i)^https?://(?:[^/?#\\\s]*@)?(?:\[[0-9a-f:.]+\]|[^/?#\\@:\[\]<>^|%\s\v\p{Z}\p{Cc}\x{FEFF}]+)(?::(\d*))?(?:[/?#\\][^\s\v\p{Z}\x{FEFF}]*)?$`)
)

// isWebURL reports whether text is an absolute http or https URL with a host. net/url is not asked,
// because it refuses a path that browsers follow, such as one with a bare percent sign.
func isWebURL(text string) bool {
	parts := webURL.FindStringSubmatch(text)
	if parts == nil {
		return false
	}
	port := strings.TrimLeft(parts[1], "0")
	number, err := strconv.Atoi(cmp.Or(port, "0"))
	return err == nil && number <= 65535
}
