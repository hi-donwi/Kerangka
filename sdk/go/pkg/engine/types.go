package engine

import (
	"fmt"
	"strings"
	"time"

	"github.com/hi-donwi/kerangka/sdk/go/pkg/kir"
)

// The object types of a model (ADR-0066). A value of one is checked like a row of an embedded
// entity, takes no key besides its fields, and is then held to the rules of the type.

// valueType is the object type that a name stands for, with what a row of an entity would have. An
// entity of the same name comes first.
func (e *ReferenceEngine) valueType(name string) (kir.Entity, bool) {
	if _, ok := e.doc.Entities[name]; ok {
		return kir.Entity{}, false
	}
	declared, _ := e.doc.Types[name].(map[string]any)
	fields, ok := declared["fields"].(map[string]any)
	if !ok {
		return kir.Entity{}, false
	}
	rules, _ := declared["rules"].([]any)
	invariants, _ := declared["invariants"].([]any)
	return kir.Entity{Embedded: true, Fields: fields, Rules: rules, Invariants: invariants}, true
}

// decodeTyped is a value of an object type as it is read: with the defaults of the type filled in,
// so that what is stored has them.
func (e *ReferenceEngine) decodeTyped(of kir.Entity, value map[string]any, depth int) map[string]any {
	filled := make(map[string]any, len(value))
	for name, held := range value {
		filled[name] = held
	}
	for name, field := range of.Fields {
		def, _ := field.(map[string]any)
		if _, given := filled[name]; !given && def["default"] != nil {
			filled[name] = def["default"]
		}
	}
	return e.decodeFields(of.Fields, filled, depth)
}

func (e *ReferenceEngine) validateTyped(name string, of kir.Entity, value map[string]any, path string, depth int) []ValidationError {
	for _, field := range of.Fields {
		// An IR of an older compiler has the fields as they were written, which nothing here reads.
		if _, compiled := field.(map[string]any); !compiled {
			return []ValidationError{{Field: path, Code: "TYPE_UNSUPPORTED",
				Message: fmt.Sprintf("The type %s is not compiled; compile the model again", name)}}
		}
	}
	var errs []ValidationError
	for _, key := range sortedNames(value) {
		if _, declared := of.Fields[key]; declared {
			continue
		}
		errs = append(errs, ValidationError{Field: path + "." + key, Code: "UNKNOWN_FIELD",
			Message: fmt.Sprintf("Field '%s.%s' is not a field of %s", path, key, name)})
	}
	errs = append(errs, e.validateFields(of.Fields, value, path+".", depth+1)...)
	// A rule is only asked about a value whose fields hold, so that it cannot fail for them.
	if len(errs) > 0 {
		return errs
	}
	return e.checkHeld("", of, value, path)
}

// checkHeld is what the rules and invariants of what a record holds, a row or a value, say of it,
// under its path. A row has the name of its entity.
func (e *ReferenceEngine) checkHeld(entityName string, of kir.Entity, value map[string]any, path string) []ValidationError {
	check := checker{engine: e, entityName: entityName, entity: of, record: value}
	var errs []ValidationError
	for _, broken := range append(check.rules(time.Now()), check.invariants()...) {
		if broken.Field == "" {
			broken.Field = path
		} else {
			broken.Field = path + "." + broken.Field
		}
		errs = append(errs, broken)
	}
	return errs
}

// rowInvariants are the invariants that the rows of a record break, or that this engine cannot
// evaluate. What else is wrong with a row is not asked here.
func (e *ReferenceEngine) rowInvariants(entity kir.Entity, record map[string]any) []ValidationError {
	var errs []ValidationError
	for _, name := range sortedNames(entity.Fields) {
		def := entity.Fields[name]
		held := def
		if element := elementOf(def); element != nil {
			held = element
		}
		if !e.doc.Entities[e.embeddedIn(held)].Embedded {
			continue
		}
		for _, broken := range e.validateValue(def, record[name], name, 0) {
			if strings.HasPrefix(broken.Code, "INVARIANT_") {
				errs = append(errs, broken)
			}
		}
	}
	return errs
}
