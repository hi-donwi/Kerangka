# ADR-0070: `PATCH` Is a JSON Merge Patch

- **Date:** 2026-12-25
- **Status:** Accepted
- **Deciders:** The Kerangka Authors
- **Project:** kerangka

## Context

`PUT /api/{entity}/{id}` merges at the top level: a property that is left out keeps its value. A value of an object type
is replaced as a whole, so a caller that changes one member has to send the others back. PLAN.md names
`PATCH /invoices/{id}` among the contracts, and no host had it.

## Decision

**1. `PATCH /api/{entity}/{id}` takes a JSON Merge Patch (RFC 7396),** as `application/merge-patch+json` or
`application/json`. A property that is left out keeps its value. `null` removes the value. An object is merged member by
member, at every depth. A list, and any other value, replaces what was there.

**2. A patch is a `PUT` of what it makes of the stored record.** Each property the patch names is written with its whole
new value, on the same path as `PUT`: the `update` permission decided on the stored record, the guard, the tenant, the
fields a caller may not set, the validation of the merged record, and the answers of that server. A guard of a declared
`update` action sees the new values, not the patch.

**3. A removed property is stored as `null`.** A store changes the properties it is given and drops none. A field that
must have a value refuses `null` as an invalid input. A default of the field is not applied again, while a default of a
member of a named type is filled in, as on every read of such a value (ADR-0066).

**4. `PUT` does not change.**

**5. A method that an entity path has no route for answers 405 with `Allow`.**

## Consequences

- `null` cannot be a value that a patch sets inside a `json` field, as RFC 7396 says. `PUT` can set it.
- A client that asked for a missing method and was answered 404 is now answered 405.
- JSON Patch (RFC 6902) is not taken: its body is an array, which is refused.
