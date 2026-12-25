# Kerangka Semantics: Expressions and Evaluation

- **Specification Version:** 0.1
- **Status:** Draft

## 1. Syntax and Abstract Syntax Tree (AST)

Kerangka expressions are authored as infix strings in `*.kerangka.json` or `*.kerangka.yaml`:
```json
"total": "sum(lines, 'amount') * (1 - discountRate)"
```

The compiler parses infix strings into canonical UIDL expression AST nodes (`literal`, `$bind`, `$expr`):
```json
{
  "$expr": "*",
  "args": [
    { "$expr": "sum", "args": [{ "$bind": "lines" }, { "literal": "amount" }] },
    { "$expr": "-", "args": [{ "literal": 1 }, { "$bind": "discountRate" }] }
  ]
}
```

## 2. Bounded Evaluation Guarantees

Expressions evaluate under strict non-Turing-complete safety constraints:
1. **No Loops or Recursion:** Expressions only perform tree reductions and bounded aggregate reductions over in-memory collections.
2. **Depth Limit:** Maximum expression tree depth is **64**. Trees exceeding this depth fail compilation with `EXPRESSION_TOO_DEEP`.
3. **Complexity Limit:** A single expression must not exceed 100 AST nodes (recommended lint limit is 30).
4. **Termination:** Every valid expression is mathematically guaranteed to terminate in finite steps.

## 3. Null Handling and Three-Valued Logic

- **Arithmetic Propagation:** Any arithmetic operation (`+`, `-`, `*`, `/`, `%`) involving a `null` operand evaluates to `null`.
- **String Concatenation:** `concat('Hello ', null)` evaluates to `null`. Use `coalesce(val, '')` to substitute empty strings.
- **Relational Comparisons:** `<` , `<=`, `>`, `>=` against `null` evaluate to `false`.
- **Equality:** `null == null` evaluates to `true`; `x == null` evaluates to `false` if `x` is non-null.
- **Fail-Closed Conditionals:** In guards and permission conditions, an expression evaluating to `null` is treated as `false` (`GUARD_FAILED`).

## 4. Conditions on a List

The `readFilter` of an entity or a trait, the `where` of a query, and the conditions for `read` in
`permissions` are evaluated for every record of a list, also by a database. They are conditions of a
smaller language:

- **Values:** a field of the record, a literal, an attribute of the actor (`actor.team`), and `now()`.
- **Conditions:** `==`, `!=`, `<`, `<=`, `>`, `>=` and `in(value, list)` on two values, `isSet(value)`, a field that
  is a flag, an attribute of the actor that is `true`, `contains(actor.roles, value)`, and `!`, `&&`, `||` on
  conditions.

Anything else is refused when the model is compiled, with `READ_FILTER_INVALID` or `QUERY_WHERE_INVALID`. In
`permissions` it is allowed, and keeps the role from listing ([permissions.md](permissions.md), section 6).
A missing value is treated as in section 3, with two additions:

- A field compared with `false` is equal to it when it was never set: `archived == false` keeps the records
  without `archived`.
- An attribute that the actor does not have equals nothing, not even a missing field. Someone without a
  team does not get the records without one from `team == actor.team`.

## 5. Named Expressions (`defs`)

A model names a predicate or a calculation once, under `defs`, and uses it wherever an expression stands.

```json
"defs": {
  "isOverdue": "status == 'sent' && dueDate < today()",
  "withTax": { "params": ["amount", "rate"], "expr": "round(amount * (1 + rate), 2)", "description": "Amount with tax" }
}
```

A string is used by its bare name, `isOverdue`. An object is a function and is called, `withTax(total, 0.11)`; its
`params` default to none, and it is then called as `name()`. A def may use other defs, declared in any order, and
never itself, directly or through another. The root of a model, the file of a context and the manifest of a package
may declare defs, all under one set of names: a name declared twice is an error.

The compiler writes every use out before anything else reads the model, so the IR holds no def and an engine knows
none. The result is that of substitution on the syntax tree:

1. An argument and the body of a def each stand as if in parentheses.
2. A name in a body means what it means at the place of use: a field of the record, or of the row inside a per-row
   aggregate such as `sum(lines, subtotal)`, or of the value in a rule of its type, and `actor`, `input` and `event`
   where those exist.
3. A parameter hides a field of the same name inside its own def only.
4. An argument keeps the names it had where it was written. A field of the record that moves into a row is written
   `record.<name>`. A field of a row that would move into a further row cannot be written, and is refused.
5. A name can be a def or a field, not both: a def that is also a field where it is used is refused.
6. A string in quotes is never changed.

A cell (see [cells.md](cells.md)) is rewritten only when it reads as an expression that uses a def. A cell that is
a bare name is that def, unless the column or field it fills takes text and no list of values, where it stays the
word. A bare name that is both a def and a value of the field is refused. A field default and a policy `with` or
`target` value read a bare word as text where the target takes text, and compute only a call or a path rooted in a
scope, so a def there must expand to one of those or to a literal.

The expression that results is held to the limits of section 2.
