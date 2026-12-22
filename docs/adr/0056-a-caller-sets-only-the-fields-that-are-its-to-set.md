# ADR-0056: A Caller Sets Only the Fields That Are Its to Set

- **Date:** 2026-12-22
- **Status:** Accepted
- **Deciders:** The Kerangka Authors
- **Project:** kerangka

## Context

A create or an update carries a JSON object from outside. The engine checked the value of each
declared field and then stored every property the object held. A property name is input as much as
its value is, and nothing decided whose it was to set:

- `PUT {"status": "approved"}` moved a workflow without a transition, so neither its roles nor its
  guard were asked. A create could start a record in any state.
- `PUT {"tenantId": "B"}` moved a record to another tenant on the Node server.
- An undeclared property reached the store. The SQLite and PostgreSQL adapters wrote names into
  statements as they came, so a query parameter or a body key could change the statement, and on
  SQLite an undeclared property added a column.

The same gap was open before any rule of the model was asked. The Node server replayed an
idempotent response by key alone, so another tenant could read it. Its change stream answered a
caller with no permission to read the entity. A request body had no size limit.

## Decision

**The engine decides, property by property, what a caller may write, and a store never builds a
statement from a name it does not know.**

`engine.acceptWrite` runs before validation wherever the TypeScript servers take a record: the REST
routes of the Node server and the Hono adapter, and MCP. The reference server of the Go SDK makes
the same decision with `AcceptWrite` of its own engine.

| Property | On a create | On an update |
|---|---|---|
| Declared field | Written | Written |
| Same value as the stored record | - | Dropped, so a client may send back what it read |
| Workflow state | Only a starting state | Refused, `READ_ONLY_FIELD`: run the transition |
| Tenant | The request's; another is `403 PERMISSION_DENIED` | The same |
| Key | Written | Refused, `READ_ONLY_FIELD` |
| Kept by the store or a trait (`version`, `createdBy`, ...) | Ignored | Ignored |
| Anything else | Refused, `UNKNOWN_FIELD` | Refused, `UNKNOWN_FIELD` |

- A state or an unknown field is refused, not ignored. A caller that asked for an approval must not
  be told that it succeeded, and a misspelt field must not be lost in silence.
- A tenant-scoped entity needs a tenant to be written: without one the answer is
  `403 TENANT_REQUIRED`.
- An adapter resolves a property to a column through the model (`columnOf`) and quotes every
  identifier (`sqlIdentifier`). A name that is neither declared nor an ordinary identifier throws
  `UnknownFieldError`, which a server answers with `400 UNKNOWN_FIELD`. This holds without the
  engine in front, because a store is a public API.
- An idempotency key belongs to the caller that used it: the application, tenant, actor and roles.
  A retry of the same request replays; another request under the same key is a conflict.
- The change stream needs the permission to read, and applies the tenant and the read filter to
  each event.
- A request body is limited to 1 MiB unless `maxBodyBytes` says otherwise (`413
  PAYLOAD_TOO_LARGE`). In Go it is `Server.MaxBodyBytes`.
- The Go server scopes by tenant through the `tenantID` its store port already carries, and checks
  the store: a record that does not hold the caller's tenant is not found, and a list that holds one
  fails. A store that ignores the tenant therefore fails closed.
- The Go server ignores a value sent for a computed field. Its engine does not compute every
  expression, and the caller's value must not pass for the model's.

## Consequences

- A client that wrote a workflow state or an undeclared field directly now gets `422`. It was
  bypassing the model; it has to run the transition or declare the field.
- An integration that needs to import records in a later state writes through the store, not
  through the API of the application.
- The list of properties a store keeps exists twice, in `@kerangka/engine-ts` and
  `@kerangka/compiler`, because the engine depends on neither the compiler nor a store. A test
  asserts that they are equal.

## Alternatives Considered

| Alternative | Why Rejected |
|---|---|
| Drop what a caller cannot set and answer `200` | An approval that did not happen would look as if it did. |
| Check in each server | It was missing from one server or the other for every case above. |
| Quote identifiers and stop there | It closes the injection and leaves the workflow and the tenant open. |

## Verification

`packages/server/test/write-boundary.test.ts` runs the same cases against the Node server, the Hono
adapter and MCP. `field-names.test.ts` in both SQL adapters sends statements as names, and the
PostgreSQL integration suite repeats them against a real server. `request-safety.test.ts` in the
server and the Hono adapter covers idempotency, the change stream and body limits.
`write_boundary_test.go` and `request_safety_test.go` in `sdk/go/pkg/server` repeat the cases that
apply to the Go server, with a store that ignores the tenant and one that fails.
