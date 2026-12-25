// Package engine defines the reference pure execution engine in Go.
package engine

import (
	"encoding"
	"errors"
	"fmt"
	"math"
	"math/big"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/hi-donwi/kerangka/sdk/go/pkg/kir"
)

// ValidationResult represents rule and invariant validation outcomes.
type ValidationResult struct {
	Valid  bool
	Errors []ValidationError
}

// ValidationError holds constraint failure details.
type ValidationError struct {
	Field   string
	Message string
	Code    string
	// ID is the rule or the invariant that the record does not hold to, and empty for a field.
	ID string
}

// ExecutionResult holds state transition output.
type ExecutionResult struct {
	OK      bool
	Record  map[string]any
	Error   string
	Message string
	Events  []map[string]any
}

// Decision is the outcome of an authorization check.
type Decision struct {
	Allowed bool
	// Code is PERMISSION_DENIED, or UNSUPPORTED when deciding needs something this engine
	// cannot do yet (evaluating a condition); the caller must refuse either way.
	Code   string
	Reason string
}

// ReferenceEngine is the Go implementation of the pure engine.
type ReferenceEngine struct {
	doc *kir.Document
}

// New creates a new ReferenceEngine loaded with a KIR Document.
func New(doc *kir.Document) *ReferenceEngine {
	return &ReferenceEngine{doc: doc}
}

// DecodeRecord decodes decimal wire strings recursively by declared field types: to a float64 where
// that holds the value exactly, and to a Decimal, which marshals as its wire string, where it does not.
func (e *ReferenceEngine) DecodeRecord(entityName string, record map[string]any) map[string]any {
	if record == nil {
		return nil
	}
	entity, ok := e.doc.Entities[entityName]
	if !ok {
		return record
	}
	return e.decodeFields(entity.Fields, record, 0)
}

func (e *ReferenceEngine) decodeFields(defs map[string]any, record map[string]any, depth int) map[string]any {
	if depth > 16 || record == nil {
		return record
	}
	out := make(map[string]any, len(record))
	for k, v := range record {
		out[k] = v
	}

	for name, rawDef := range defs {
		val, exists := out[name]
		if !exists || val == nil {
			continue
		}
		out[name] = e.decodeValue(rawDef, val, depth+1)
	}
	return out
}

func fieldTypeName(def any) string {
	switch d := def.(type) {
	case string:
		fields := strings.Fields(d)
		if len(fields) > 0 {
			clean := strings.TrimRight(fields[0], "!")
			if idx := strings.Index(clean, "("); idx != -1 {
				clean = clean[:idx]
			}
			return clean
		}
	case map[string]any:
		if t, ok := d["type"].(string); ok {
			return t
		}
	}
	return ""
}

func (e *ReferenceEngine) decodeValue(def any, val any, depth int) any {
	typeName := e.typeOf(def)
	if _, typed := e.valueType(targetName(def)); val == "" && (typed || isBlankAbsent(typeName)) {
		return nil
	}
	if typeName == "decimal" || isWhole(typeName) || isFloat(typeName) {
		return numberOf(typeName, val)
	}
	if typeName == "list" {
		if list, ok := val.([]any); ok {
			if elemDef := elementOf(def); elemDef != nil {
				decodedList := make([]any, 0, len(list))
				for _, item := range list {
					decodedList = append(decodedList, e.decodeValue(elemDef, item, depth+1))
				}
				return decodedList
			}
		}
		return val
	}

	target := typeName
	if m, ok := def.(map[string]any); ok {
		if targetStr, ok := m["target"].(string); ok && targetStr != "" {
			target = targetStr
		}
	}

	if target != "" {
		if valMap, ok := val.(map[string]any); ok {
			if targetEntity, exists := e.doc.Entities[target]; exists {
				if targetEntity.Embedded {
					return e.decodeFields(targetEntity.Fields, valMap, depth)
				}
			}
			if of, typed := e.valueType(target); typed {
				return e.decodeTyped(of, valMap, depth)
			}
		}
	}

	return val
}

// numberOf is the number that a text names, in the form its field holds. A text that names none, or
// one that the type cannot hold, is left as it is, for Validate to refuse.
func numberOf(typeName string, val any) any {
	text, ok := val.(string)
	if held, isDecimal := val.(Decimal); isDecimal && isFloat(typeName) {
		text, ok = string(held), true
	}
	if text = strings.TrimSpace(text); !ok || !decimalWireRegex.MatchString(text) {
		return val
	}
	if typeName == "decimal" {
		if number, ok := exactDecimal(text); ok {
			return number
		}
		return val
	}
	number, err := strconv.ParseFloat(text, 64)
	if err != nil || (isWhole(typeName) && (strings.Contains(text, ".") || math.Abs(number) > maxSafeInteger)) {
		return val
	}
	return number
}

// EncodeRecord is the inverse of DecodeRecord: a decimal field becomes its wire string at the
// declared scale (spec/semantics/numbers.md §2.1), so a value never leaves the engine as a binary
// float. It belongs at the output boundary, not inside Compute, which guards still read as numbers.
func (e *ReferenceEngine) EncodeRecord(entityName string, record map[string]any) map[string]any {
	if record == nil {
		return nil
	}
	entity, ok := e.doc.Entities[entityName]
	if !ok {
		return record
	}
	return e.encodeFields(entity.Fields, record, 0)
}

func (e *ReferenceEngine) encodeFields(defs map[string]any, record map[string]any, depth int) map[string]any {
	if depth > 16 || record == nil {
		return record
	}
	out := make(map[string]any, len(record))
	for k, v := range record {
		out[k] = v
	}
	for name, rawDef := range defs {
		val, exists := out[name]
		if !exists || val == nil {
			continue
		}
		out[name] = e.encodeValue(rawDef, val, depth+1)
	}
	return out
}

func (e *ReferenceEngine) encodeValue(def any, val any, depth int) any {
	typeName := e.typeOf(def)
	if typeName == "decimal" {
		// A number becomes its wire string at the declared scale; a value that is already a
		// wire string (or anything Validate would refuse) is left exactly as it is.
		if num, ok := toRat(val); ok {
			return formatDecimal(num, decimalScale(def))
		}
		return val
	}
	if typeName == "list" {
		if list, ok := val.([]any); ok {
			if elemDef := elementOf(def); elemDef != nil {
				encoded := make([]any, 0, len(list))
				for _, item := range list {
					encoded = append(encoded, e.encodeValue(elemDef, item, depth+1))
				}
				return encoded
			}
		}
		return val
	}

	target := typeName
	if m, ok := def.(map[string]any); ok {
		if targetStr, ok := m["target"].(string); ok && targetStr != "" {
			target = targetStr
		}
	}
	if target != "" {
		if valMap, ok := val.(map[string]any); ok {
			if targetEntity, exists := e.doc.Entities[target]; exists && targetEntity.Embedded {
				return e.encodeFields(targetEntity.Fields, valMap, depth)
			}
			if of, typed := e.valueType(target); typed {
				return e.encodeFields(of.Fields, valMap, depth)
			}
		}
	}

	return val
}

// decimalScale reads the scale of a decimal field from a compiled field or a shorthand string.
func decimalScale(def any) int {
	scale := -1
	switch d := def.(type) {
	case map[string]any:
		switch s := d["scale"].(type) {
		case float64:
			scale = int(s)
		case int:
			scale = s
		}
	case string:
		if open := strings.Index(d, "("); open != -1 {
			if close := strings.Index(d, ")"); close > open {
				parts := strings.Split(d[open+1:close], ",")
				if len(parts) == 2 {
					if s, err := strconv.Atoi(strings.TrimSpace(parts[1])); err == nil {
						scale = s
					}
				}
			}
		}
	}
	return scale
}

// decided is what a decision gives a field: the value itself when the table has one output.
func decided(outputs any) any {
	if named, ok := outputs.(map[string]any); ok && len(named) == 1 {
		for _, value := range named {
			return value
		}
	}
	return outputs
}

// Compute fills in the defaults and the computed fields of a record. A default that this engine
// cannot evaluate leaves the field absent, for Validate to refuse.
func (e *ReferenceEngine) Compute(entityName string, record map[string]any) map[string]any {
	now := time.Now().UTC()
	record = e.DecodeRecord(entityName, record)
	result := make(map[string]any, len(record))
	for k, v := range record {
		result[k] = v
	}

	entity, ok := e.doc.Entities[entityName]
	if !ok {
		return result
	}

	for fieldName, value := range result {
		result[fieldName] = e.computeRows(entity.Fields[fieldName], value, 0)
	}

	for fieldName, rawDef := range entity.Fields {
		var fieldDef map[string]any
		switch d := rawDef.(type) {
		case map[string]any:
			fieldDef = d
		}

		if fieldDef == nil {
			continue
		}

		// Apply default value if missing. A system field has its own from KeepSystemFields.
		if _, exists := result[fieldName]; !exists && !isSystemField(fieldDef) {
			if defVal, ok := e.defaultOf(fieldDef, now); ok && defVal != nil {
				result[fieldName] = defVal
			}
		}

		e.computeField(fieldName, fieldDef, result)
	}

	return result
}

// computeRows computes the rows of embedded entities that a value holds, at every depth, before the
// record that holds them reads them. The value it was given is left as it is.
func (e *ReferenceEngine) computeRows(def, value any, depth int) any {
	if depth > maxDepth {
		return value
	}
	switch held := value.(type) {
	case []any:
		element := elementOf(def)
		if e.typeOf(def) != "list" || element == nil {
			return value
		}
		items := make([]any, len(held))
		for i, item := range held {
			items[i] = e.computeRows(element, item, depth+1)
		}
		return items
	case map[string]any:
		target := e.embeddedIn(def)
		fields := e.doc.Entities[target].Fields
		if of, typed := e.valueType(target); typed {
			fields = of.Fields
		}
		if fields == nil {
			return value
		}
		row := make(map[string]any, len(held))
		for name, inner := range held {
			row[name] = e.computeRows(fields[name], inner, depth+1)
		}
		for name, raw := range fields {
			fieldDef, _ := raw.(map[string]any)
			e.computeField(name, fieldDef, row)
		}
		return row
	}
	return value
}

// computeField gives a computed field its value, where this engine can evaluate its compute.
func (e *ReferenceEngine) computeField(fieldName string, fieldDef, result map[string]any) {
	if computeVal, hasCompute := fieldDef["compute"]; hasCompute && computeVal != nil {
		switch c := computeVal.(type) {
		case string:
			// E.g. "approverRouting(days)" or "grade(score)"
			if openIdx := strings.Index(c, "("); openIdx != -1 && strings.HasSuffix(c, ")") {
				funcName := strings.TrimSpace(c[:openIdx])
				argsStr := c[openIdx+1 : len(c)-1]
				var argNames []string
				if strings.TrimSpace(argsStr) != "" {
					for _, p := range strings.Split(argsStr, ",") {
						argNames = append(argNames, strings.TrimSpace(p))
					}
				}
				inputMap := make(map[string]any)
				for _, argName := range argNames {
					inputMap[argName] = result[argName]
				}
				res := e.Decide(funcName, inputMap)
				if res.Matched {
					result[fieldName] = decided(res.Outputs)
				}
			}
		case map[string]any:
			if c["type"] == "call" && c["func"] == "sum" {
				if args, ok := c["args"].([]any); ok && len(args) >= 1 {
					if refArg, ok := args[0].(map[string]any); ok && refArg["type"] == "ref" {
						collectionKey, _ := refArg["name"].(string)
						if lines, ok := result[collectionKey].([]any); ok {
							total := new(big.Rat)
							for _, line := range lines {
								if lineMap, ok := line.(map[string]any); ok {
									qty, okQty := toRat(lineMap["qty"])
									price, okPrice := toRat(lineMap["unitPrice"])
									if okQty && okPrice {
										total.Add(total, new(big.Rat).Mul(qty, price))
									}
								}
							}
							result[fieldName] = fromRat(total)
						}
					}
				}
			} else if c["type"] == "call" {
				if funcName, ok := c["func"].(string); ok {
					inputMap := make(map[string]any)
					if args, ok := c["args"].([]any); ok {
						for i, arg := range args {
							if ref, ok := arg.(map[string]any); ok && ref["type"] == "ref" {
								refName, _ := ref["name"].(string)
								inputMap[refName] = result[refName]
							} else {
								inputMap[fmt.Sprintf("arg%d", i)] = arg
							}
						}
					}
					res := e.Decide(funcName, inputMap)
					if res.Matched {
						result[fieldName] = decided(res.Outputs)
					}
				}
			}
		}
	}
}

// Validate validates fields, rules, and invariants, and reports every one that fails: a field against
// its declared type, bounds and format (ADR-0054). A rule, an invariant or a default that this
// engine cannot evaluate is an error too, with the code RULE_UNSUPPORTED, INVARIANT_UNSUPPORTED or
// DEFAULT_UNSUPPORTED (see ValidationResult.Unsupported).
func (e *ReferenceEngine) Validate(entityName string, record map[string]any) ValidationResult {
	entity, ok := e.doc.Entities[entityName]
	if !ok {
		return ValidationResult{
			Valid: false,
			Errors: []ValidationError{
				{Message: fmt.Sprintf("unknown entity '%s'", entityName), Code: "UNKNOWN_ENTITY"},
			},
		}
	}

	record = e.DecodeRecord(entityName, record)
	errs := e.validateFields(entity.Fields, record, "", 0)

	key := keyOf(entity)
	switch plainValue("", record[key]).(type) {
	case bool, []any, map[string]any:
		if !slices.ContainsFunc(errs, func(err ValidationError) bool { return err.Field == key }) {
			errs = append(errs, ValidationError{
				Field:   key,
				Message: fmt.Sprintf("Field '%s' is the key of the record and must be text or a number", key),
				Code:    "TYPE_MISMATCH",
			})
		}
	}

	check := checker{engine: e, entityName: entityName, entity: entity, record: record}
	errs = append(errs, check.rules(time.Now())...)
	errs = append(errs, check.invariants()...)

	return ValidationResult{Valid: len(errs) == 0, Errors: errs}
}

// ActorContext holds identity and tenant context for authorization decisions.
type ActorContext struct {
	ID       string         `json:"id,omitempty"`
	TenantID string         `json:"tenantId,omitempty"`
	Roles    []string       `json:"roles,omitempty"`
	Extra    map[string]any `json:"extra,omitempty"`

	// rolesOnly is a caller that gave the roles of an actor and nothing else about them.
	rolesOnly bool
}

// Resolve resolves an actor attribute such as id, tenantId, roles, or a dotted extra field.
func (a *ActorContext) Resolve(path string) any {
	if a == nil {
		return nil
	}
	switch path {
	case "id":
		return a.ID
	case "tenantId":
		return a.TenantID
	case "roles":
		return listed(a.Roles)
	}
	if a.Extra != nil {
		return listed(resolveBind(path, a.Extra))
	}
	return nil
}

// ReadScope is the outcome of a read authorization check (ADR-0040).
type ReadScope struct {
	Allowed bool   `json:"allowed"`
	Code    string `json:"code,omitempty"`
	Reason  string `json:"reason,omitempty"`
	Where   any    `json:"where,omitempty"`
}

// CanOperate decides whether an actor may perform a CRUD operation on an entity (ADR-0044).
// An operation the model does not mention is open. A role list grants the roles it names,
// and an empty list grants no one. A role map grants roles mapped to true; a role mapped to
// a condition is evaluated against record and actor. If deciding requires a record and record
// is nil, PERMISSION_NEEDS_RECORD is returned.
//
// The roles of an action that the model declares as "create", "update" or "delete" are required as
// well (ADR-0064). What else such an action says, this engine does not run: see UnsupportedAction.
func (e *ReferenceEngine) CanOperate(
	entityName, operation string,
	actor *ActorContext,
	record map[string]any,
) Decision {
	entity, ok := e.doc.Entities[entityName]
	if !ok {
		return Decision{Code: "UNKNOWN_ENTITY", Reason: fmt.Sprintf("unknown entity '%s'", entityName)}
	}
	var roles []string
	if actor != nil {
		roles = actor.Roles
	}

	if required := builtInAction(entity, operation)["roles"]; !holdsRole(required, roles) {
		return Decision{Code: "PERMISSION_DENIED", Reason: fmt.Sprintf("the action '%s' of '%s' requires one of %v", operation, entityName, required)}
	}

	declared, mentioned := entity.Permissions[operation]
	if !mentioned {
		return Decision{Allowed: true}
	}
	return e.decideGrant(entityName, declared, fmt.Sprintf("'%s' on '%s'", operation, entityName), actor, record)
}

// CanUseField decides whether an actor may "read" a field, or set it in a "create" or an "update"
// (ADR-0076). It narrows what CanOperate answers for the record, so ask that first. A field that
// says nothing is up to the entity. A condition is about the record, as it is for the entity, and
// without a record the answer is PERMISSION_NEEDS_RECORD.
func (e *ReferenceEngine) CanUseField(
	entityName, field, operation string,
	actor *ActorContext,
	record map[string]any,
) Decision {
	definition, _ := e.doc.Entities[entityName].Fields[field].(map[string]any)
	permissions, _ := definition["permissions"].(map[string]any)
	declared, mentioned := permissions[operation]
	if !mentioned {
		return Decision{Allowed: true}
	}
	return e.decideGrant(entityName, declared, fmt.Sprintf("'%s' of '%s.%s'", operation, entityName, field), actor, record)
}

// HiddenFields are the fields that the actor may not read of a record, of those it may read. With a
// nil record they are the ones that it may not read of every record.
func (e *ReferenceEngine) HiddenFields(entityName string, actor *ActorContext, record map[string]any) []string {
	var hidden []string
	for field := range e.doc.Entities[entityName].Fields {
		if !e.CanUseField(entityName, field, "read", actor, record).Allowed {
			hidden = append(hidden, field)
		}
	}
	slices.Sort(hidden)
	return hidden
}

// VisibleRecord is the record as the actor may read it: without the fields that HiddenFields names.
func (e *ReferenceEngine) VisibleRecord(entityName string, record map[string]any, actor *ActorContext) map[string]any {
	hidden := e.HiddenFields(entityName, actor, record)
	if len(hidden) == 0 {
		return record
	}
	visible := make(map[string]any, len(record))
	for name, value := range record {
		if !slices.Contains(hidden, name) {
			visible[name] = value
		}
	}
	return visible
}

// decideGrant is what a grant of permissions answers the actor. The text what names what is asked for.
func (e *ReferenceEngine) decideGrant(entityName string, declared any, what string, actor *ActorContext, record map[string]any) Decision {
	var roles []string
	if actor != nil {
		roles = actor.Roles
	}
	switch grant := declared.(type) {
	case []any:
		for _, r := range grant {
			if role, ok := r.(string); ok && slices.Contains(roles, role) {
				return Decision{Allowed: true}
			}
		}
		if len(grant) == 0 {
			return Decision{Code: "PERMISSION_DENIED", Reason: fmt.Sprintf("%s is granted to no role", what)}
		}
		return Decision{Code: "PERMISSION_DENIED", Reason: fmt.Sprintf("%s requires one of %v", what, grant)}

	case map[string]any:
		var conditions []any
		for role, value := range grant {
			if !slices.Contains(roles, role) {
				continue
			}
			if value == true {
				return Decision{Allowed: true}
			}
			if value == false {
				continue
			}
			conditions = append(conditions, value)
		}

		if len(conditions) > 0 {
			if record == nil {
				return Decision{
					Code:   "PERMISSION_NEEDS_RECORD",
					Reason: fmt.Sprintf("%s is granted to this actor only under a condition on the record", what),
				}
			}
			record = e.DecodeRecord(entityName, record)
			for _, cond := range conditions {
				node, err := conditionNode(cond)
				if err != nil {
					continue
				}
				outcome := evalNode(e.known(node, entityName, record, actor), record, actor)
				if outcome.Supported && truthy(outcome.Value) {
					return Decision{Allowed: true}
				}
			}
			return Decision{
				Code:   "PERMISSION_DENIED",
				Reason: fmt.Sprintf("%s condition evaluated to false or unsupported", what),
			}
		}

		return Decision{Code: "PERMISSION_DENIED", Reason: fmt.Sprintf("%s is not granted to this actor", what)}

	default:
		return Decision{Code: "PERMISSION_DENIED", Reason: fmt.Sprintf("%s has a permission this engine cannot read", what)}
	}
}

// holdsRole tells whether an actor with these roles may run what names the required ones. Where the
// model names none everyone may; an empty list lets nobody, as it does in permissions (ADR-0044).
func holdsRole(required any, held []string) bool {
	if required == nil {
		return true
	}
	names, _ := required.([]any)
	return slices.ContainsFunc(names, func(name any) bool {
		role, ok := name.(string)
		return ok && slices.Contains(held, role)
	})
}

// builtInAction is what the model declares about an operation every entity has, as an action of its name.
func builtInAction(entity kir.Entity, operation string) map[string]any {
	switch operation {
	case "create", "update", "delete":
		action, _ := entity.Actions[operation].(map[string]any)
		return action
	}
	return nil
}

// UnsupportedAction names what a model says about "create", "update" or "delete", as an action of
// that name, that this engine cannot do: a guard, and for a create what the action does and emits.
// A host refuses the operation then, because skipping it would allow what the model forbids. It is
// empty where there is nothing of the kind.
func (e *ReferenceEngine) UnsupportedAction(entityName, operation string) string {
	action := builtInAction(e.doc.Entities[entityName], operation)
	keys := []string{"when"}
	if operation == "create" {
		keys = append(keys, "run", "do", "then", "emit")
	}
	for _, key := range keys {
		if action[key] != nil {
			return fmt.Sprintf("the action '%s' of '%s' has a '%s', which this engine does not run", operation, entityName, key)
		}
	}
	return ""
}

// Authorize decides whether actor roles may perform a CRUD operation on an entity (ADR-0044).
// Retained for backward compatibility. If a condition requires a record, it returns UNSUPPORTED.
func (e *ReferenceEngine) Authorize(entityName, operation string, roles []string) Decision {
	dec := e.CanOperate(entityName, operation, &ActorContext{Roles: roles}, nil)
	if dec.Code == "PERMISSION_NEEDS_RECORD" {
		return Decision{
			Allowed: false,
			Code:    "UNSUPPORTED",
			Reason:  dec.Reason,
		}
	}
	return dec
}

// AuthorizeRead determines the read predicate for an entity or refuses if unauthorized (ADR-0040).
func (e *ReferenceEngine) AuthorizeRead(entityName string, actor *ActorContext) ReadScope {
	entity, ok := e.doc.Entities[entityName]
	if !ok {
		return ReadScope{
			Allowed: false,
			Code:    "UNKNOWN_ENTITY",
			Reason:  fmt.Sprintf("Entity '%s' is not in the model, so nothing is known about who may read it", entityName),
		}
	}

	var conditions []any

	// 1. Tenant scope
	if e.IsTenantScoped(entityName) {
		if actor == nil || actor.TenantID == "" {
			return ReadScope{
				Allowed: false,
				Code:    "PERMISSION_DENIED",
				Reason:  fmt.Sprintf("'%s' is tenant-scoped and the request established no tenant. A tenant-scoped read with no caller is refused, not answered with every tenant's rows.", entityName),
			}
		}
		conditions = append(conditions, []any{"==", []any{"get", e.TenantField(entityName)}, actor.TenantID})
	}

	// 2. Soft delete
	isSoftDelete := false
	for _, tr := range entity.Traits {
		if tr == "std:softDelete" {
			isSoftDelete = true
			break
		}
	}
	if entity.Fields != nil {
		if _, hasDel := entity.Fields["deleted"]; hasDel {
			isSoftDelete = true
		} else if _, hasDelAt := entity.Fields["deletedAt"]; hasDelAt {
			isSoftDelete = true
		}
	}

	if isSoftDelete && entity.Fields != nil {
		if _, hasDel := entity.Fields["deleted"]; hasDel {
			conditions = append(conditions, []any{"==", []any{"get", "deleted"}, false})
		} else if _, hasDelAt := entity.Fields["deletedAt"]; hasDelAt {
			conditions = append(conditions, []any{"is_null", []any{"get", "deletedAt"}})
		}
	}

	// 3. The entity's declared readFilter
	if declared, ok := entity.ReadFilter.([]any); ok {
		conditions = append(conditions, declared)
	} else if entity.ReadFilter != nil {
		return ReadScope{
			Allowed: false,
			Code:    "READ_FILTER_NOT_COMPILED",
			Reason:  fmt.Sprintf("The readFilter on '%s' is not a compiled condition, so it would be ignored. This is a compiler bypass, not a model error.", entityName),
		}
	}

	if len(conditions) == 0 {
		return ReadScope{Allowed: true, Where: nil}
	}
	if len(conditions) == 1 {
		return ReadScope{Allowed: true, Where: conditions[0]}
	}
	res := make([]any, 0, len(conditions)+1)
	res = append(res, "and")
	res = append(res, conditions...)
	return ReadScope{Allowed: true, Where: res}
}

// ReadFilter returns the read predicate for an entity, or nil when unrestricted or denied.
func (e *ReferenceEngine) ReadFilter(entityName string, actor *ActorContext) any {
	scope := e.AuthorizeRead(entityName, actor)
	if !scope.Allowed {
		return nil
	}
	return scope.Where
}

// EvalFilter reports whether a list keeps a record: the condition holds as conditions on a list do
// (spec/semantics/expressions.md, section 4). A condition this engine cannot evaluate keeps none.
// Give it the record as DecodeRecord reads it, since a decimal on the wire is a text.
func (e *ReferenceEngine) EvalFilter(predicate any, record map[string]any, actor *ActorContext) bool {
	if predicate == nil {
		return true
	}
	outcome := evalListCondition(predicate, record, actor)
	return outcome.Supported && truthy(outcome.Value)
}

// HasReadFilter reports whether reads of the entity are filtered per record (ADR-0040): a server
// must hold every record it answers with to EvalFilter, or refuse the read.
func (e *ReferenceEngine) HasReadFilter(entityName string) bool {
	entity, ok := e.doc.Entities[entityName]
	return ok && entity.ReadFilter != nil
}

// Transition executes a state transition deterministically, for an actor of whom only the roles are
// known. A guard that reads anything else about the actor is GUARD_UNSUPPORTED: TransitionAs takes
// the whole actor.
func (e *ReferenceEngine) Transition(
	entityName string,
	record map[string]any,
	transitionName string,
	actorRoles []string,
) (ExecutionResult, error) {
	return e.TransitionAs(entityName, record, transitionName, &ActorContext{Roles: actorRoles, rolesOnly: true})
}

// TransitionAs executes a state transition deterministically for an actor. No actor is an anonymous
// one, which has no roles and no id.
func (e *ReferenceEngine) TransitionAs(
	entityName string,
	record map[string]any,
	transitionName string,
	actor *ActorContext,
) (ExecutionResult, error) {
	if actor == nil {
		actor = &ActorContext{}
	}
	entity, ok := e.doc.Entities[entityName]
	if !ok {
		return ExecutionResult{OK: false, Error: "UNKNOWN_ENTITY"}, errors.New("unknown entity")
	}

	record = e.DecodeRecord(entityName, record)

	wf := entity.Workflow
	if wf == nil {

		return ExecutionResult{OK: false, Error: "NO_WORKFLOW"}, errors.New("no workflow defined")
	}

	transitions, _ := wf["transitions"].(map[string]any)
	rawTr, ok := transitions[transitionName]
	if !ok {
		return ExecutionResult{OK: false, Error: "UNKNOWN_TRANSITION"}, errors.New("unknown transition")
	}
	tr, _ := rawTr.(map[string]any)

	// Roles check
	if !holdsRole(tr["roles"], actor.Roles) {
		return ExecutionResult{
			OK:      false,
			Error:   "PERMISSION_DENIED",
			Message: "actor does not possess required role",
		}, nil
	}

	statusField, _ := wf["field"].(string)
	if statusField == "" {
		statusField = "status"
	}
	currentStatus, _ := record[statusField].(string)

	// State check
	allowedFrom := []string{}
	if fromStr, ok := tr["from"].(string); ok {
		allowedFrom = append(allowedFrom, fromStr)
	} else if fromArr, ok := tr["from"].([]any); ok {
		for _, f := range fromArr {
			if fStr, ok := f.(string); ok {
				allowedFrom = append(allowedFrom, fStr)
			}
		}
	}

	fromMatch := false
	for _, f := range allowedFrom {
		if f == currentStatus {
			fromMatch = true
			break
		}
	}
	if !fromMatch {
		return ExecutionResult{
			OK:      false,
			Error:   "INVALID_STATE_TRANSITION",
			Message: fmt.Sprintf("cannot transition '%s' from state '%s'", transitionName, currentStatus),
		}, nil
	}

	// A guard this subset cannot evaluate refuses the transition rather than skipping it.
	// A guard it can evaluate must be true; false is GUARD_FAILED, not a skipped check (ADR-0008).
	if when, ok := tr["when"]; ok && when != nil {
		allowed, code := e.guardAllows(when, entityName, e.Compute(entityName, record), actor)
		if !allowed {
			message := fmt.Sprintf("transition '%s' guard evaluated to false", transitionName)
			if code == "GUARD_UNSUPPORTED" {
				message = fmt.Sprintf("transition '%s' has a guard this engine cannot evaluate yet; run it through the reference engine", transitionName)
			}
			return ExecutionResult{OK: false, Error: code, Message: message}, nil
		}
	}

	nextRecord := e.Compute(entityName, record)
	toStatus, _ := tr["to"].(string)
	nextRecord[statusField] = toStatus

	now := time.Now().UTC()
	events, code, message := e.apply(tr["then"], entity, nextRecord, now)
	if code == "" {
		// The events that the transition names come after those of its statements.
		var named []map[string]any
		named, code, message = e.emitted(tr["emit"], entity, nextRecord, now)
		events = append(events, named...)
	}
	if code != "" {
		return ExecutionResult{OK: false, Error: code, Message: fmt.Sprintf("transition '%s' %s", transitionName, message)}, nil
	}

	finalRecord := e.Compute(entityName, nextRecord)

	// The state a transition leads to holds to the invariants, or the record stays where it is.
	broken := ValidationResult{Errors: append(e.rowInvariants(entity, finalRecord),
		checker{engine: e, entityName: entityName, entity: entity, record: finalRecord}.invariants()...)}
	if len(broken.Errors) > 0 {
		refusal := broken.Errors[0]
		for _, err := range broken.Errors {
			if err.Code == "INVARIANT_UNSUPPORTED" {
				refusal = err
				break
			}
		}
		return ExecutionResult{OK: false, Error: refusal.Code, Message: refusal.Message}, nil
	}

	return ExecutionResult{
		OK:     true,
		Record: finalRecord,
		Events: events,
	}, nil
}

// keyOf is the property that holds the key of an entity's records.
func keyOf(entity kir.Entity) string {
	if entity.Key == "" {
		return "id"
	}
	return entity.Key
}

// KeyText is the text a record is addressed by, given the value of its key: a string as it is, a
// number in full, and what a driver has a type of its own for, such as a UUID, as it marshals. It
// reports false for a value that cannot be a key.
func KeyText(value any) (string, bool) {
	switch v := value.(type) {
	case string:
		return v, true
	case encoding.TextMarshaler:
		text, err := v.MarshalText()
		return string(text), err == nil
	}
	number, ok := toRat(value)
	if !ok {
		return "", false
	}
	return formatDecimal(number, -1), true
}

func toFloat(v any) (float64, bool) {
	switch n := v.(type) {
	case float64:
		return n, true
	case int:
		return float64(n), true
	case int64:
		return float64(n), true
	default:
		return 0, false
	}
}
