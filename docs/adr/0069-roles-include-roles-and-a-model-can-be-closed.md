# ADR-0069: Roles Include Roles, and a Model Can Be Closed

- **Date:** 2026-12-25
- **Status:** Accepted
- **Deciders:** The Kerangka Authors
- **Project:** kerangka
- **Amends:** ADR-0011, ADR-0044, ADR-0068

## Context

A model could say who may do what in one way: the roles, written at each operation. Three things followed from that.

- **An operation that nobody mentions is open** (ADR-0044). `verify` warns of it (ADR-0068), and the next entity that
  somebody adds is open again until it is read.
- **An operation that is meant to be public looks like a forgotten one.** ADR-0068 left this open: the warning stays,
  because the language has no way to write "everyone".
- **A manager who may do all that a clerk may is written at each operation.** The one that is forgotten shows up as a
  refusal in production, and `"roles": ["clerk", "manager", "admin"]` says nothing about why.

## Decision

**1. `"access": "closed"` at the root closes what the model does not mention.** Nobody may create, read, update or delete
a record of an entity that says nothing about it, and nobody may run an action or a transition without `roles`. The
default is `open`, as before. An embedded entity has no operations of its own and is left alone.

A read filter does not open `read` in a closed model. It says which records, and `permissions.read` says who. An action
called `create`, `update` or `delete` and the permission of that name are one operation (ADR-0064), so either answers for
both. A condition on the record is the exception: a list of roles cannot hold it, so the action names its roles itself.

**2. `"everyone"` opens.** It takes the place of a list of roles, in `permissions` and in the `roles` of an action or a
transition. It means any caller, with or without a role, in an open model and in a closed one, and `verify` does not warn
of it. It is no role: a model cannot declare it, or put it among others.

**3. `roles` may be a map, in which a role `includes` others:**

```json
"roles": {
  "clerk": { "description": "Prepares invoices" },
  "manager": { "includes": ["clerk"] }
}
```

A manager has each grant of a clerk, in `permissions`, in `roles` and in `navigation`, at any depth. In a map of grants a
condition of its own and the included ones are joined with "or", `true` beats them, and `false` denies what would be
included. A circle is an error, and so is a role that is not declared.

**4. The compiler writes all of it out.** The IR holds lists and maps of roles, as it did, so the engines in TypeScript,
Go, Rust, Python and Dart decide as before, and a compiled model runs on an engine of 0.9.0. For those who read the IR it
also keeps `roleDefinitions`, `access` and `everyone`, which no engine needs.

**5. Including gives the grants of a role, and not its name.** An actor with the role `manager` has
`actor.roles == ["manager"]`. A condition that asks whether `actor.roles` contains `clerk` does not hold for them, and
`verify` warns of it (`PERMISSION_INCLUDED_ROLE_MISSED`).

**6. A named set of permissions is a trait** that has only `permissions` (ADR-0065). It needs no construct of its own.

## Consequences

- A model that uses none of this compiles to the IR it had.
- Closing a model shows what was open: `verify` names each action and transition that nobody can run.
- Who may do an operation is found by reading the operation and `roles`. `kerangka expand` prints it written out.
- An engine cannot tell an included role from a named one. A refusal lists every role that would do.

## Alternatives considered

| Option | Why not |
|---|---|
| Resolve included roles in each engine | Five implementations of one rule, and a compiled model that an older engine reads as less than it grants |
| Give an actor the names of the included roles | The host makes the actor, and the engine would change who the caller says they are |
| Close every model by default | It closes the endpoints of each model that exists. It can come with a new major version |
| `"*"` for everyone | It reads as a pattern, and the language has none |
| A construct for named permission sets | A trait does it, with its rules for collisions and `exclude` |
