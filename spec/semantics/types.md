# Kerangka Semantics: Types and Validation

- **Specification Version:** 0.1
- **Status:** Draft

## 1. Type System Overview

Kerangka uses a nominal, statically checked type system. Types are declared in authoring documents and fully resolved in the compiled Intermediate Representation (IR).

Every field declaration specifies a base type and nullability:
- Non-nullable fields end with an exclamation mark: `string!`
- Nullable / optional fields omit the exclamation mark: `string`

## 2. Primitive Types

| Type | Description | Wire Representation | Constraints |
|---|---|---|---|
| `string` | Unicode character sequence | JSON String | `min`, `max` (length in code points), `pattern` (RE2) |
| `int` | Signed integer within +/-(2^53 - 1) | JSON Number / String | `min`, `max` |
| `decimal(p,s)` | Exact fixed-point decimal (≤ 28 digits) | JSON String | `min`, `max`, `scale`, `precision` |
| `bool` | Boolean value (`true` or `false`) | JSON Boolean | None |
| `date` | ISO 8601 calendar date (`YYYY-MM-DD`) | JSON String | `min`, `max` |
| `instant` | ISO 8601 UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`) | JSON String | `min`, `max` |
| `uuid` | RFC 4122 UUID (v4 or v7) | JSON String | 8-4-4-4-12 hexadecimal digits, either case |
| `email` | Email address | JSON String | Simple format check: one `@`, a dot in the domain, no whitespace |
| `url` | Web address | JSON String | `http://` or `https://` followed by a host, no whitespace |

### 2.1 A value is of its field's type

Validation checks that a present value is the kind of JSON value its field's type travels as,
before it applies any bound. A value of the wrong kind is reported as `TYPE_MISMATCH` and the
bounds are not evaluated for it.

- `string`, `text`, `email`, `url`, `uuid`: a JSON string. `min` and `max` bound its length in
  Unicode code points (see `strings.md`), not in UTF-16 units or bytes.
- `email`, `url`, `uuid`: a JSON string of the shape in the table above, otherwise
  `INVALID_FORMAT`. The check is simple on purpose and is not a full RFC parser. A `url` is a
  web address, so a `javascript:` or `data:` link is refused wherever a front end would render it.
- `int`: a JSON number that is a whole number within +/-(2^53 - 1). A JSON string that spells
  such a number is read as that number before validation, because a form sends text. A fraction,
  a word, an unsafe integer or a boolean is `TYPE_MISMATCH`.
- `float`: a finite JSON number. A string that spells one is read as that number.
- `bool`: `true` or `false`. No other value, not `"yes"` and not `1`.
- `ref(E)` to a stored entity: the key of the record, a string or a finite number. An object is
  `TYPE_MISMATCH`.
- `list<T>`: a JSON array. `min` and `max` bound the number of items. Each item is checked as a field
  of type `T` is, with its own bounds, digits, format and values, and is reported at its position,
  such as `tags.1`.
- An optional field that is absent, `null` or the empty string has no value: no type, format or
  bound is checked for it. `required` treats the empty string the same way.
- The empty string is read as `null` before anything evaluates or stores it for `int`, `float`,
  `decimal`, `bool`, `date`, `datetime`, `instant`, `time`, `email`, `url`, `uuid`, `enum` and
  `ref`. A `string`, `text` or `json` field keeps it.

## 3. Composite and Complex Types

### 3.1 Enumerations (`enum`)
A closed list of string literals.
```json
"status": { "type": "enum", "values": ["draft", "submitted", "approved", "rejected"] }
```

### 3.2 Named types (`types`)
Reusable types are defined under the top-level `types` (ADR-0066). A field, a list element, an action
input or a field of another type uses one by its name.

A **scalar type** is a base type with constraints, written as a shorthand or an object:
```json
"types": {
  "Score": "integer >= 0 <= 100",
  "Level": { "type": "enum", "values": ["low", "high"] }
}
```
The compiler replaces it with its base type. A field may add `required`, `default`, `unique` and
`description`, and may narrow a bound or the values. It may not widen them.

An **object type** has `fields`, and may have `rules` and `invariants`:
```json
"types": {
  "Money": {
    "fields": {
      "amount": "decimal(12,2)!",
      "currency": "string! = 'USD'"
    },
    "rules": ["len(currency) == 3"]
  }
}
```
A value of one is a JSON object with no key besides the fields (`UNKNOWN_FIELD`). Its fields are
checked as the fields of a record are, with their path as the name (`total.currency`). When they
hold, the rules are applied to the value and reported at its path (`RULE_FAILED` at `total`). The
literal defaults of the fields are filled in.

### 3.3 Embedded Entities (`embedded`)
Entities that have no independent identity or lifecycle and live completely inside their aggregate root.
Embedded entities hydrate and persist atomically with the parent aggregate.

A row of an embedded entity is held to what its entity says, wherever it is held. Its computed fields
are computed from the row, before the fields of what holds it. When the fields of the row hold, its
rules and invariants are applied to it and reported at its path (`lines.0`), or at the field that a
rule names (`lines.0.qty`). An action or a transition asks the rules of the rows in a field that it
changes, and the invariants of every row.

### 3.4 Collections (`list<T>`)
Ordered sequence of items. Bounded in memory to prevent exhaustion attacks. Default maximum size is 1,000 items unless explicitly configured.
