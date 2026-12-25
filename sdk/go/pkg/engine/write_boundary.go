package engine

import (
	"fmt"
	"reflect"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"
)

// Which properties of a record a caller may set (ADR-0056). A create or an update carries a JSON
// object from outside, and a property name is input as much as its value is. This follows
// packages/engine-ts/src/write-boundary.ts, which is the reference.

// storeOwned are the properties a store may keep for a record on its own account, whatever the
// model declares, under either spelling.
var storeOwned = func() map[string]bool {
	owned := map[string]bool{}
	for _, name := range []string{"version", "deleted", "deletedAt", "createdAt", "updatedAt", "createdBy", "updatedBy"} {
		owned[name] = true
		owned[snakeCase(name)] = true
	}
	return owned
}()

var wordBoundary = regexp.MustCompile(`([a-z0-9])([A-Z])`)

func snakeCase(name string) string {
	return strings.ToLower(wordBoundary.ReplaceAllString(name, "${1}_${2}"))
}

// WriteContext is what a write is decided against.
type WriteContext struct {
	// Existing is the stored record an update changes, and nil on a create.
	Existing map[string]any
	// TenantID is the tenant the request acts in, which is the tenant of what it writes.
	TenantID string
	// Actor is who writes, which the permissions of a field ask for (ADR-0076). Nobody, where it is nil.
	Actor *ActorContext
}

// WriteDecision is what of a record its caller may write, or why it may not.
type WriteDecision struct {
	OK bool
	// Values are the properties the caller may set, less those that change nothing.
	Values map[string]any
	// Code is PERMISSION_DENIED for a record outside the caller's tenant and for a field that is not
	// the caller's to set, else INPUT_INVALID.
	Code   string
	Reason string
	Errors []ValidationError
}

// IsTenantScoped reports whether the records of an entity belong to a tenant (ADR-0031).
func (e *ReferenceEngine) IsTenantScoped(entityName string) bool {
	entity, ok := e.doc.Entities[entityName]
	if !ok {
		return false
	}
	_, declared := entity.Fields["tenantId"]
	return declared || e.doc.Multitenancy != nil || slices.Contains(entity.Traits, "std:tenantScoped")
}

// TenantField is the property that holds the tenant of an entity's records: a tenantId the entity
// declares, or else the one the model's multitenancy names.
func (e *ReferenceEngine) TenantField(entityName string) string {
	if _, declared := e.doc.Entities[entityName].Fields["tenantId"]; !declared {
		if field, _ := e.doc.Multitenancy["field"].(string); field != "" {
			return field
		}
	}
	return "tenantId"
}

// AcceptWrite decides, property by property, what of input a caller may write.
//
//   - A property that already has that value changes nothing, so it is dropped whatever it is: a
//     client may send back the whole record it read. One that the actor may not read it did not get,
//     and dropping it would tell a caller who guesses that the guess is right.
//   - The tenant is the request's. Another one is refused.
//   - The workflow's state starts in a starting state and moves by a transition. Any other value is
//     refused, not ignored: a caller that asked for an approval must not be told it succeeded.
//   - The key of a stored record is fixed.
//   - What the server keeps is ignored: a `system` field, a store's own property, a computed field.
//   - A property the entity does not have is refused, so a misspelt one is not lost in silence.
//   - A field with permissions is refused to an actor whom they do not name.
//
// Ask before Validate, which checks the values of the fields and not whose they are to set.
func (e *ReferenceEngine) AcceptWrite(entityName string, input map[string]any, ctx WriteContext) WriteDecision {
	entity, ok := e.doc.Entities[entityName]
	if !ok {
		reason := fmt.Sprintf("unknown entity '%s'", entityName)
		return WriteDecision{Code: "INPUT_INVALID", Reason: reason, Errors: []ValidationError{{Message: reason, Code: "UNKNOWN_ENTITY"}}}
	}
	input = e.DecodeRecord(entityName, input)
	existing := e.DecodeRecord(entityName, ctx.Existing)
	key := keyOf(entity)
	stateField := workflowField(entity.Workflow)
	var hidden []string
	if existing != nil {
		hidden = e.HiddenFields(entityName, ctx.Actor, existing)
	}

	values := make(map[string]any, len(input))
	var errs []ValidationError
	refuse := func(name, code, message string) {
		errs = append(errs, ValidationError{Field: name, Code: code, Message: message})
	}

	names := make([]string, 0, len(input))
	for name := range input {
		names = append(names, name)
	}
	sort.Strings(names)

	for _, name := range names {
		value := input[name]
		if stored, has := existing[name]; has && !slices.Contains(hidden, name) && sameJSON(stored, value) {
			continue
		}
		def, declared := entity.Fields[name]

		switch {
		case e.isTenantName(entityName, name):
			if isBlank(value) || (ctx.TenantID != "" && value == ctx.TenantID) {
				continue
			}
			reason := "A record belongs to the tenant of the request that creates it."
			if existing != nil {
				reason = "A record cannot change its tenant scope."
			}
			return WriteDecision{Code: "PERMISSION_DENIED", Reason: reason}

		case stateField != "" && name == stateField:
			starts := startingStates(entity.Workflow, def)
			unset := isBlank(existing[name])
			if unset && isBlank(value) {
				continue
			}
			state, _ := value.(string)
			if unset && (len(starts) == 0 || slices.Contains(starts, state)) {
				values[name] = value
				continue
			}
			message := fmt.Sprintf("Field '%s' is moved by the workflow: a new record starts at '%s'", name, strings.Join(starts, "' or '"))
			if existing != nil {
				message = fmt.Sprintf("Field '%s' is moved by the workflow: run a transition instead of writing it", name)
			}
			refuse(name, "READ_ONLY_FIELD", message)

		case name == key:
			if existing == nil {
				values[name] = value
			} else if stored := storedKey(existing, key); !isBlank(value) && !sameKey(value, stored) {
				refuse(name, "READ_ONLY_FIELD", fmt.Sprintf("Field '%s' is the key of the record and cannot change", name))
			}

		case declared:
			if !isServerKept(def) {
				values[name] = value
			}

		// A store answers a record under `id` too, whatever its key is called.
		case storeOwned[name] || name == "id":

		default:
			refuse(name, "UNKNOWN_FIELD", fmt.Sprintf("Field '%s' is not a field of this entity", name))
		}
	}

	if len(errs) > 0 {
		return WriteDecision{Code: "INPUT_INVALID", Reason: "The record sets fields a caller cannot set", Errors: errs}
	}
	if errs := e.notTheirs(entityName, values, existing, ctx); len(errs) > 0 {
		reasons := make([]string, len(errs))
		for i, err := range errs {
			reasons[i] = err.Message
		}
		return WriteDecision{Code: "PERMISSION_DENIED", Reason: strings.Join(reasons, "; "), Errors: errs}
	}
	return WriteDecision{OK: true, Values: values}
}

// notTheirs has an error for each value of a field that the actor may not set. The record that a
// condition asks is the one to be stored in a create, and the stored one in an update.
func (e *ReferenceEngine) notTheirs(entityName string, values, existing map[string]any, ctx WriteContext) []ValidationError {
	operation, record := "update", existing
	if existing == nil {
		operation, record = "create", make(map[string]any, len(values)+1)
		for name, value := range values {
			record[name] = value
		}
		if ctx.TenantID != "" {
			record[e.TenantField(entityName)] = ctx.TenantID
		}
	}
	var errs []ValidationError
	for name := range values {
		if decision := e.CanUseField(entityName, name, operation, ctx.Actor, record); !decision.Allowed {
			errs = append(errs, ValidationError{Field: name, Code: "PERMISSION_DENIED", Message: decision.Reason})
		}
	}
	slices.SortFunc(errs, func(a, b ValidationError) int { return strings.Compare(a.Field, b.Field) })
	return errs
}

// KeepSystemFields returns the record with the `system` fields that a write sets, such as who made
// it and when, from the defaults the model gives them: `now()`, `today()`, `actor.id`, or a plain
// value. An update leaves an `immutable` one as it is. A value the request does not establish, such
// as the id of an anonymous actor, is not made up: Validate reports a required one that is missing.
func (e *ReferenceEngine) KeepSystemFields(entityName string, record map[string]any, actor *ActorContext, now time.Time, creating bool) map[string]any {
	out := make(map[string]any, len(record))
	for name, value := range record {
		out[name] = value
	}
	for name, raw := range e.doc.Entities[entityName].Fields {
		def, _ := raw.(map[string]any)
		immutable, _ := def["immutable"].(bool)
		if !isSystemField(def) || def["default"] == nil || (immutable && !creating) {
			continue
		}
		value := def["default"]
		if text, ok := value.(string); ok {
			if path, ok := strings.CutPrefix(text, "actor."); ok {
				value = actor.Resolve(path)
			} else {
				value, _ = e.defaultOf(def, now)
			}
		} else if !creating {
			continue
		}
		if !isBlank(value) {
			out[name] = value
		}
	}
	return out
}

// Changes are the properties of after that before does not hold with the same value. An update that
// writes only these cannot undo what another request changed since before was read.
func (e *ReferenceEngine) Changes(entityName string, before, after map[string]any) map[string]any {
	before, after = e.DecodeRecord(entityName, before), e.DecodeRecord(entityName, after)
	changes := map[string]any{}
	for name, value := range after {
		if stored, has := before[name]; !has || !sameJSON(stored, value) {
			changes[name] = value
		}
	}
	return changes
}

func (e *ReferenceEngine) isTenantName(entityName, name string) bool {
	field := e.TenantField(entityName)
	return name == field || name == "tenantId" || name == snakeCase(field) || name == "tenant_id"
}

// workflowField is the field that holds the state, or empty when there is no workflow.
func workflowField(workflow map[string]any) string {
	if workflow == nil {
		return ""
	}
	if field, _ := workflow["field"].(string); field != "" {
		return field
	}
	return "status"
}

// startingStates are the states a record may be created in: the workflow's initial state, or else
// its first, and the default of the field.
func startingStates(workflow map[string]any, stateDef any) []string {
	first, _ := workflow["initial"].(string)
	if first == "" {
		if states, _ := workflow["states"].([]any); len(states) > 0 {
			first, _ = states[0].(string)
		}
	}
	def, _ := stateDef.(map[string]any)
	declared, _ := def["default"].(string)

	var starts []string
	for _, state := range []string{first, declared} {
		if state != "" && !slices.Contains(starts, state) {
			starts = append(starts, state)
		}
	}
	return starts
}

// isSystemField reports whether a trait, or the model, marked a field as one the server keeps.
func isSystemField(def map[string]any) bool {
	system, _ := def["system"].(bool)
	return system
}

// isServerKept reports whether a declared field gets its value from the server: a system field, or
// one the engine computes. The engine cannot compute every expression yet, and a caller's value in
// place of one it could not compute would pass for the model's.
func isServerKept(raw any) bool {
	def, _ := raw.(map[string]any)
	return isSystemField(def) || def["compute"] != nil
}

// storedKey is the key of a stored record, which a store may answer under `id` whatever it is called.
func storedKey(record map[string]any, key string) any {
	if value := record[key]; value != nil {
		return value
	}
	return record["id"]
}

// sameKey reports whether two values address the same record.
func sameKey(a, b any) bool {
	left, ok := KeyText(a)
	right, okRight := KeyText(b)
	return (ok && okRight && left == right) || fmt.Sprint(a) == fmt.Sprint(b)
}

func isBlank(value any) bool {
	return value == nil || value == ""
}

// sameJSON is equality of two decoded JSON values: numbers by value, and an absent entry of an
// object equal to null.
func sameJSON(a, b any) bool {
	switch left := a.(type) {
	case []any:
		right, ok := b.([]any)
		return ok && slices.EqualFunc(left, right, sameJSON)
	case map[string]any:
		right, ok := b.(map[string]any)
		if !ok {
			return false
		}
		for name := range right {
			if _, has := left[name]; !has && right[name] != nil {
				return false
			}
		}
		for name, value := range left {
			if !sameJSON(value, right[name]) {
				return false
			}
		}
		return true
	}
	if order, ok := compareNumeric(a, b); ok {
		return order == 0
	}
	// A store may hold what JSON does not, such as a []string, which == cannot compare.
	return reflect.DeepEqual(a, b)
}
