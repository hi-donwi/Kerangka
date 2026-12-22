package engine

import (
	"encoding"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/hi-donwi/kerangka/sdk/go/pkg/kir"
)

// Rules and invariants of an entity (spec/semantics/rules.md, spec/semantics/invariants.md). The
// codes and the choice of a version follow `validate` in packages/engine-ts/src/engine.ts, which is
// the reference. This engine evaluates less than the reference does, and a check it cannot evaluate
// is reported as unsupported: a caller that went on without it would accept what the model forbids.

var (
	// errBeyondSubset is a check that this engine cannot evaluate, on any record.
	errBeyondSubset = errors.New("the check is outside the subset this engine evaluates")
	// errWrongValue is a value that the check cannot be evaluated on, such as text for a number.
	errWrongValue = errors.New("the check cannot be evaluated on this record")
)

// anyNumber of arguments.
const anyNumber = -1

// checkOperators are the operators of the subset, with the fewest and the most arguments of each.
var checkOperators = map[string][2]int{
	"!": {1, 1}, "not": {1, 1},
	"&&": {2, 2}, "and": {2, 2}, "||": {2, 2}, "or": {2, 2},
	"==": {2, 2}, "eq": {2, 2}, "!=": {2, 2}, "neq": {2, 2},
	"<": {2, 2}, "lt": {2, 2}, "<=": {2, 2}, "lte": {2, 2},
	">": {2, 2}, "gt": {2, 2}, ">=": {2, 2}, "gte": {2, 2},
	"abs": {1, 1}, "round": {1, 2}, "ceil": {1, 1}, "floor": {1, 1}, "min": {2, 2}, "max": {2, 2},
	"lower": {1, 1}, "upper": {1, 1}, "trim": {1, 1}, "len": {1, 1},
	"contains": {2, 2}, "startsWith": {2, 2}, "in": {2, 2}, "isSet": {1, 1},
	"concat": {0, anyNumber}, "coalesce": {0, anyNumber},
}

// checker evaluates the checks of one entity on one record.
type checker struct {
	engine     *ReferenceEngine
	entityName string
	entity     kir.Entity
	record     map[string]any
}

// rules reports every rule that the record does not hold to, or that this engine cannot evaluate.
func (c checker) rules(now time.Time) []ValidationError {
	var errs []ValidationError
	for _, raw := range c.entity.Rules {
		rule, _ := raw.(map[string]any)
		check, failure := rule["check"], ruleError(rule, "RULE")
		if rule["versions"] != nil {
			versions, ok := rule["versions"].([]any)
			if !ok {
				check = nil
			}
			if len(versions) > 0 {
				version, refusal := c.version(rule, versions, now)
				if refusal != nil {
					errs = append(errs, *refusal)
					continue
				}
				check = version["check"]
				if message, ok := version["message"].(string); ok {
					failure.Message = message
				}
			}
		}
		errs = c.report(errs, failure, "RULE", rule["when"], check)
	}
	return errs
}

// invariants reports every invariant that the record breaks, or that this engine cannot evaluate.
func (c checker) invariants() []ValidationError {
	var errs []ValidationError
	for _, raw := range c.entity.Invariants {
		invariant, _ := raw.(map[string]any)
		errs = c.report(errs, ruleError(invariant, "INVARIANT"), "INVARIANT", invariant["when"], invariant["assert"])
	}
	return errs
}

func ruleError(rule map[string]any, kind string) ValidationError {
	failure := ValidationError{Code: kind + "_FAILED"}
	failure.ID, _ = rule["id"].(string)
	failure.Field, _ = rule["field"].(string)
	failure.Message, _ = rule["message"].(string)
	return failure
}

// report adds failure to errs under the code that fits, unless the check holds.
func (c checker) report(errs []ValidationError, failure ValidationError, kind string, when, check any) []ValidationError {
	holds, err := c.holds(check)
	// The compiler writes no `when`. The specification has one, which the reference does not apply.
	if err == errBeyondSubset || when != nil {
		failure.Code = kind + "_UNSUPPORTED"
		failure.Message = fmt.Sprintf("%s '%s' needs something this engine cannot evaluate yet; run it through the reference engine",
			strings.ToLower(kind), failure.ID)
	} else if err != nil {
		failure.Code = kind + "_EVALUATION_ERROR"
	} else if holds {
		return errs
	}
	return append(errs, failure)
}

func (c checker) holds(check any) (bool, error) {
	closed, err := c.fill(check)
	if err != nil {
		return false, err
	}
	outcome := evalNode(closed, nil, nil)
	if !outcome.Supported {
		// Its operators are all known, so one of them did not take the values.
		return false, errWrongValue
	}
	return truthy(outcome.Value), nil
}

// fill returns the check with the values of the record in place of what it binds. It reads the
// whole check, so whether this engine supports one does not depend on the record: a part that is
// out of reach is found even when `||` would not come to it.
func (c checker) fill(node any) (any, error) {
	n, ok := node.(map[string]any)
	if !ok {
		return nil, errBeyondSubset
	}
	if _, ok := n["literal"]; ok {
		return n, nil
	}
	if path, ok := n["$bind"].(string); ok {
		value, err := c.value(path)
		return map[string]any{"literal": value}, err
	}
	op, _ := n["$expr"].(string)
	args, _ := n["args"].([]any)
	count, known := checkOperators[op]
	if !known || len(args) < count[0] || (count[1] != anyNumber && len(args) > count[1]) {
		return nil, errBeyondSubset
	}
	filled := make([]any, len(args))
	var failure error
	for i, arg := range args {
		value, err := c.fill(arg)
		if failure == nil || err == errBeyondSubset {
			failure = err
		}
		filled[i] = value
	}
	return map[string]any{"$expr": op, "args": filled}, failure
}

// value is what a path names in the record, as the reference reads it. What this engine would read
// otherwise is an error: a null in its place makes a negated check hold.
func (c checker) value(path string) (any, error) {
	if strings.Contains(path, "[") {
		return nil, errBeyondSubset
	}
	// A record is checked the same for every actor, and the reference finds none here either.
	if strings.HasPrefix(path, "actor.") {
		return nil, nil
	}
	names := strings.Split(strings.TrimPrefix(path, "record."), ".")
	def, declared := c.entity.Fields[names[0]]
	if !declared && !c.engine.keepsBesideFields(c.entityName, names[0]) {
		return nil, errBeyondSubset
	}
	value := c.record[names[0]]
	if compute := computeOf(def); compute != nil && (value == nil || !isCallForm(compute)) {
		return nil, errBeyondSubset
	}
	value, err := c.engine.readValue(def, value)
	for _, name := range names[1:] {
		if err != nil {
			return nil, err
		}
		switch inside := value.(type) {
		case map[string]any:
			target := targetName(def)
			entity, known := c.engine.doc.Entities[target]
			switch {
			case known && entity.Embedded:
				def = entity.Fields[name]
			case known:
				return nil, errWrongValue // An object where the key of a record belongs.
			case target == "" || target == "json":
				def = nil
			default:
				return nil, errBeyondSubset // A value type, which this engine does not load.
			}
			value, err = c.engine.readValue(def, inside[name])
		case []any:
			return nil, errBeyondSubset
		default:
			return nil, nil
		}
	}
	return value, err
}

// readValue is a value of a record as a check reads it: a number that travelled as text is that
// number, and a blank is no value for a type that has none. A value of another type than the field
// declares is an error, because it answers a comparison with false and its negation with true.
func (e *ReferenceEngine) readValue(def, value any) (any, error) {
	typeName := strings.ToLower(fieldTypeName(def))
	// What a SQL driver has a type of its own for, such as a time or a UUID.
	if at, ok := value.(time.Time); ok && typeName == "date" {
		value = at.Format(time.DateOnly)
	} else if ok {
		value = at.UTC().Format(time.RFC3339Nano)
	} else if own, ok := value.(encoding.TextMarshaler); ok {
		text, err := own.MarshalText()
		if err != nil {
			return nil, errWrongValue
		}
		value = string(text)
	}
	if value == nil {
		return nil, nil
	}
	suits := true
	switch typeName {
	case "int", "integer", "float", "number", "double", "decimal":
		if text, ok := value.(string); ok {
			text = strings.TrimSpace(text)
			if text == "" {
				return nil, nil
			}
			if decimalWireRegex.MatchString(text) {
				value, _ = exactDecimal(text)
			}
		}
		_, suits = toRat(value)
	case "bool", "boolean":
		if value == "" {
			return nil, nil
		}
		_, suits = value.(bool)
	case "date", "datetime", "instant", "time", "email", "url", "uuid", "enum":
		if value == "" {
			return nil, nil
		}
		_, suits = value.(string)
	case "string", "text":
		_, suits = value.(string)
	case "ref":
		if value == "" {
			return nil, nil
		}
	}
	if !suits {
		return nil, errWrongValue
	}

	switch v := value.(type) {
	case string, bool, map[string]any:
		return v, nil
	case []any:
		var element any
		if d, ok := def.(map[string]any); ok {
			element = d["element"]
		}
		items := make([]any, len(v))
		for i, item := range v {
			read, err := e.readValue(element, item)
			if err != nil {
				return nil, err
			}
			items[i] = read
		}
		return items, nil
	}
	if _, ok := toRat(value); !ok {
		return nil, errWrongValue
	}
	return value, nil
}

// keepsBesideFields reports whether a record may hold a property that its entity does not declare.
func (e *ReferenceEngine) keepsBesideFields(entityName, name string) bool {
	return name == "id" || name == keyOf(e.doc.Entities[entityName]) || storeOwned[name] || e.isTenantName(entityName, name)
}

func computeOf(def any) any {
	d, _ := def.(map[string]any)
	return d["compute"]
}

// isCallForm reports whether a compute is one of the two forms that Compute evaluates. A compiled
// expression is not, and the field it belongs to is left as it is.
func isCallForm(compute any) bool {
	if text, ok := compute.(string); ok {
		return strings.Contains(text, "(") && strings.HasSuffix(text, ")")
	}
	form, _ := compute.(map[string]any)
	return form["type"] == "call"
}

// targetName is the entity or type that the value of a field is one of.
func targetName(def any) string {
	if d, ok := def.(map[string]any); ok {
		if target, _ := d["target"].(string); target != "" {
			return target
		}
	}
	return fieldTypeName(def)
}

// version is the version of a rule whose period contains the effective date of the record: both of
// its days count, and one without validTo lasts until the next begins. A date outside every period
// is an error, not a rule that does not apply.
func (c checker) version(rule map[string]any, versions []any, now time.Time) (map[string]any, *ValidationError) {
	refuse := func(code, message string) (map[string]any, *ValidationError) {
		refusal := ruleError(rule, "RULE")
		refusal.Code, refusal.Message = code, message
		return nil, &refusal
	}

	at := now.UTC().Format(time.DateOnly)
	if field, _ := rule["effectiveDate"].(string); field != "" {
		value, err := c.value(field)
		if err == errBeyondSubset {
			return refuse("RULE_UNSUPPORTED", fmt.Sprintf("Field '%s' selects the effective date, and this engine cannot read it yet; run it through the reference engine", field))
		}
		if err == nil && isBlank(value) {
			return refuse("EFFECTIVE_DATE_MISSING", fmt.Sprintf("Field '%s' selects the effective date but the record has no value for it.", field))
		}
		if at = dayOf(value); at == "" {
			return refuse("EFFECTIVE_DATE_INVALID", fmt.Sprintf("'%v' is not a date, so no period can be selected.", c.record[field]))
		}
	}

	var applicable map[string]any
	for _, raw := range versions {
		version, _ := raw.(map[string]any)
		if from := dayOf(version["validFrom"]); from != "" && from <= at {
			applicable = version
		}
	}
	if applicable == nil {
		first, _ := versions[0].(map[string]any)
		starts := dayOf(first["validFrom"])
		if starts == "" {
			starts = at
		}
		return refuse("EFFECTIVE_VERSION_BEFORE_ORIGIN", fmt.Sprintf("No version covers %s; the first one starts on %s.", at, starts))
	}
	if to := dayOf(applicable["validTo"]); to != "" && at > to {
		return refuse("EFFECTIVE_VERSION_GAP", fmt.Sprintf("No version covers %s; the closest one ended on %s.", at, to))
	}
	return applicable, nil
}

var leadingDay = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}`)

// dayOf is the day a date or an instant begins with, as YYYY-MM-DD, which sorts as the days do. It
// is empty for anything else.
func dayOf(value any) string {
	text, _ := value.(string)
	day := leadingDay.FindString(strings.TrimSpace(text))
	if _, err := time.Parse(time.DateOnly, day); err != nil {
		return ""
	}
	return day
}

// Unsupported reports whether a rule or an invariant could not be evaluated by this engine, so that
// the record is neither valid nor invalid. The caller must refuse it either way.
func (r ValidationResult) Unsupported() bool {
	return slices.ContainsFunc(r.Errors, func(err ValidationError) bool {
		return strings.HasSuffix(err.Code, "_UNSUPPORTED")
	})
}
