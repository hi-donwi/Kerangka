# ADR-0073: An Answer Holds What Its Caller May Read

- **Date:** 2026-12-25
- **Status:** Accepted
- **Deciders:** The Kerangka Authors
- **Project:** kerangka

## Context

A model may let a caller change a record that they may not read. A visitor sends in a tip that only its handler reads. A
clerk forwards a case to another team and has no more to do with it.

The answer to a create, an update, an action and a transition is the record as it is stored. It has what the server and
the rules of the model added, and after an update also the fields that the caller did not send. The operation decided who
may run it. Nothing decided who may see what it answers.

## Decision

**1. The answer to a change is decided like a `GET` of the record as it then is:** by `permissions.read`, its condition,
the read filter and the tenant.

**2. A caller who may not read the record gets its key, and nothing else of it.** The events in the answer to an action
or a transition come without `data`, which is made of the record.

**3. The change itself is decided as before.** It succeeds with the same status. Who may change what they may not read is
for the model to say, and refusing it would take that away.

This holds for the REST routes and the MCP tools of the Node server, the Hono adapter and the Go server.

## Alternatives

- **Refuse the change.** A mailbox that anyone may write to and few may read could not be modelled.
- **Answer `204` without a body.** The caller could not tell what key the record was given.
- **Decide by the record before the change.** Whoever hands a record over would still see it once. It is a second rule
  beside the one for `GET`, and says nothing about a create.

## Consequences

- An update that moves a record out of the read filter, such as one that archives it under `archived == false`, answers
  with the key alone. A client that shows the answer has to expect that where its caller may lose sight of the record.
- The OpenAPI document says it at each operation where it can happen.
- An engine still returns the whole record to its host. A host that is not one of these three decides what it answers.
