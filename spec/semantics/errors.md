# Kerangka Semantics: Error Taxonomy, RFC 9457 Format, and Diagnostics

- **Specification Version:** 0.1
- **Status:** Draft

## 1. Core Principles

Errors and diagnostics in Kerangka are first-class, machine-readable protocol artifacts:
1. **RFC 9457 Standard Compliance:** Runtime HTTP/API responses use `application/problem+json` format.
2. **Stable Error Codes:** Every failure carries a stable, machine-readable `code` from an authoritative taxonomy rather than relying on brittle string matching.
3. **Precise Locations:** Compiler and validation errors carry RFC 6901 JSON pointers (`path`) and source coordinates (`line`, `column`, `file`).
4. **Actionable Repair Hints:** Every diagnostic provides a clear `hint` that instructs developers and AI agents on the exact repair action.

## 2. Diagnostic Structure

```typescript
export interface Diagnostic {
  severity: "error" | "warning";
  code: string;
  message: string;
  path: string;           // RFC 6901 JSON Pointer (e.g. "/entities/Invoice/fields/amount")
  line?: number;          // 1-indexed source line
  column?: number;        // 1-indexed source column
  file?: string;          // File path within multi-context workspace
  hint?: string;          // Actionable resolution instructions
}
```

## 3. Authoritative Error Code Taxonomy

### 3.1 Schema and Compilation
| Error Code | Meaning |
|---|---|
| `SCHEMA_INVALID` | Document fails validation against the Kerangka JSON Schema |
| `UNSUPPORTED_VERSION` | Document requests an unsupported or deprecated Kerangka version |
| `PARSE_ERROR` | Syntax failure in JSON, YAML, or K1 expression parsing |
| `UNKNOWN_FIELD` | Reference to an undeclared field |
| `TYPE_MISMATCH` | Value or expression type does not match declared field type |
| `DUPLICATE_IDENTIFIER` | An identifier (context, entity, event, action) is declared more than once |
| `COMPUTED_CYCLE` | Circular dependency between computed fields |
| `EXPRESSION_TOO_DEEP` | Expression AST tree exceeds maximum depth (limit: 64) |
| `EXPRESSION_ERROR` | Expression violates AST node count limit or syntax rules |
| `DECISION_INVALID` | A decision table has a hit policy, a key or a cell that no engine reads |
| `SCHEDULE_INVALID` | A schedule has no cron expression that comes round, names nothing to run, or does not say on which records or with what input |
| `POLICY_INVALID` | A policy has an unknown key or a condition that is none, or does not say on what event it runs or what it runs |
| `QUERY_INVALID` | A query has an unknown key, reads from no entity, or has a `select` or an `orderBy` that is no list |
| `UNKNOWN_ENTITY` | Reference to an entity that the model does not have |
| `TIMEZONE_INVALID` | `meta.timezone` is no IANA time zone |
| `UNKNOWN_TRANSITION` | The `onOverdue` of a task names no transition of its entity |

The use of `defs` (see `expressions.md`, section 5) is refused with one of these codes:

| Error Code | Meaning |
|---|---|
| `DEF_SYNTAX` | The expression of a def cannot be read |
| `DEF_NAME` | A def has a name that K1 or a decision table has |
| `DEF_DUPLICATE` | Two places declare a def of one name |
| `DEF_PARAMETER` | A parameter has a reserved name, stands twice, or is never used |
| `DEF_RECURSIVE` | A def uses itself, directly or through another |
| `DEF_TOO_COMPLEX` | Defs use defs too deep, or the expression written out exceeds the limits |
| `DEF_NOT_CALLED` | A function stands without its arguments |
| `DEF_NOT_A_FUNCTION` | A def without parameters is called |
| `DEF_ARGUMENTS` | A function is called with another number of arguments than it has parameters |
| `DEF_NAME_CONFLICT` | A name is a def and a field where it is used |
| `DEF_AMBIGUOUS` | A bare word is a def and a value of the field it fills |
| `DEF_CAPTURE` | An argument names a field of a row, and the def uses it inside another row |
| `DEF_NOT_A_PATH` | The member of something that is no path is read |
| `DEF_UNSUPPORTED` | A def stands where its result would be read as text |

### 3.2 Field and Record Validation
| Error Code | Meaning |
|---|---|
| `REQUIRED_FIELD` | Non-nullable field is missing, null or blank |
| `TYPE_MISMATCH` | Value is not of the field's declared type (also reported at compile time, see 3.1) |
| `MIN_CONSTRAINT` | Value is below `min`, or a text or list is smaller than `min`: a number by its value, a string or text by its length in characters, a list by its item count |
| `MAX_CONSTRAINT` | Value is above `max`, measured as for `MIN_CONSTRAINT` |
| `INVALID_DECIMAL` | A decimal is not a number, or has more digits than its `precision` and `scale` allow, or more than 28 |
| `DECIMAL_PRECISION` | The store behind the server cannot keep every digit of the decimal |
| `READ_ONLY_FIELD` | A create or an update sets the workflow state, or changes the key of a record |
| `UNKNOWN_FIELD` | A record, a filter, a sort or the `where` of a request names a field the entity does not have (also reported at compile time, see 3.1) |
| `INVALID_ENUM_VALUE` | Value is not one of the `values` of an enum field |
| `PATTERN_MISMATCH` | Reserved. String does not match a declared regular expression; no engine emits it, because a field has no pattern |
| `INVALID_FORMAT` | String is not in the format its type specifies (`email`, `url`, `uuid`) |
| `NOT_UNIQUE` | Field value violates a uniqueness constraint |
| `RULE_FAILED` | Custom entity business rule evaluated to `false` or `null` |
| `RULE_EVALUATION_ERROR` | The expression of a rule cannot be evaluated for this record, such as one that divides by zero (see 3.6) |
| `INVARIANT_FAILED` | Domain invariant evaluated to `false` or `null`, in a record or after an operation |
| `INVARIANT_EVALUATION_ERROR` | The expression of an invariant cannot be evaluated for this record |
| `LIMIT_EXCEEDED` | Reserved. Collection size exceeds maximum allowed capacity; no engine emits it, a list is bounded by `max` and reports `MAX_CONSTRAINT` |

### 3.3 Actions, Workflows, and Permissions
| Error Code | Meaning |
|---|---|
| `UNKNOWN_ENTITY` | The model has no such entity |
| `UNKNOWN_OPERATION` | The entity has no such transition or action |
| `UNKNOWN_ACTION` | The same, answered by an HTTP server with 404 |
| `STATEMENT_UNKNOWN` | A statement is not in the vocabulary of `cells.md` |
| `TIMER_INVALID` | A timer has no duration and no field to go off at, or one that holds no date (also reported at compile time) |
| `DECISION_NO_MATCH` | A decision table that the operation asks matched no row |
| `UNIQUE_VIOLATION` | More than one row matched in a decision table that allows one |
| `DECISION_TOO_DEEP` | Decision tables ask one another more than 16 deep |
| `INPUT_INVALID` | Action payload does not satisfy input schema; an HTTP server also answers it for a filter, a page or a cursor that cannot be read |
| `QUERY_INVALID` | An HTTP server cannot apply a condition: a `where` of the request (400), or that of a named query (422) |
| `GUARD_FAILED` | Action `when` predicate evaluated to `false` or `null`, or cannot be evaluated |
| `GUARD_UNSUPPORTED` | The engine cannot evaluate the `when` predicate, such as source text in a model that was not compiled; an HTTP server answers 501 |
| `INVALID_STATE_TRANSITION` | Current entity state cannot transition via the requested action |
| `PERMISSION_DENIED` | Requesting actor lacks role or row-level permission for the operation, or for a field that the request sets, filters or sorts by |
| `FORBIDDEN` | An HTTP server refuses the request with 403 before the engine is asked |
| `TENANT_REQUIRED` | The entity is tenant-scoped and the request established no tenant |
| `IDEMPOTENCY_CONFLICT` | The `Idempotency-Key` was used before with a different payload |
| `IDEMPOTENCY_IN_PROGRESS` | The request that first used the `Idempotency-Key` has not finished |
| `PAYLOAD_TOO_LARGE` | The request body is larger than the server accepts |

### 3.4 Static Analysis
| Error Code | Meaning |
|---|---|
| `INVARIANT_PROVABLY_VIOLATED` | Static analysis proved an action sequence inevitably violates an invariant |

### 3.5 Bounded Contexts, Modularity, and Linting
| Error Code | Meaning |
|---|---|
| `CONTEXT_NOT_FOUND` | Referenced context directory or definition does not exist |
| `DEPENDENCY_CYCLE` | Circular dependency between contexts (`dependsOn`) |
| `NOT_EXPORTED` | Policy or query attempts to use an unexported symbol from another context |
| `EXPORT_NOT_DEFINED` | Context exports a symbol that it does not declare |
| `CROSS_SERVICE_LOAD` | Synchronous `uses` load crosses service boundaries under `--topology` |
| `UNUSED_EXPORT` | Context exports a symbol that is not referenced across the workspace |
| `CONTEXT_FILE_UNKNOWN` | A `.kerangka.json` file in the folder of a context that nothing reads |
| `DUPLICATE_DECLARATION` | Two places of a workspace declare one name in two ways, or a decision table of a package has a name already declared |
| `UNKNOWN_TRAIT` | An entity uses a trait that nothing declares |
| `TRAIT_FIELD_COLLISION` | An entity and a trait of it, or two traits, declare the same field |
| `TRAIT_PERMISSION_COLLISION` | An entity and a trait of it, or two traits, say who may do the same operation |
| `TRAIT_EXCLUDE_UNKNOWN` | `exclude` names what no trait of the entity has |
| `ROLE_UNKNOWN` | A role includes one that `roles` does not have |
| `ROLE_CYCLE` | Roles include each other in a circle |
| `ROLE_RESERVED` | `everyone` is declared as a role, or stands in a list or a map of roles |
| `PERMISSION_FIELD_INVALID` | A field has permissions that could decide nothing, such as the key, or who may set a computed field |

### 3.6 Verification (`kerangka verify`)

What `verify` says about who may do what (ADR-0044, ADR-0068, ADR-0069, ADR-0076). A warning does not fail the command.

| Code | Severity | Description |
|---|---|---|
| `PERMISSION_ACTION_NO_ROLE` | error | An action has an empty `roles`, or none in a closed model, so nobody can run it |
| `PERMISSION_UNKNOWN_ROLE` | error | A permission or an action names a role that `roles` does not list |
| `WORKFLOW_UNRUNNABLE_TRANSITION` | error | The same for a transition |
| `WORKFLOW_INVALID_ROLE` | error | A transition names a role that `roles` does not list |
| `PERMISSION_OPERATION_OPEN` | warning | A model with roles leaves an operation, an action or a transition open to every caller |
| `PERMISSION_ROLE_CAN_DO_NOTHING` | warning | A role in `roles` that nothing names |
| `PERMISSION_READ_NOT_LISTED` | warning | A condition for `read` is one that a list cannot evaluate, so the roles that have a condition cannot list |
| `PERMISSION_INCLUDED_ROLE_MISSED` | warning | A condition asks `actor.roles` for a role that another one includes, and does not name the other |
| `PERMISSION_FIELD_SET_UNREAD` | warning | A field says who may read it and not who may set it, so a caller who cannot read it may still set it |
| `PERMISSION_FIELD_DERIVED` | warning | A computed field reads one that not everyone may read, and does not say who may read the result |

### 3.6 Expressions
An expression that cannot be evaluated fails with one of these codes. Whoever asked for its value
decides what that means: a rule reports `RULE_EVALUATION_ERROR`, a guard does not hold, and a
computed field is `null`.

| Error Code | Meaning |
|---|---|
| `DIVISION_BY_ZERO` | The divisor is zero |
| `MODULO_BY_ZERO` | The divisor of a remainder is zero |
| `TYPE_ERROR` | An operator or a function does not take a value of this kind |
| `DOMAIN_ERROR` | A function has no answer for this number, such as the root of a negative one |
| `UNKNOWN_OPERATOR` | The expression names a function that K1 does not have |
| `INVALID_DATE` | A text that is used as a date or an instant is not one (see `temporal.md`) |
| `INVALID_DURATION` | A text that is used as a duration is not one |

## 4. Deterministic Ordering

All diagnostic and validation error arrays are sorted deterministically:
1. Primary key: **RFC 6901 JSON pointer (`path`)** in ascending ASCII order.
2. Secondary key: **`code`** in alphabetical order.

This guarantees reproducible CI check outputs and consistent AI evaluation loops.
