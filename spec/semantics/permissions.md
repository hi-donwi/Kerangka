# Kerangka Semantics: Access

- **Specification Version:** 0.1
- **Status:** Draft

## 1. Overview

A model says who may do what. The engine decides it, and a server asks the engine before it answers. This document gathers
what ADR-0040, ADR-0044, ADR-0056, ADR-0064, ADR-0068, ADR-0069, ADR-0072, ADR-0073, ADR-0076 and
ADR-0077 decide.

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

## 5. Fields

`permissions` of a field narrows what its entity allows:

```json
"salary": {
  "type": "decimal(12,2)",
  "permissions": { "read": { "hr": true, "clerk": "ownerId == actor.id" }, "create": ["hr"], "update": ["hr"] }
}
```

The grants are those of section 4, for `read`, `create` and `update`. An operation that a field says nothing about is up
to the entity, also in a closed model, and `"everyone"` says so in words. Included roles count as they do for an entity.

- **Reading.** Whoever may read the record and not the field gets the record without it. It is left out, and not
  answered as `null`: an answer without a field says nothing of what is stored.
- **Asking.** A request that filters or sorts by a field is refused when its caller may not read the field of every
  record, and a search does not look in it. What a named query does with a field is the author's decision, and its answer
  is filtered as any other.
- **Setting.** A create or an update that has a value for a field that its caller may not set is refused as a whole with
  `PERMISSION_DENIED`, and `errors` names the field. A caller who sends back the value that they read sets nothing. One
  who may not read the field is refused with any value: accepting the right one would confirm a guess.
- **Running.** What an action or a transition sets is decided by who may run it. The permissions of the fields hold for
  what its caller reads of the answer: the events come without `data` for a caller who may not read every field.

A field that identifies its record, which is the key, `id`, `version` and the tenant, and a field of an embedded entity
or an object type take no permissions. What nobody sets takes none for `create` and `update`: a computed field, a
`system` field, and the state of a workflow (`PERMISSION_FIELD_INVALID`). The permissions of a field that holds a list or
an object are about the whole of it.

A rule, a guard and a computed field read the record as it is stored, with every field. `verify` warns of a computed
field that reads a restricted one and does not say who may read it (`PERMISSION_FIELD_DERIVED`), and of a field that
restricts `read` and not who may set it (`PERMISSION_FIELD_SET_UNREAD`).

## 6. Conditions

A condition reads the fields of the record and the actor. The record is:

| Operation | Record |
|---|---|
| `create` | The one to be stored |
| `read`, `update`, `delete` | The stored one, before the change |

An engine that is asked without a record answers `PERMISSION_NEEDS_RECORD`.

An attribute that the actor lacks equals nothing: `team == actor.team` grants nothing to an actor without a team, also on
a record without one. A `null` that the condition writes is compared as K1 does, and so is a comparison under a `!`,
which refuses such an actor there. The `when` of an action or a transition follows the same rule.

A list has the records that the conditions for `read` let the actor read. That holds when each condition of the entity is
in the language of a list (`expressions.md`, section 4), and that section also decides what a missing value equals, in a
list and for one record. Otherwise the conditions hold for one record, a role that has one cannot list, and `verify`
warns (`PERMISSION_READ_NOT_LISTED`).

## 7. Read filter

`readFilter` says which records an actor may read. A store applies it to lists, queries and streams, and a server to a
single record, which it refuses outside of it. It adds to `permissions.read` and never opens it. It holds for every role,
and may ask for one: `contains(actor.roles, 'admin') || ownerId == actor.id`.

## 8. Closed models

With `"access": "closed"`:

- `create`, `read`, `update` and `delete` that an entity says nothing about are `[]`. Its read filter does not count.
- An action or a transition without `roles` has `[]`.
- An action called `create`, `update` or `delete` answers for `permissions`, and the other way round. If the permission
  has a condition, the action has to name its roles.
- An embedded entity has no operations, and nothing changes for it.
- A field without permissions is still up to its entity.

## 9. In the compiled model

The compiler writes all of this out, for an entity and for a field. An engine reads `permissions`, `roles` and
`readFilter`, and nothing else:

| Written | Compiled |
|---|---|
| `includes` | Each including role is added to the lists and maps that name an included one |
| Several conditions for one role | One condition, `(a) \|\| (b)` |
| `false` for a role that includes others | `false`. It wins over what is included |
| Conditions for `read` that a list can evaluate | A part of `readFilter`. The roles have `true`, and `readConditions` keeps the conditions |
| `actor.x` compared with `==` in a condition or in `when`, not under a `!` | `… && actor.x != null` is added, so that a missing attribute grants nothing |
| `"everyone"` in `permissions` | The operation is left out, and listed in `everyone` of the entity or the field |
| `"everyone"` as `roles` | `roles` is left out, and `everyone` is `true` |
| `"access": "closed"` | `[]` where nothing is said, and `"access": "closed"` at the root |

`roleDefinitions`, `access`, `everyone` and `readConditions` are for tools that show the model. An engine that ignores them
decides the same.

## 10. Refusals

| Code | When |
|---|---|
| `PERMISSION_DENIED` | The actor may not do it, or not on this record, or not to this field |
| `PERMISSION_NEEDS_RECORD` | Only a condition could grant it, and no record was given |
| `TENANT_REQUIRED` | The entity belongs to a tenant, and the request has none |

`errors.md` lists the codes that refuse a model, and those of `kerangka verify`. The cases are in the suites `access`,
`field-access`, `operations` and `workflow-transitions`.
