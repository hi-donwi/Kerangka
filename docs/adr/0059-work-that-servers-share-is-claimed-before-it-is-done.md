# ADR-0059: Work That Servers Share Is Claimed before It Is Done

- **Date:** 2026-12-23
- **Status:** Accepted
- **Deciders:** The Kerangka Authors
- **Project:** kerangka
- **Amends:** ADR-0015, ADR-0023

## Context

Events wait in an outbox and timers in a table, both in the store, and every server polls them.
Each poll read what was not dispatched yet, did it, and marked it afterwards. Measured on PostgreSQL:

- Three servers delivered 100 events 297 times, and ran 100 due timers 300 times.
- One server with a handler slower than its poll interval called it again at every poll: ten times for
  one event.
- A handler that failed had its event marked as dispatched all the same. The event was lost.
- A failing timer was tried again at every poll, a second apart, for as long as it failed.

ADR-0042 already leases the events of a session store. The outbox and the timers of the store need the
same.

## Decision

**1. A server takes work before it does it.** `claimOutbox` and `claimDueTimers` hand out rows that are
not dispatched and that nobody holds, and write down who took them and until when, in one statement.
PostgreSQL skips the rows another server is taking (`FOR UPDATE SKIP LOCKED`), so servers do not wait
for one another, and the lease is measured by the clock of the database. SQLite runs one writing
statement at a time. `publish` stores an event that it delivers itself as claimed from the start.

**2. A lease ends.** It lasts 60 seconds unless `leaseMs` says otherwise. The work of a server that stopped
is free again after it. A server that took several pieces starts none once half of the lease is over,
and gives back the rest.

**3. Work that fails stays.** An event is dispatched once every handler has succeeded, and a timer once its
action has. Otherwise the failure is counted, its message is kept in `last_error`, and the work is free
again after one second, then two, four and so on up to five minutes. It is never given up.

**4. A store does not have to claim.** The methods are optional. The bus and the runner use a store or a
scheduler without them as before, which is right for one server only.

**5. The tables are upgraded where they are.** `_outbox` and `_timers` get four columns and an index over the
rows that are not dispatched. `initSchema` adds them, and a server that never calls it adds them at its
first claim.

## Consequences

- Delivery is at least once. A handler that runs longer than its lease, or a server that stops between
  the handler and the mark, has the event delivered again, and when one of several handlers fails all of
  them get it again. A handler recognizes a repeated event by `metadata.id`.
- An event goes to one server, not to all. Servers that share a store need the same subscriptions. What
  every process has to hear needs a broker behind `BusPort`.
- Events are taken oldest first, but two servers deliver side by side and a failed event comes later, so
  a handler cannot count on their order.
- `publish` does not fail when a handler does. `onError` hears of it, and logs it by default. The event is
  delivered again by a poll, so a server that publishes with `immediateDispatch` has to poll as well.
- `fetchPendingOutbox` and `fetchDueTimers` still read everything that is not dispatched, for a view or a
  count, and claim nothing.
- Servers of 0.2.0 do not look at claims. While some of them still run next to new ones, work can be done
  twice, as before.
- Dispatched rows are kept. The index leaves them out, so they do not slow a poll down.
