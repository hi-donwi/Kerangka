# ADR-0072: A Condition for `read` Filters Lists

- **Date:** 2026-12-25
- **Status:** Accepted
- **Deciders:** The Kerangka Authors
- **Project:** kerangka

## Context

`"read": { "clerk": "ownerId == actor.id", "admin": true }` says that a clerk reads their own invoices. The servers held
to it for one record and refused the clerk every list (ADR-0044), with the advice to write a `readFilter`. That filter
holds for every role, so the author had to write the roles into it: `contains(actor.roles, 'admin') || ownerId ==
actor.id`. A read filter could not ask for a role in that form either.

Most lists of an application are of this kind, and the shorter form is the one that says what is meant.

## Decision

**1. The compiler makes the conditions of `read` a part of the read filter.** For the example, in words: the caller has
no role that a condition is about, or is an `admin`, or is a `clerk` and `ownerId` is their id. The map grants those
roles `true`, and `readConditions` of the compiled entity keeps the conditions for tools that show the model. Whoever
applied read filters before now lists these records, and no engine needs a new rule.

**2. It adds to a read filter that the model has,** joined by "and". It opens nothing that the filter closes.

**3. All conditions of an entity become a part of the filter, or none.** A list evaluates a smaller language than a guard
(`expressions.md`, section 4). Where one condition is beyond it, the entity is compiled as before: its conditions hold
for one record, and the roles that have them cannot list. `verify` says why (`PERMISSION_READ_NOT_LISTED`).

**4. A filter may ask for a role.** `contains(actor.roles, 'admin')` is allowed in a `readFilter` and in the `where` of a
query. An engine answers it before a store sees the filter, since it is the same for all records.

**5. A field may be called `user` or `state`.** Conditions of a permission could name such a field, and a read filter
refused both as names that mean something else. A list takes them where the entity has the field.

## Consequences

- One record and a list of them now follow the same rules for a value that is missing. `archived == false` lets a clerk
  read a record that was never marked, and `team == actor.team` does not let someone without a team read a record without
  one. Both were the other way round for one record.
- The Go server refused every read of an entity with a read filter. It would now have refused these entities to everyone,
  so it applies read filters, to lists and to single records.
- The conformance suite `access` asks each engine which records an actor may read, list, change and delete. The Dart
  engine compared a missing attribute of the actor as an expression does, and now follows the rules for lists.
- A compiled model of an earlier version keeps its meaning.
- A create, an update and a delete keep their conditions in `permissions`. They are about one record.
