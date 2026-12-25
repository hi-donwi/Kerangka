# ADR-0077: A Missing Attribute of the Actor Grants Nothing

- **Date:** 2026-12-25
- **Status:** Accepted
- **Deciders:** The Kerangka Authors
- **Project:** kerangka

## Context

In K1 a missing value equals another missing value. For `"update": { "member": "team == actor.team" }` this means that
an actor without a team may change every record without a team. A guard, `"when": "ownerId == actor.id"`, let a caller
without an id through for a record without an owner. Nobody writes either to say that.

Lists have not worked this way since ADR-0072, and neither do the conditions of a field (ADR-0076).

## Decision

**1. In a condition of `permissions`, and in the `when` of an action or a transition, an attribute that the actor lacks
equals nothing.** The record may lack the value too.

**2. The compiler writes it out.** `team == actor.team` becomes `team == actor.team && actor.team != null`. The engines
evaluate K1 as before, and none needs a rule of its own.

**3. It only ever refuses more.** A comparison under a `!` stays as it is: `!(ownerId == actor.id)` refuses an actor
without an id for a record without an owner, and with the addition it would let them through.

**4. A literal is compared as before.** `actor.team == null` asks whether the actor has a team, and `ownerId == null`
whether the record has an owner.

## Alternatives

- **Change `==` in K1.** Rules and computed fields rely on it to compare two values that are both missing.
- **Have `verify` warn.** Every model with such a condition would need the same addition by hand.
- **Leave guards alone.** They are about the state of a record more often than about who asks. Where one does compare
  with the actor, it means the same as in `permissions`.

## Consequences

- An actor who was let through only because both values were missing is refused.
- A compiled model of an earlier version keeps its meaning until it is compiled again.
- The `when` of a policy stays as it is. The host runs a policy, and no caller asks for it.
- `kerangka access` and `kerangka diff` show the condition with the addition. The model and its form in Studio keep it
  as it was written.
