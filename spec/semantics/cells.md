# Kerangka Semantics: Statement Cells and the `then` / `do` Vocabulary

- **Specification Version:** 0.1
- **Status:** Draft
- **Normative:** yes

## 1. Overview

A cell is any value written where a model expects a value that may be computed rather than
written: `then[].set` values, `do[].set` values, `then[].emit.data` values, policy `with`
values, and decision-table output cells.

Kerangka defines **one** resolution rule for cells so that the same text means the same thing
everywhere. Without it, `"sent"` would be a literal in one place and an identifier in
another, and every implementation would have to guess.

## 2. The resolution rule

A cell is resolved in this order, and the first rule that applies wins:

| # | Cell shape | Resolution |
|---|---|---|
| 1 | `null`, or the string `"-"` | *Don't care* (input cells only). Output cells resolve to `null`. |
| 2 | Number, boolean | Literal value |
| 3 | String wrapped in quotes (`'sent'`, `"sent"`) | Literal string, quotes stripped |
| 4 | Object with `operator` (and `args`, `value`, or `path`) | Compiled as a K1 call node and evaluated |
| 5 | Object with `literal` | The literal it wraps |
| 6 | String that parses to a K1 **bind** or **expression** node | Compiled and evaluated |
| 7 | Anything else | Literal, exactly as written |

Rule 6 is the only ambiguous one, and it is closed by three guards:

- **Parse failure is a literal.** `INV-o-1` and `sent` are values, not expressions.
- **Only binds and expressions evaluate.** A string that parses to a literal node is a
  literal.
- **A `null` result falls back to the written text.** An expression that cannot resolve
  (`total * input.percent` with no input) never silently erases a field; the cell stays as
  written, and the surrounding statement's own validation still applies.

**A decision table that does not decide is no such failure.** A cell that asks one, `tierOf(total)`,
refuses the operation with the code of the table, such as `DECISION_NO_MATCH`, as a computed field
does. The text of the call is never stored for its answer.

> **Cell rule:** a cell is computed only when it unambiguously compiles to K1 and evaluates to
> a non-null value. Otherwise it is a literal.

## 3. Evaluation scope per cell site

The scope differs by site because the data differs, not because the rule does:

| Site | Scope |
|---|---|
| `then[].set`, `do[].set` | `record`, `data` (the working record), `input`, `actor`, `now` |
| `then[].emit.data` | `record`, `data`, `now` |
| Decision-table output cell | the row's input columns, plus `cell` (the value in the same column) and `value` |
| Policy `with` value | `event`, `eventMetadata`, `record`, `state`, `data`, `user`, `actor`, `input` |

Policy values apply one extra restriction: a bare path (`issued`) is a literal even though it
parses as a bind, because a policy author writing `issued` means the word. Only a path rooted
in a scope name (`event.data.orderId`) or a call (`concat(...)`) is computed.

## 4. Statement vocabulary

The statement list in `then` (workflow transitions) and `do` (actions) is fixed and small.
`do` and `then` are the same list; an action may use either.

| Statement | Meaning |
|---|---|
| `{"set": {"<field>": <cell>}}` | Assign fields on the target record |
| `{"append": {"<list>": <cell>}}` | Add one element to an embedded list |
| `{"remove": {"<list>": <cell>}}` | Remove every element of an embedded list equal to the cell |
| `{"create": {"entity": "X", "values": {…}}}` | Create a new aggregate in the same context, as a `persist` effect |
| `{"transition": "<name>"}` | Run another declared transition of the same entity |
| `{"emit": "<Event>", "data": {…}}` | Raise a declared domain event |
| `{"call": "<extension>", "with": {…}}` | Ask the host to run a registered handler |
| `{"fail": {"code": "…", "message": "…"}}` | Abort with an error |
| `{"if": <cell>, "then": [...], "else": [...]}` | Branch |
| `{"timer": "<duration>"}` / `{"after": "<duration>"}` | Schedule a follow-up action, the `action` it names (`"Order.remind"`) or the operation itself |
| `{"timer": {"at": "<field>"}}` | The same, at the moment the field holds. An empty field asks for no timer |

Statements run in declaration order, and a list may be nested inside `if` or `then`.

**Branching is fail-closed.** `true` takes `then`; `false`, `null`, and an absent value take
`else`. Any other value — a string, a number, an object — is indeterminate: the action is
refused with `IF_INDETERMINATE` rather than taking a branch the author did not write.

**A `fail` aborts the whole action**: no patch, no event, no effect. The same holds for a
`create` whose new aggregate does not validate, for a `transition` that is not declared, and
for a statement key outside this table, or a statement that is no object (`STATEMENT_UNKNOWN`), and
for a timer whose duration is none, whose field holds no date, or that has neither (`TIMER_INVALID`).
A compiler reports each of them that it can see in the model, and a key next to a verb or inside it that
no engine reads (`UNKNOWN_KEY`), such as a `when` on a `set`.

**A `create` is validated before it is emitted.** The values are resolved with the cell rule. An aggregate
of a tenant that names none gets that of the actor, and a field without a value gets its default; an
empty value (`null`) is one, and stays. The new aggregate is computed, and it must validate; only then does a
`persist` effect leave the engine. The effects of a run end with its own record, so every `persist`
before that one is a new aggregate, and the host stores them all or none. Existing aggregates other than the target change only through events and
policies (§7.4).

**A `transition` statement** moves the same record through another transition of its own
entity, including that transition's own statements. It is not a recursive workflow: an entity
may not chain transitions into a cycle, and nesting deeper than eight levels is refused with
`STATEMENT_TOO_DEEP`.

## 5. Decision-table input cells

An input cell is a test of the value in its column. The first shape that applies decides:

| Cell | Matches |
|---|---|
| `null`, `"-"`, or a blank string | Every value, a missing one included |
| Number, boolean | The value that equals it |
| `">= 10"`, `"> 10"`, `"<= 10"`, `"< 10"`, and the value is a number | A number on that side of the bound |
| `"[0..100]"`, `"(0..100)"`, `"[-5 .. 5)"`, and the value is a number | A number in the range; `[` and `]` include the bound, `(` and `)` do not |
| Text that holds a comma: `"gold, silver"` | A value whose text is one of the entries, quotes stripped |
| Any other text | The value whose text it is, quotes stripped |

A bound may be negative and is compared exactly. **A missing value, or one that is no number, is
inside no range and on no side of a bound.** A cell such as `"[a..b]"` or `"(none)"` names no range,
so it is a text like any other. A table that matches no row answers `DECISION_NO_MATCH`.

`hitPolicy` says how many rows answer: `first` (the default), `unique`, where a second match is a
`UNIQUE_VIOLATION`, or `collect`. In an expression a table is worth the value of its one output, or an
object of several. A table that collects is worth a list of those, one for each row that matches.

A table whose periods are not chosen by a field of its input decides with the moment of the operation,
the `now` that every expression of it shares (`temporal.md`, section 3). Tables may ask one another up
to 16 deep, and a table that asks itself is refused with `DECISION_TOO_DEEP`.

The `decision-tables` conformance suite covers this section.

## 6. Why the rule is fail-safe

- A wrong value is visible: the record fails validation and the action is refused, rather than
  committing a silent corruption. The check covers every field whose value the action changes,
  computed fields included, and reports the code of the field error. A field it leaves as stored is
  not rechecked, so a record older than a constraint of its model can still move through its
  workflow.
- A typo (`"sent "` handled as literal, `ttoal` evaluated to `null` → literal) cannot produce a
  plausible-looking wrong number; it produces the text the author wrote.
- The same cell text in a Go, Dart, or JVM implementation resolves identically, so a decision
  table is portable.

## 7. Conformance

Cases live in `conformance/`. Each case that sets a field from a cell must assert both the
computed result and the literal fallback.

```json
{ "then": [{ "set": { "dueDate": "addDays(issuedOn, 30)" } }] }
{ "then": [{ "set": { "status": "sent" } }] }
{ "outputs": [{ "name": "rate", "value": { "operator": "multiply", "args": [{ "path": "base" }, "1.2"] } }] }
```
