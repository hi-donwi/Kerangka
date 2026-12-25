# ADR-0076: A Field Says Who May Read It and Set It

- **Date:** 2026-12-25
- **Status:** Accepted
- **Deciders:** The Kerangka Authors
- **Project:** kerangka

## Context

`permissions` decides about a record as a whole. A clerk who may read an employee reads the salary too. To keep one
field from some readers, a model had to move it to an entity of its own, with a reference, a second form and a second
request.

Hiding a field in a screen does not protect it. Lists, filters, exports, tools and the events of a change carry it as
well.

## Decision

**1. A field may have `permissions` for `read`, `create` and `update`,** with the grants that an entity takes: roles,
a condition per role, nobody, and `"everyone"`. They narrow what the entity allows and never widen it. What a field
does not mention is up to its entity, also in a closed model.

**2. A field that its caller may not read is left out of the answer.** It is not `null`, which would say that nothing
is stored. This holds wherever a server answers a record: one, a list, a named query, a tool, a screen, and the answer
to a change. Events in an answer come without `data` for a caller who may not read every field, since `data` is made
of the record.

**3. A caller cannot ask for records by a field that they may not read of every record.** Filtering or sorting by it
is 403, and a search does not look in it. The records that come back would tell what the field holds.

**4. A write that sets a field its caller may not set is refused as a whole,** with the field in `errors`. Dropping
the value would answer success for something that was not done. A caller may send back a value that they read, so that
a client can send a whole record. A caller who may not read the field is refused with any value.

**5. The model's own work is not a caller's.** Rules, guards, computed fields and actions read and set every field.
Who may run an action decides what it does. A named query may sort and filter by any field, because its author wrote
it.

**6. A permission that decides nothing is refused by the compiler** (`PERMISSION_FIELD_INVALID`): on the key, on what
only the server writes, and in an embedded entity. `verify` warns where a field hides less than it seems: it may still
be set, or a computed field tells what it holds.

**7. The engine decides, and servers ask it.** Every engine has the same question for one field, and gives a record
without the fields that its actor may not read. The conformance suite `field-access` holds them to the same answers.

**8. In a condition of a field, an attribute that the actor lacks equals nothing,** as in the conditions of a list
(ADR-0072). The compiler writes `team == actor.team` as `team == actor.team && actor.team != null`, so no engine needs
a rule of its own.

## Alternatives

- **Answer `null`, or a mask.** A client cannot tell it from a stored `null`, and would send it back in an update.
- **Name the hidden fields in the answer.** It helps a client to explain a gap. It also says of each record what is
  there to hide. `kerangka access`, the OpenAPI document and the form screens say who may read a field.
- **Ignore a filter by a hidden field.** The caller would take the unfiltered list for the answer.
- **Permissions inside a value type or an embedded entity.** Every engine would have to walk into nested values for
  each record. The field that holds the value takes the permission.
- **Let the store leave the columns out.** Rules and computed fields need them, and a condition is about the record.

## Consequences

- A required field with a restricted `read` is optional in what is generated for reading: OpenAPI, JSON Schema,
  GraphQL and the types of each language. It stays required to create a record.
- `kerangka access` has a row for each operation that a field restricts, and `kerangka diff` compares them for each
  caller.
- In Rust `accept_write` takes the actor instead of the tenant. The tenant comes from the actor.
- An action can bring out a hidden value by setting another field from it. The model says so in plain sight, and
  `verify` does not look for it.
