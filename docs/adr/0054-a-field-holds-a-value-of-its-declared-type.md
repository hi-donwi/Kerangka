# ADR-0054: A Field Holds a Value of Its Declared Type, and Its Bounds Measure What the Type Measures

- **Status:** Accepted
- **Date:** 2026-12-07

## Context

PLAN section 9.1 and `spec/semantics/types.md` say what each type is on the wire and that
`email` and `url` get a simple format check. The engine did less. It checked that a required
field was present and that a number, a decimal, a date or an enum value was acceptable, and let
every other value through:

- `string! >= 2 <= 5` took a text of any length. The bounds were parsed, stored in the compiled
  model and never applied to text.
- `int` took `2.5` and `"many"`, `bool` took `"yes"`, `float` took `"x"`, and a `ref` took an
  object where the key of a record belongs.
- `email` and `url` took anything, so a `url` field could hold `javascript:alert(1)` and a front
  end that renders it as a link would follow it.
- A list written in shorthand, `list<string> >= 1 <= 3`, lost its bounds in the parser, and a
  list default written `= []` was stored as the text "[]".

The generated JSON Schema and OpenAPI documents promised nothing about these bounds either, so
a client had no way to learn them.

## Decision

Validation checks that a present value is of its field's type, before any bound, and the bounds
measure what the type measures.

1. **Type.** `string`, `text`, `email`, `url` and `uuid` take a JSON string; `int` a whole number
   within +/-(2^53 - 1); `float` a finite number; `bool` a boolean; `list` an array; `ref` to a
   stored entity the key of a record (a string or a finite number); an embedded entity or a
   value object an object. Anything else is `TYPE_MISMATCH`, named at the field or, for a list
   item or an embedded row, at its position (`tags.1`, `lines.0.qty`). A value of the wrong type
   is not also checked against the bounds.
2. **Bounds.** `min` and `max` are the one pair of keys for every type. On a number they bound
   the value, on `string`, `text`, `email` and `url` the length in Unicode code points
   (`spec/semantics/strings.md`), and on a `list` the number of items. They report
   `MIN_CONSTRAINT` and `MAX_CONSTRAINT`, as numeric bounds already did.
3. **Format.** `email`, `url` and `uuid` have a simple, specified shape and report
   `INVALID_FORMAT`. A `url` is `http` or `https` with a host, which also refuses `javascript:`
   and `data:` links. An email is one `@` with a dot in the domain and no whitespace. A UUID is
   8-4-4-4-12 hexadecimal digits in either case. None of them is a full RFC parser.
4. **Blank is no value.** An optional field that is absent, `null` or the empty string is not
   checked for type, format or bounds. A form sends an empty text for an empty box, and
   `required` already treats it as missing. Where no value of the type is blank (numbers, `bool`,
   the temporal types, `email`, `url`, `uuid`, `enum`, `ref`) it is stored as `null`, because a
   typed database column refuses the empty string and two blanks in a unique field would collide.
5. **Text that spells a number is read as the number.** A string that spells a whole number in an
   `int` field, or a number in a `float` field, is decoded before validation, so a form's
   `"7"` is stored as 7 and then bounded as a number. A string that is not a whole number is left
   as it is and refused.
6. **Defaults are values.** The shorthand `= []` and `= {}` are an empty list and an empty
   object. The SQL and Python generators write them as JSON, and the JSON Schema projection
   publishes an array default as `default`.
7. **The projections say it too.** JSON Schema and OpenAPI map the bounds to the keywords that
   measure the same thing: `minLength` and `maxLength` for text, `minItems` and `maxItems` for a
   list, `minimum` and `maximum` for a number. A `url` is `format: uri` with
   `pattern: ^https?://`. A decimal travels as a string and a date as text, so `minLength` would
   measure the wrong thing; their bounds stay in `x-kerangka-min` and `x-kerangka-max`.

## Alternatives

- **Separate `minLength` and `maxLength` keys for text.** `types.md` named them. ADR-0038 closed
  the field vocabulary, and a second pair of keys would mean two spellings of one bound for
  authors and for every engine. One pair, read by the type, keeps the vocabulary closed.
- **Refuse a string in an `int` field.** Stricter, and it would break a form that sends the text
  of an input. `types.md` already lists `JSON Number / String` for `int`.
  Decoding the string once, at the boundary, keeps the rest of the engine on numbers.
- **Check types in the HTTP layer.** Then an engine used as a library, in a sidecar or through an
  SDK would store what the server refuses. The check belongs where the other field constraints
  are, in the engine.
- **A full RFC 5322 parser for email, and any URL scheme for `url`.** Neither buys safety. An
  address is confirmed by sending to it, and an arbitrary scheme in a stored link is the risk.

## Consequences

- Data that was accepted is refused now: a text over its bound, an `int` of `2.5`, a `bool` of
  `"yes"`, an `email` that is not one, a `url` that is not `http` or `https`. A model that relied
  on that fails its writes with `422 INPUT_INVALID` and a field-level error; stored records are
  not rechecked until they are written again.
- A model whose default breaks its own bound, such as `list<string> >= 1 = []`, refuses a create
  that leaves the field out. That is the model's contradiction made visible, not a new rule.
- The other SDK engines (Python, Java, Rust, Go, Dart) are not changed by this decision. The
  conformance cases it adds are read only by the TypeScript engine's runner. Each SDK engine
  that validates fields needs the same checks, tracked as follow-up work.
- Shorthand supported `>=` and `<=` only at the time of this decision; `>` and `<`, which PLAN
  section 5.4 documents, failed compilation with "Unknown type". They are now read as the
  inclusive bound next to them for an `int`, a `decimal(p,s)` and a size, and refused with
  `INVALID_BOUND` for a `float` or a `decimal` without a scale. The model gains no exclusive bound.
- The error codes are the engine's (`MIN_CONSTRAINT`, `MAX_CONSTRAINT`, `REQUIRED_FIELD`, ...).
  `spec/semantics/errors.md` listed `REQUIRED` and `OUT_OF_RANGE`, which no engine emitted;
  `INVALID_FORMAT` was added to that table here, and the rest of the table was brought to the
  codes the engine emits afterwards, since a client already matches on those.
