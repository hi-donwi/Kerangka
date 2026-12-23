package engine

import (
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"slices"
	"strings"
	"time"

	"github.com/hi-donwi/kerangka/sdk/go/pkg/kir"
)

// The statements of a transition, and the cells they hold (spec/semantics/cells.md). `resolveCell`
// and `applyStatements` in packages/engine-ts/src/engine.ts are the reference. This engine runs
// `set` and `emit`, and evaluates less than the reference does. What it cannot run or evaluate
// refuses the transition (ADR-0008): a skipped statement, or the text of an expression in place of
// its value, would be stored as if the model had been followed.

// k1Functions are the functions of K1, in packages/k1/src/builtins.ts and its evaluator.
var k1Functions = map[string]bool{
	"abs": true, "addDays": true, "addDuration": true, "avg": true, "ceil": true, "clamp": true,
	"coalesce": true, "concat": true, "contains": true, "count": true, "diffDays": true, "exp": true,
	"floor": true, "if": true, "in": true, "isSet": true, "isUnchanged": true, "len": true, "log": true,
	"log10": true, "lower": true, "max": true, "min": true, "now": true, "pow": true, "power": true,
	"round": true, "sqrt": true, "startsWith": true, "sum": true, "today": true, "trim": true, "upper": true,
	"and": true, "or": true, "not": true, "neg": true, "eq": true, "neq": true,
	"lt": true, "lte": true, "gt": true, "gte": true,
	"add": true, "subtract": true, "multiply": true, "divide": true, "mod": true,
}

// arithmetic are the binary operators this engine does not compute.
var arithmetic = map[string]bool{
	"+": true, "-": true, "*": true, "/": true, "%": true,
	"add": true, "subtract": true, "multiply": true, "divide": true, "mod": true,
}

// skipsArguments are the operators that need not evaluate all of their arguments.
var skipsArguments = map[string]bool{"&&": true, "and": true, "||": true, "or": true, "coalesce": true, "if": true}

// errNotExpression is a text that reads as an expression but calls a function no one has, such as
// `Closed (auto)`. It is a text.
var errNotExpression = errors.New("the text is not an expression")

// cells resolves the cells of one statement.
type cells struct {
	engine *ReferenceEngine
	entity kir.Entity
	record map[string]any
	now    time.Time
	// isEvent is a cell in the data of an event, which sees neither the actor nor the input.
	isEvent bool
	// pending are the fields that the statement itself assigns. The order in which a model writes
	// them is lost, so whether a cell reads the value before or after is not known.
	pending map[string]any
	// own is the field the cell is for.
	own string
}

// resolve returns the value of a cell, or an error when this engine cannot evaluate it.
func (c cells) resolve(cell any) (any, error) {
	switch held := cell.(type) {
	case string:
		text := strings.TrimSpace(held)
		if quoted, ok := unquoted(text); ok {
			return quoted, nil
		}
		node, err := parseK1(text)
		if _, isLiteral := node["literal"]; err != nil || isLiteral {
			return held, nil
		}
		value, err := c.evaluate(node)
		if err == errNotExpression || (err == nil && value == nil) {
			return held, nil
		}
		return value, err
	case []any:
		items := make([]any, len(held))
		for i, item := range held {
			value, err := c.resolve(item)
			if err != nil {
				return nil, err
			}
			items[i] = value
		}
		return items, nil
	case map[string]any:
		if literal, ok := held["literal"]; ok && !isText(held["operator"]) {
			return literal, nil
		}
		if node := cellNode(held); node != nil {
			value, err := c.evaluate(node)
			if err == nil && value == nil {
				err = errWrongValue // The node itself would stand in the record.
			}
			return value, err
		}
		entries := make(map[string]any, len(held))
		for name, entry := range held {
			value, err := c.resolve(entry)
			if err != nil {
				return nil, err
			}
			entries[name] = value
		}
		return entries, nil
	}
	return cell, nil
}

// cellNode is the node that an object in a cell stands for, or nil when it is a plain object.
func cellNode(cell map[string]any) map[string]any {
	if operator, ok := cell["operator"].(string); ok {
		var args any
		for _, name := range []string{"args", "value", "path"} {
			if args = cell[name]; args != nil {
				break
			}
		}
		declared, ok := args.([]any)
		if !ok && args != nil {
			return map[string]any{"$expr": nil}
		}
		nodes := make([]any, len(declared))
		for i, arg := range declared {
			nodes[i] = argumentNode(arg)
		}
		return map[string]any{"$expr": operator, "args": nodes}
	}
	_, isBind := cell["$bind"]
	_, isCall := cell["$expr"]
	if isBind || isCall {
		return cell
	}
	return nil
}

// argumentNode is the node of an argument of an `operator` cell.
func argumentNode(arg any) any {
	switch held := arg.(type) {
	case string:
		text := strings.TrimSpace(held)
		if quoted, ok := unquoted(text); ok {
			return map[string]any{"literal": quoted}
		}
		node, err := parseK1(text)
		if _, isLiteral := node["literal"]; err != nil || isLiteral {
			return map[string]any{"literal": held}
		}
		return node
	case map[string]any:
		if _, ok := held["literal"]; ok {
			return held
		}
		if path, ok := held["path"].(string); ok && len(held) == 1 {
			return map[string]any{"$bind": path}
		}
		if node := cellNode(held); node != nil {
			return node
		}
		return map[string]any{"$expr": nil}
	case []any:
		return map[string]any{"$expr": nil}
	}
	return map[string]any{"literal": arg}
}

func unquoted(text string) (string, bool) {
	if len(text) < 2 || (text[0] != '\'' && text[0] != '"') || text[len(text)-1] != text[0] {
		return "", false
	}
	return text[1 : len(text)-1], true
}

func isText(value any) bool {
	_, ok := value.(string)
	return ok
}

// evaluate returns the value of a node. It reads the whole node, so whether this engine supports
// one does not depend on the record.
func (c cells) evaluate(node any) (any, error) {
	n, _ := node.(map[string]any)
	if value, ok := n["literal"]; ok {
		return value, nil
	}
	if path, ok := n["$bind"].(string); ok {
		return c.read(path)
	}
	op, ok := n["$expr"].(string)
	if !ok {
		return nil, errBeyondSubset
	}
	if !k1Functions[op] && !isK1Operator(op) && !c.engine.hasDecision(op) {
		return nil, errNotExpression
	}

	args, _ := n["args"].([]any)
	values := make([]any, len(args))
	var failure error
	for i, arg := range args {
		value, err := c.evaluate(arg)
		if failure == nil || err == errNotExpression {
			failure = err
		}
		values[i] = value
	}
	count, known := checkOperators[op]
	fits := known && len(values) >= count[0] && (count[1] == anyNumber || len(values) <= count[1])
	if failure == errNotExpression && (skipsArguments[op] || (known && !fits)) {
		// The reference may not evaluate the argument at all, and then has a value.
		return nil, errBeyondSubset
	}
	if failure != nil {
		return nil, failure
	}

	switch {
	case op == "now" && len(values) == 0:
		return c.now.Format(time.RFC3339), nil
	case op == "today" && len(values) == 0:
		day, known := c.engine.today(c.now)
		if !known {
			return nil, errBeyondSubset
		}
		return day, nil
	case (op == "-" || op == "neg") && len(values) == 1:
		if values[0] == nil {
			return nil, nil
		}
		number, ok := toRat(values[0])
		if !ok {
			return nil, errWrongValue
		}
		return fromRat(new(big.Rat).Neg(number)), nil
	case arithmetic[op] && len(values) == 2 && slices.Contains(values, nil):
		// So `high-risk` and `N/A` are the words they look like.
		return nil, nil
	}
	if !fits {
		return nil, errBeyondSubset
	}
	literals := make([]any, len(values))
	for i, value := range values {
		literals[i] = map[string]any{"literal": value}
	}
	outcome := evalCall(op, literals, nil, nil)
	if !outcome.Supported {
		return nil, errWrongValue
	}
	return outcome.Value, nil
}

func isK1Operator(op string) bool {
	return op == "!" || slices.ContainsFunc(k1Operators, func(level []string) bool { return slices.Contains(level, op) })
}

func (e *ReferenceEngine) hasDecision(name string) bool {
	_, ok := e.doc.Decisions[name]
	return ok
}

// read is what a path names: the record, unless it begins with a name of the scope.
func (c cells) read(path string) (any, error) {
	root, rest, _ := strings.Cut(path, ".")
	switch root {
	case "now":
		if rest != "" {
			return nil, nil
		}
		return c.now.Format(time.RFC3339), nil
	case "actor", "input":
		if !c.isEvent {
			return nil, errBeyondSubset
		}
	case "record", "data":
		if rest == "" {
			if !c.isEvent {
				return nil, errBeyondSubset
			}
			for name := range c.entity.Fields {
				if c.leftEmpty(name) {
					return nil, errBeyondSubset // The record would arrive without that field.
				}
			}
			return c.record, nil
		}
		path = rest
		root, _, _ = strings.Cut(path, ".")
	}
	if strings.Contains(path, "[") {
		return nil, errBeyondSubset
	}
	if _, assigned := c.pending[root]; assigned && root != c.own {
		return nil, errBeyondSubset
	}
	if c.leftEmpty(root) {
		return nil, errBeyondSubset
	}
	value := resolveBind(path, c.record)
	if path == root {
		value = plainValue(c.engine.typeOf(c.entity.Fields[root]), value)
	}
	return value, nil
}

// leftEmpty reports whether a field is a computed one that this engine has no value for.
func (c cells) leftEmpty(name string) bool {
	compute := computeOf(c.entity.Fields[name])
	return compute != nil && (c.record[name] == nil || !isCallForm(compute))
}

// statementsThisEngineLacks are the statements of the vocabulary that only the reference runs.
var statementsThisEngineLacks = []string{"if", "append", "remove", "create", "transition", "call", "fail", "timer", "after"}

// apply runs the statements of a transition on the record, in place, and returns the events they
// raise. A refusal has a code, and the record is then not to be used.
func (e *ReferenceEngine) apply(statements any, entity kir.Entity, record map[string]any, now time.Time) (events []map[string]any, code, message string) {
	if statements == nil {
		return nil, "", ""
	}
	list, ok := statements.([]any)
	if !ok {
		return nil, "STATEMENT_UNKNOWN", "has a 'then' that is not a list of statements"
	}
	for _, raw := range list {
		statement, _ := raw.(map[string]any)
		for _, name := range statementsThisEngineLacks {
			if _, declared := statement[name]; declared {
				return nil, "STATEMENT_UNSUPPORTED", fmt.Sprintf("has the statement '%s', which this engine cannot run yet; run it through the reference engine", name)
			}
		}
		set, sets := statement["set"].(map[string]any)
		event, emits := eventName(statement["emit"])
		if _, declared := statement["set"]; declared != sets {
			return nil, "STATEMENT_UNKNOWN", "has a 'set' that is not an object of fields"
		}
		if _, declared := statement["emit"]; declared != emits || (!sets && !emits) {
			return nil, "STATEMENT_UNKNOWN", fmt.Sprintf("has a statement that is not one of the vocabulary: %s", describe(raw))
		}

		scope := cells{engine: e, entity: entity, record: record, now: now, pending: set}
		assigned := make(map[string]any, len(set))
		for _, name := range sortedNames(set) {
			scope.own = name
			value, err := scope.resolve(set[name])
			if err != nil {
				return nil, "STATEMENT_UNSUPPORTED", unresolved("sets '"+name+"' to", set[name])
			}
			assigned[name] = value
		}
		for name, value := range assigned {
			record[name] = value
		}
		if emits {
			scope = cells{engine: e, entity: entity, record: record, now: now, isEvent: true}
			data, err := scope.resolve(statement["data"])
			if err != nil {
				return nil, "STATEMENT_UNSUPPORTED", unresolved("emits '"+event+"' with", statement["data"])
			}
			events = append(events, map[string]any{"name": event, "data": data})
		}
	}
	return events, "", ""
}

// emitted returns the events that a transition names in its `emit` list, by name or with data.
func (e *ReferenceEngine) emitted(declared any, entity kir.Entity, record map[string]any, now time.Time) (events []map[string]any, code, message string) {
	if declared == nil {
		return nil, "", ""
	}
	list, ok := declared.([]any)
	if !ok {
		return nil, "STATEMENT_UNKNOWN", "has an 'emit' that is not a list of events"
	}
	scope := cells{engine: e, entity: entity, record: record, now: now, isEvent: true}
	for _, raw := range list {
		var data any = map[string]any{}
		event, named := eventName(raw)
		if entry, ok := raw.(map[string]any); ok {
			if !named {
				event, named = eventName(entry["name"])
			}
			data = entry["data"]
		}
		if !named {
			return nil, "STATEMENT_UNKNOWN", fmt.Sprintf("has an event without a name in its 'emit': %s", describe(raw))
		}
		value, err := scope.resolve(data)
		if err != nil {
			return nil, "STATEMENT_UNSUPPORTED", unresolved("emits '"+event+"' with", data)
		}
		events = append(events, map[string]any{"name": event, "data": value})
	}
	return events, "", ""
}

func unresolved(does string, cell any) string {
	return fmt.Sprintf("%s %s, which this engine cannot evaluate yet; run it through the reference engine, or put a text in quotes", does, describe(cell))
}

// eventName is the event of an `emit`, which is its name or an object that holds it under `event`.
func eventName(emit any) (string, bool) {
	if declared, ok := emit.(map[string]any); ok {
		emit = declared["event"]
	}
	name, _ := emit.(string)
	return name, name != ""
}

// describe is a part of the model as JSON, for a message.
func describe(part any) string {
	text, err := json.Marshal(part)
	if err != nil {
		return fmt.Sprint(part)
	}
	return string(text)
}

func sortedNames(entries map[string]any) []string {
	names := make([]string, 0, len(entries))
	for name := range entries {
		names = append(names, name)
	}
	slices.Sort(names)
	return names
}

// defaultOf is the value that a field takes from the default its model gives it. It reports false
// for an expression that this engine cannot evaluate, whose text is not a value of the field.
func (e *ReferenceEngine) defaultOf(def map[string]any, now time.Time) (any, bool) {
	text, ok := def["default"].(string)
	if !ok {
		return def["default"], true
	}
	node, err := parseK1(text)
	if err != nil {
		return text, true
	}
	if path, ok := node["$bind"].(string); ok {
		// A word is a value. Only a path that begins with a name of the scope is a reference.
		root, _, isPath := strings.Cut(path, ".")
		return text, !isPath || !slices.Contains([]string{"event", "eventMetadata", "record", "state", "data", "user", "actor", "input"}, root)
	}
	op, _ := node["$expr"].(string)
	args, _ := node["args"].([]any)
	switch {
	case op == "" || isK1Operator(op) || (!k1Functions[op] && !e.hasDecision(op)):
		return text, true
	case op == "now" && len(args) == 0:
		return now.UTC().Format(time.RFC3339), true
	case op == "today" && len(args) == 0:
		if day, known := e.today(now); known {
			return day, true
		}
	}
	return nil, false
}

// today is the day of a moment in the time zone of the application, its `meta.timezone`, which is
// UTC for one that names none. It reports false for a zone that this program has no data of.
func (e *ReferenceEngine) today(now time.Time) (string, bool) {
	name, _ := e.doc.Meta["timezone"].(string)
	zone, err := time.LoadLocation(name)
	if err != nil {
		return "", false
	}
	return now.In(zone).Format(time.DateOnly), true
}

// hasKnownDefault reports whether this engine can evaluate the default of a field, or has none to
// evaluate. KeepSystemFields reads the actor for a system field.
func (e *ReferenceEngine) hasKnownDefault(def map[string]any) bool {
	if text, _ := def["default"].(string); isSystemField(def) && strings.HasPrefix(text, "actor.") {
		return true
	}
	_, known := e.defaultOf(def, time.Time{})
	return known
}
