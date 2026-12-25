# ADR-0068: A Model With Roles Says Who May Do What

- **Date:** 2026-12-25
- **Status:** Accepted
- **Deciders:** The Kerangka Authors
- **Project:** kerangka
- **Amends:** ADR-0038, ADR-0044

## Context

An operation that `permissions` does not mention is open to every caller (ADR-0044). That is right for a model without
access control, and easy to do by accident in any other. Nothing pointed at it. Four mistakes ended in the same way:

- an entity without `permissions`, in a model with roles;
- `"raed": ["admin"]`, which closed nothing and left `read` open;
- `"approve": ["manager"]` for a transition, which no host asks `permissions` about;
- `"update": { "clerk": "ownr != actor.id" }`. No record has a field `ownr`, so the comparison held for everyone.

A misspelled role is the opposite: it grants to nobody. `verify` reported it for a transition only.

Each shipped example with roles had at least one open entity, so those who learn from them learned this too.

## Decision

**1. `permissions` decides four operations:** `create`, `read`, `update` and `delete`. Another name is an error of the
model (ADR-0038). For an action or a transition the report says that its own `roles` decide.

**2. A condition is checked when the model is compiled:** that it can be read, and that each name in it is a field of the
entity, a field that every record has, or the actor. The IR keeps the text, which each engine evaluates as before.

**3. `verify` warns of what is open in a model that names a role** (`PERMISSION_OPERATION_OPEN`): an operation nobody
declares, and an action or a transition without `roles`. These count as an answer:

- an empty list, which closes the operation;
- an action named `create`, `update` or `delete` that has roles (ADR-0064);
- a read filter or a guard that looks at the actor.

It is a warning, because an open operation can be meant, and a model is allowed to say so by saying nothing.

**4. A role that `roles` does not list is an error of `verify`** in permissions and actions, as it is in a transition. A
model without `roles` registers none and is not checked. `system` needs no entry: the host is `system` when it runs a
timer or a schedule.

**5. The shipped examples and starters have no open operation,** and a test holds them to it.

## Consequences

- What a server decides does not change. The same model answers the same requests as before, if it still compiles.
- A model that is refused now had a permission without effect. The report names the operation or the field.
- `verify` may fail in a pipeline that was green, on a role that was never registered. Add it to `roles`.
- A model that means an operation to be public keeps the warning, because the language has no way to write "everyone".
  Closing what is not declared, with such a word to open it, would be a decision of its own.
