# ADR-0067: Defs Are Written Out by the Compiler

- **Date:** 2026-12-25
- **Status:** Accepted
- **Deciders:** The Kerangka Authors
- **Project:** kerangka
- **Amends:** ADR-0011

## Context

ADR-0011 and PLAN.md section 7.5 name `defs`: predicates and calculations written once and used in rules, guards,
queries and views. The model accepts the key and the linter tells authors to move logic into it. ADR-0011 says that
reuse is flattened into the IR. This record says how.

## Decision

**1. Two forms.** A string is used by its bare name. An object with `params`, `expr` and an optional `description` is
a function and is called.

**2. The compiler substitutes on the syntax tree, after templates are expanded.** It visits every place of the
document that takes an expression, including those of traits and named types, and replaces each use. Later stages,
engines and projections read an ordinary model. The IR and its schema do not change.

**3. Names mean what they mean at the place of use.** A def reads the record, the row or the event where it stands.
Arguments are not captured by the names inside the def, and a name that could be a def or a field is an error.

**4. One set of names.** The document, its contexts and its packages share it. A name declared twice is an error.

**5. Errors are found where they can be fixed.** What is wrong in a def alone, such as syntax or recursion, is
reported at the def, used or not. An unknown name is reported at the place of use and names the def.

**6. Expansion is bounded.** Defs that call defs can double at every step, so the compiler stops after a fixed number
of nodes, and holds the result to the limits of an expression.

The rules are in `spec/semantics/expressions.md`, section 5.

## Consequences

- A change to a def is a change to every expression that uses it, and `kerangka diff` sees it there.
- `kerangka expand` shows what each use stands for.
- A large def used often makes a large IR.
- An error of an engine shows the expanded expression, not the name of the def.
- A model that declares `defs` which were never read can now be refused: for a name that is also a field or a
  function, a syntax error, or recursion.

## Alternatives Considered

| Alternative | Why Rejected |
|---|---|
| Keep defs in the IR and let engines call them | Every engine in every language would need the feature and its conformance cases. |
| Replace text in the source strings | Precedence and names inside quotes would go wrong. |
| Bind names in a def where it is declared | A def is shared by entities and packages, which have no record of their own. |
