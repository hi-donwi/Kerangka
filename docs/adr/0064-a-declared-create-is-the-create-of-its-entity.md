# ADR-0064: A Declared `create` Is the Create of Its Entity

- **Date:** 2026-12-24
- **Status:** Accepted
- **Deciders:** The Kerangka Authors
- **Project:** kerangka
- **Amends:** ADR-0044, ADR-0063

## Context

Every entity has a `create`, an `update` and a `delete`, and `permissions` say who may do them. A model can also declare
an action by one of these names, with `roles`, a guard and statements. In the `commerce` example `Invoice.create` is for
`system`: a policy makes the invoice of an order, and nobody else does.

The two did not know of each other. A policy or a schedule ran the action, while `POST /api/invoice` read `permissions`
only, found nothing about `create`, and made an invoice for anyone. `kerangka verify` had no complaint.

A `create` statement was the other half. The engine hands the new record to its host as a `persist` effect, and neither
`KerangkaServer` nor the Hono adapter stored it. The action answered 200, and the record was gone.

## Decision

**1. An action called `create`, `update` or `delete` is that operation, by whichever way it is asked for.** Its roles are
part of `canOperate`, in every engine: who may do it is in `permissions` and in the roles of the action, where the model
names them. An action called `read` is one like any other, and so is a transition by one of these names.

**2. Every create runs the declared `create` whole:** its roles, its guard on the record with the defaults, its
statements and its events. This holds for `POST`, for the MCP tool, for a schedule and for a policy. An input that is no
field is for the statements only, and OpenAPI, the MCP tool and GraphQL describe it with the fields.
`Engine.newRecord` is the one place that decides it.

**3. `PUT` and `DELETE` hold the guard of a declared `update` and `delete`.** `Engine.canChange` answers it. Their
statements run where the action itself is asked for, as before: a `PUT` says what to store, and a statement that set
something else would contradict it. The `delete` asked for by its name, by a route, a tool, a timer, a schedule or a
policy, runs whole and then deletes the record, if `permissions.delete` lets the caller. One whose statements change the
record itself is the model's own way to retire it, such as a mark, and the record stays. `Engine.deletesRecord` tells
the two apart.

**4. What a `create` statement makes is stored with the change of the run, in one transaction.** A record that is refused
takes the change with it. `Engine.createdRecords` names the records to store.

**5. Such a record belongs to the tenant of the run, and has its defaults.** The engine puts both on it before it
validates the record. One that names another tenant is refused, and so is one of a tenant from a run that has none.

**6. The statement does not ask who may create the record by hand.** Who may run the action decides, as for the fields it
sets. It does not run the `create` that the other entity declares, either: it says itself what to store, and two
entities that make each other would not end.

**7. A host that runs no actions refuses what it cannot do.** The Go server holds the roles, and answers 501 to a create
whose action has a guard, statements or events, and to an update or a delete whose action has a guard (ADR-0044).

## Consequences

- A model with such an action gets stricter. A caller that was let in by `permissions` alone, or by their absence, needs
  a role of the action too, and a policy that runs one needs `system` in `permissions.create`, where there are any.
- `POST` answers with what the statements of the action made of the input.
- A run of a `delete` that changes nothing of its record answers with the record as it was, and it is gone. Before, it
  answered with success and the record stayed, also for a schedule that was there to delete it.
- An action with a `create` statement can answer 409 or 422 where it answered 200 and stored nothing.
- Whoever watches an entity is told of a record that an action made of it.
- `kerangka verify` and Studio read the roles, so a form for a role that may not send it is pointed out.
- A host that keeps its own store, behind the sidecar or the Rust crate, goes on to store each `persist` effect itself.
  The record of the run is the last one.

## Alternatives Considered

| Alternative | Why Rejected |
|---|---|
| Refuse `roles` on an action called `create`, and point to `permissions` | The examples and templates have it, and the guard and the statements would still be skipped. |
| Hold the roles only, and leave the statements to schedules and policies | One declaration would make two different records, by who asks. |
| Run the statements of a declared `update` on `PUT` | The body and the statements can set the same field, and no rule says which one counts. |
| Store what a `create` statement makes after the answer, as a job | The key and the uniqueness of the record are known only then, when the change is stored already. |
