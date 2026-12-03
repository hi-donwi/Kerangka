# ADR-0053: The Automations Canvas Is a Read-Only Projection of What the Engine Runs

- **Status:** Accepted
- **Date:** 2026-12-03

## Context

Kerangka Studio is a canvas console over the source bundle (ADR-0049). Its last planned
canvas, Automations, draws what the application does without a person: the work a
schedule or a timer starts, the events an operation emits, the policies that react to
those events, and the connectors an operation calls.

Workflow tools usually make that picture the program: each node stores its own trigger,
condition, and step, and a runner executes the graph. In Kerangka every part of it already
has an owner in the model, and the engine runs it:

- A schedule is `schedules` at the root or on an entity: a `cron` expression and the
  operation it runs (ADR-0015).
- A timer is a transition with `after` or `timer`. The engine sets it when a record enters
  the transition's `from` state and cancels it when the record leaves.
- An operation is a workflow transition, an action, or a create, update, or delete.
- An event is declared under `events` and emitted by an operation's `emit` list or an
  `emit` statement in its `then` or `do` block (ADR-0023, ADR-0035).
- A policy is `policies`: the event it listens `on`, an optional `when`, and the operation
  it `run`s with input bound from the event.
- A connector is an allowlisted extension under `extensions`, called by a `call` statement
  (ADR-0016).

A canvas file that stored its own nodes would be a second program, the alternative
ADR-0050 and ADR-0052 refused for journeys and flow conditions.

## Decision

The Automations canvas is a **read-only projection** of those keys. It stores nothing but
card positions in the editor layout, and it proposes no draft operation in this phase.

1. The inspection worker reads `Inspection.automations` from the authored entry document,
   JSON or YAML, with a source pointer for each item. It reads the keys the engine reads and
   evaluates no expression; `when`, `target`, and bound input stay as authored text. Each
   list is bounded so a large model keeps the inspection small.
2. The canvas draws six kinds of card (schedule, timer, operation, event, policy,
   connector) and five kinds of link: a schedule or timer runs or fires an operation, an
   operation emits an event or calls a connector, and a policy reacts to an event and runs
   an operation. A policy's `on` selects events as the engine matches them: `*`, a prefix
   ending in `*`, the exact name, or a name qualified by its context.
3. Cards are placed by the longest path from a starting card. A loop (a policy that runs an
   operation emitting the event it reacts to) is drawn, and the link that closes it does not
   move cards further right.
4. The canvas names what it cannot connect: a run target the model does not have, a policy
   no event matches, and a connector called but not declared are warnings. An event no
   policy reacts to, an event no operation emits, and a connector no operation calls are
   noted, because another context or the outbox may still use them.
5. The canvas never runs a schedule, a timer, a policy, or a connector. The API flow canvas's
   test runner stays the only place Studio asks the engine to run anything.

## Alternatives

| Alternative | Reason not selected |
|---|---|
| A workflow graph stored by Studio and executed by a Studio runner | A second engine and a second program; the copies could disagree (ADR-0049, ADR-0050) |
| Read automations from the compiled IR | The IR drops source positions, and Studio refuses multi-context bundles, so the entry document already is the whole model |
| Edit automations on the canvas now | Each edit needs its own bounded draft operation and validation; drawing first lets authors check the picture against the source before it becomes writable |
| Run a dry run of each policy on synthetic events | Needs the engine's reaction loop and an event store in the worker; out of scope for a projection |

## Consequences

### Positive

- The canvas cannot disagree with what runs: every card is a key the engine reads.
- Unconnected automations become visible before deployment, beside the compiler's own
  `POLICY_UNKNOWN_ACTION` and `EVENT_ORPHAN_LISTENER` checks.

### Negative

- Authors still edit events, policies, schedules, timers, and connectors in source.
- Workflow tasks with an overdue escalation, decision tables, and multi-context event flows
  are not drawn yet.

### Neutral

- The engine, the compiler, and the model document shape are unchanged.
- `Inspection` gains an `automations` field; the console is its only reader.

## Follow-up

- Draft operations to add a policy, a schedule, and a timer on a transition, each validated
  by the host and checked by the compiler like the other canvas edits.
- Draw task overdue escalations, and policies across contexts once Studio opens
  multi-context bundles.
