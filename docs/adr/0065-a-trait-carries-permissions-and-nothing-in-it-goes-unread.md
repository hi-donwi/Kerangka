# ADR-0065: A Trait Carries Permissions, and Nothing in It Goes Unread

- **Date:** 2026-12-25
- **Status:** Accepted
- **Deciders:** The Kerangka Authors
- **Project:** kerangka
- **Amends:** ADR-0011, ADR-0038

## Context

PLAN.md §7.5 says that a trait reuses "fields, rules, defaults, read filters, and permissions". The compiler merged the
first four. `permissions` in a trait went nowhere, and an operation without a declared permission is open to everyone
(ADR-0044). A trait written to close an entity left it open, and neither `check` nor `verify` said so.

ADR-0038 holds the document to the shape of a model, and a key that nothing reads is an error. Three places were outside
of it:

- a trait was any object, so a misspelled `permisions` or a `workflow` in one was dropped;
- `"traits": "owned"`, text instead of a list, used no trait at all;
- a context of a workspace was merged into the document after the check, and nothing checked what it held.

Where two contexts declared an entity of one name, the one that was read last won.

## Decision

**1. The permissions of a trait are those of each entity that uses it.** They are written as on an entity, and merged
before anything reads the model, so no engine learns of a trait (ADR-0011).

**2. One operation has one owner.** Where the entity and a trait, or two traits, both say who may do an operation, the
model is refused with `TRAIT_PERMISSION_COLLISION`. Neither of them is stricter by nature, so no order of theirs could be
a good guess. `exclude` leaves one out by the name `permissions.<operation>`.

**3. A trait is a declaration, held to a shape of its own.** Its keys are `trait`, `description`, `fields`, `defaults`,
`rules`, `invariants`, `permissions` and `readFilter`. A rule or an invariant may be a bare expression there, as before.
A field may add `system`, and `immutable` beside it: alone, `immutable` would promise what no engine keeps. A name in
`defaults` or in `exclude` that means nothing is an error. The same holds for the traits of a package.

**4. A field in shorthand is read whole.** `"int! >= 0 <= 10 = 5"` means in a trait what it means on an entity. The
default of the field comes before the one in `defaults`.

**5. A context is held to the same shape as the document,** its aggregate files included, and the report names the file.
An aggregate file may hold the entities and events that belong to its aggregate. Another `.kerangka.json` in the folder
of a context is an error, because nothing reads it.

**6. A name has one meaning in a workspace.** Two contexts that declare an entity, an event, a decision, a trait or a
query of one name in two ways are refused with `DUPLICATE_DECLARATION`. The same declaration twice is allowed: both sides
of a subscription may write down the event. Policies and schedules keep the name of their context, as before.

## Consequences

- A model that relied on none of this compiles to the same IR.
- Some models that compiled are refused now. Each of them had a part that did nothing, and the report points at it.
- An entity that uses a trait with permissions gets stricter, which is what the trait was written for.
- A trait still carries no workflow, action or index. An entity template does that (ADR-0043).
