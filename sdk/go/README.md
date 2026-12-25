# Kerangka Go SDK

Specification Version: 0.1
Status: Scaffolding / Draft
License: Apache-2.0

## Overview

The Kerangka Go SDK provides high-performance, idiomatic Go bindings for executing Kerangka models, implementing runtime ports (`Store`, `Bus`, `Cache`), and running pure state transitions.

## Packages

- `pkg/kir`: Intermediate Representation document loader.
- `pkg/ports`: Standard runtime port interfaces for persistence, caching, and event buses.
- `pkg/engine`: Pure in-memory reference execution engine without direct I/O dependencies.
- `pkg/server`: Standard `net/http` REST adapter and server handler with RFC 9457 error support.

## What this engine does not do yet

The expression evaluator covers the comparisons and boolean connectives a guard or a rule is
written in (`==`, `!=`, `<`, `<=`, `>`, `>=`, `&&`, `||`, `!`, and field binds), and the functions
`abs`, `round`, `ceil`, `floor`, `min`, `max`, `lower`, `upper`, `trim`, `len`, `contains`,
`startsWith`, `concat`, `coalesce`, `in` and `isSet`. In a default and in what a transition sets it
also knows `now()` and `today()`. Anything outside that subset, such as arithmetic, is refused rather
than skipped, because skipping would grant what the model forbids (ADR-0008, ADR-0044):

| Model declares | This SDK |
|---|---|
| The type, `min`, `max` and format of a field, also inside an embedded entity | Checked on every create and update, with the codes of the reference engine: `TYPE_MISMATCH`, `INVALID_FORMAT`, `INVALID_DECIMAL`, `INVALID_ENUM_VALUE`, `MIN_CONSTRAINT`, `MAX_CONSTRAINT` (422, ADR-0054). A field of a value type must hold an object, whose own fields are not checked |
| A `unique` field | A second record with its value answers `409 NOT_UNIQUE`, from the store (see below) |
| A default that is an expression | `now()` and `today()` are evaluated, and `actor.*` for a `system` field. Any other is `DEFAULT_UNSUPPORTED`; the server answers 501 to a write that leaves the field out |
| A transition guard in the comparison subset | Evaluated with the record and the actor. False is `GUARD_FAILED` (422), not a skipped check. `Transition` takes the roles of the actor alone; a guard that reads `actor.id` or another attribute needs `TransitionAs` |
| A transition guard outside that subset (`today()`, `sum`, arithmetic, `input.reason`, a computed field this SDK leaves empty), or one that is source text because the model was not compiled | `GUARD_UNSUPPORTED`; the server answers 501 |
| `set` and `emit` in the `then` of a transition, and its `emit` list | Run. `today()` is the day in the `meta.timezone` of the application. A value is resolved by the cell rule (`spec/semantics/cells.md`): `title` is the field, `'title'` and `sent` are text |
| Any other statement in `then` (`if`, `append`, `remove`, `create`, `transition`, `call`, `fail`, `timer`, `after`), or a value outside that subset (arithmetic, `addDays`, `actor.id`, `input.reason`, a decision table) | `STATEMENT_UNSUPPORTED`; the server answers 501, and stores nothing. A statement that is not of the vocabulary is `STATEMENT_UNKNOWN` (422) |
| A rule or an invariant in that subset | Evaluated on every create and update, invariants on every transition too. A record that breaks one answers 422 with `RULE_FAILED` or `INVARIANT_FAILED`; a value the check cannot be evaluated on, such as text for a number, is `RULE_EVALUATION_ERROR` or `INVARIANT_EVALUATION_ERROR` |
| A rule with `versions` | The version of the record's `effectiveDate`, or of today without one. A date that no version covers is refused (`EFFECTIVE_VERSION_GAP` and the codes beside it) |
| A rule or an invariant outside that subset, or one that reads a computed field this SDK leaves empty | `RULE_UNSUPPORTED` or `INVARIANT_UNSUPPORTED`; the server answers 501 to every write it applies to, and stores nothing |
| A role-map permission with a condition (`"billing": "status == 'draft'"`) | 501 for that caller from the server. `CanOperate` decides it when it is given the record; roles mapped to `true` and role lists are enforced |
| `permissions` of a field | Applied. An answer leaves out what its caller may not read, and a write that sets what its caller may not set is 403 with the field in `errors`. `CanUseField`, `HiddenFields` and `VisibleRecord` decide it for a host of your own, and `AcceptWrite` takes the actor in `WriteContext`. A condition outside the subset grants nothing |
| An action called `create`, `update` or `delete` | Its roles hold for the routes that write, and in `CanOperate` (ADR-0064). The rest of it is not run: a `when`, and for a create also `run`, `do`, `then` and `emit`, answer 501. `UnsupportedAction` names it |
| A `readFilter`, and a condition for `read` in a role map | Applied. A list answers with the first 100 records that the caller may read and with their number; the server reads all pages of the store for it. A record outside the filter is 403. `AuthorizeRead` and `EvalFilter` apply it to records you hold |
| A computed field with an expression it does not compute | Left empty; a value the caller sends for it is ignored |

Run models that need the rest through the reference engine (`kerangka serve`) until it lands.

## Tenants and custom stores

A tenant-scoped entity is served only in the tenant of `X-Tenant-ID`; without one the answer is
`403 TENANT_REQUIRED`. A custom `ports.StorePort` receives that tenant with every call and must keep
tenants apart. The server checks it: a record that does not carry the caller's tenant is not served.
Return `ports.ErrNotFound` and `ports.ErrNotUnique` where they apply; any other error is logged and
answered as `500` without its text.

A custom store also keeps the `unique` fields of the model, because only the store can check and
write without another request in between. Return `&ports.NotUniqueError{Field: "email"}` from
`Create` and `Update` when another record has the value, of the same tenant in a model with
`multitenancy`; the server answers it with `409 NOT_UNIQUE` and the field. Any number of records may have
no value. In a SQL store that is a unique index, over the tenant and the field, and its violation.

## Keys

The key an entity declares, such as `"key": "sku"`, is the address of its records and is unique:
`GET /api/Product/A1` answers the product whose `sku` is `A1`, and a second one answers
`409 NOT_UNIQUE`. A key is text or a number, and a missing one is generated, of the type the model
declares: a number for an `int`, a random UUID for a `uuid`, and otherwise a text such as `rec-1`.

- `server.New` tells a `*server.MemoryStore` which keys and `unique` fields the model declares. A
  host that wraps the store in its own makes it with `server.NewMemoryStoreFor(doc)`;
  `server.NewMemoryStore()` alone knows only `id`.
- A custom `ports.StorePort` is given the value of the declared key as `id` in `Get`, `Update` and
  `Delete`. Look the record up by that property, and return `ports.ErrNotUnique` from `Create` when
  a record already has it.

## Usage

```go
package main

import (
    "fmt"
    "github.com/hi-donwi/kerangka/sdk/go/pkg/kir"
    "github.com/hi-donwi/kerangka/sdk/go/pkg/engine"
)

func main() {
    doc, err := kir.LoadFile("app.kir.json")
    if err != nil {
        panic(err)
    }

    eng := engine.New(doc)
    fmt.Println("Loaded Kerangka app:", doc.App)
}
```
