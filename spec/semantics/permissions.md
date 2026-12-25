# Kerangka Semantics: Access

- **Specification Version:** 0.1
- **Status:** Draft

## 1. Overview

A model says who may do what. The engine decides it, and a server asks the engine before it answers. This document gathers
what ADR-0040, ADR-0044, ADR-0056, ADR-0064, ADR-0068, ADR-0069, ADR-0072 and ADR-0073 decide.

Every check fails closed (ADR-0008): a condition that is `false`, `null` or no truth value, or that cannot be evaluated,
grants nothing.

## 2. The caller

An actor has an `id`, a list of `roles`, and a `tenantId` where the application has tenants. It may have more, which a
condition reads as `actor.<name>`. The host makes the actor from its own authentication. An engine trusts it.

A request without an actor has no role. The host itself is an actor with the role `system` when it runs a timer, a
schedule or a policy. `system` needs no declaration.

## 3. Roles

`roles` lists the roles of the application, or maps each to its definition:

```json
"roles": {
  "clerk": { "description": "Prepares invoices" },
  "manager": { "includes": ["clerk"] }
}
```

- A role has every grant of the roles it includes, and of those that they include.
- `includes` names declared roles, without a circle: `ROLE_UNKNOWN`, `ROLE_CYCLE`.
- `everyone` is no role and cannot be declared: `ROLE_RESERVED`.
- Including gives the grants, and not the name. `actor.roles` holds the roles that the host gave the actor.

## 4. Operations

`permissions` of an entity, or of a trait that it uses, decides `create`, `read`, `update` and `delete`:

| Grant | Who may |
|---|---|
| `["clerk", "manager"]` | An actor with one of these roles |
| `[]` | Nobody |
| `"everyone"` | Any caller, with or without a role |
| `{ "manager": true, "clerk": "ownerId == actor.id", "guest": false }` | Per role: always, where the condition holds, or never |
| Nothing said | Any caller, or nobody in a closed model |

An actor with several roles may do what one of them may.

The `roles` of an action or a transition decide who may run it. They take a list, an empty list or `"everyone"`, and no
conditions: that is what `when` is for.

An action called `create`, `update` or `delete` is that operation (ADR-0064). Where both the action and `permissions` say
who may, an actor needs both.

An actor may be allowed to change a record that they may not read. A server then does it, and answers with the key of the
record and nothing else of it, also in the events of the answer. What counts is the record after the change.

## 5. Conditions

A condition reads the fields of the record and the actor. The record is:

| Operation | Record |
|---|---|
| `create` | The one to be stored |
| `read`, `update`, `delete` | The stored one, before the change |

An engine that is asked without a record answers `PERMISSION_NEEDS_RECORD`.

A list has the records that the conditions for `read` let the actor read. That holds when each condition of the entity is
in the language of a list (`expressions.md`, section 4), and that section also decides what a missing value equals, in a
list and for one record. Otherwise the conditions hold for one record, a role that has one cannot list, and `verify`
warns (`PERMISSION_READ_NOT_LISTED`).

## 6. Read filter

`readFilter` says which records an actor may read. A store applies it to lists, queries and streams, and a server to a
single record, which it refuses outside of it. It adds to `permissions.read` and never opens it. It holds for every role,
and may ask for one: `contains(actor.roles, 'admin') || ownerId == actor.id`.

## 7. Closed models

With `"access": "closed"`:

- `create`, `read`, `update` and `delete` that an entity says nothing about are `[]`. Its read filter does not count.
- An action or a transition without `roles` has `[]`.
- An action called `create`, `update` or `delete` answers for `permissions`, and the other way round. If the permission
  has a condition, the action has to name its roles.
- An embedded entity has no operations, and nothing changes for it.

## 8. In the compiled model

The compiler writes all of this out. An engine reads `permissions`, `roles` and `readFilter`, and nothing else:

| Written | Compiled |
|---|---|
| `includes` | Each including role is added to the lists and maps that name an included one |
| Several conditions for one role | One condition, `(a) \|\| (b)` |
| `false` for a role that includes others | `false`. It wins over what is included |
| Conditions for `read` that a list can evaluate | A part of `readFilter`. The roles have `true`, and `readConditions` keeps the conditions |
| `"everyone"` in `permissions` | The operation is left out, and listed in `everyone` of the entity |
| `"everyone"` as `roles` | `roles` is left out, and `everyone` is `true` |
| `"access": "closed"` | `[]` where nothing is said, and `"access": "closed"` at the root |

`roleDefinitions`, `access`, `everyone` and `readConditions` are for tools that show the model. An engine that ignores them
decides the same.

## 9. Refusals

| Code | When |
|---|---|
| `PERMISSION_DENIED` | The actor may not do it, or not on this record |
| `PERMISSION_NEEDS_RECORD` | Only a condition could grant it, and no record was given |
| `TENANT_REQUIRED` | The entity belongs to a tenant, and the request has none |

`errors.md` lists the codes that refuse a model, and those of `kerangka verify`. The cases are in the suites `access`,
`operations` and `workflow-transitions`.
