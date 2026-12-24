# ADR-0063: A Policy Reacts through the Job Queue

- **Date:** 2026-12-24
- **Status:** Accepted
- **Deciders:** The Kerangka Authors
- **Project:** kerangka
- **Amends:** ADR-0010, ADR-0061

## Context

`policies` say what an event sets off: when `OrderPlaced` happens, run `Invoice.create`. ADR-0010 has every change
of a second aggregate go that way. The engine names what an event sets off (`Engine.react`), and the sidecar
runs it when its host sends `handle`. `KerangkaServer` did neither, so under `kerangka serve` an order was placed and
no invoice followed, without a word.

An operation of a job also needs a record that is there, and a declared `create` has none yet. A schedule or a
policy that ran one did nothing.

## Decision

**1. A server that runs what is due has its policies react.** `enablePolicies` follows `enableSchedulerRunner`, which
`kerangka serve` and `kerangka dev` have. It is set by itself where the two are apart: `true` on a server that
leaves the jobs to another one with the same store, `false` where the host takes the events and reacts to
them. A server that does neither says so when its model has policies.

**2. A reaction is a job, stored with the change that sets it off.** Both are one transaction: a change is
not stored without its reactions, and nothing reacts to a change that was not. The job is claimed, and tried again
after a failure, as a timer is (ADR-0059). The request does not wait for it.

**3. An event runs a policy once.** The id of the job follows from the event and the policy, and an id that is taken
is not added again.

**4. Every run counts:** an action, a transition, an MCP call, a timer, a schedule and a reaction. After 16 reactions
that led to each other the next one is not made, because the policies may go round in a circle.

**5. A declared `create` makes the record.** It starts with the input and the defaults, and the statements of
the action do the rest. An input that is no field is for the statements only. The record is held to the rules of any
other new one. Its key is the one in the input, or it follows from the event, so that a second try makes no second
record. This holds for a schedule as well, and since ADR-0064 for every other create.

**6. A reaction runs as `system`, in the tenant of the run that emitted the event.** Where that has none, no
record that belongs to a tenant is touched.

**7. A reaction that does nothing is logged, with the policy and the event:** what the model refuses, a guard that
does not hold, a record that is not there, a `target` that names none. It is not tried again. A schedule is silent
about a guard, because it tries every record. An event happens once.

## Consequences

- An embedded server with `enableSchedulerRunner` starts to react. A host that did so itself, from the outbox of the
  session, sets `enablePolicies: false`, or each event is answered twice.
- A reaction happens within a poll of the runner, a second by default, and the reactions of one event in any order.
- The transaction holds where the scheduler keeps its jobs in the store, which is the default. With another scheduler
  a server that stops between the two can leave a job for a change that is not stored.
- A server that stops after an operation and before its job is marked runs the job again. A `create` finds its
  record, and a transition its state. An action that must not happen twice says so in its `when`.
- `kerangka verify` warns about a policy without a `target` that runs something on an existing record.
- The Hono adapter has no policies react, as it runs no timers. Its host calls `Engine.react` for the events that
  it publishes.

## Alternatives Considered

| Alternative | Why Rejected |
|---|---|
| Run the reactions before the request is answered | The caller waits for work that is not its own, and a stop in between loses it. |
| React to the events in the session's outbox | The outbox is optional, and a second store: a stop between the two loses the event (ADR-0037). |
| Have every server react, whatever its options | One that runs no jobs would fill the store with some that nobody takes. |
| Refuse to compile a policy without a `target` | A host of the sidecar runs such a policy on the record in its input. |
