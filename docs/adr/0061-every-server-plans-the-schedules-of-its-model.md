# ADR-0061: Every Server Plans the Schedules of Its Model

- **Date:** 2026-12-23
- **Status:** Accepted
- **Deciders:** The Kerangka Authors
- **Project:** kerangka
- **Amends:** ADR-0015

## Context

A model can declare `schedules`, and nothing ran them. `Engine.schedules` names the next time of each, and
no server asked for it. A cron job put into a scheduler by hand did not work either: in memory it was never
due, and in a database it went off once, a minute later, and never again.

A schedule also says nothing about time zones or records on its own. "Every night at 01:00, remind" needs the
zone of the clock and the invoices to remind about.

## Decision

**1. A server that runs timers runs the schedules.** That is one with `enableSchedulerRunner`, which
`kerangka serve` and `kerangka dev` have. It stays off by default in a server embedded elsewhere, because one
that is upgraded may hold old timers. Such a server says so when its model has schedules.

**2. Every server plans the next run, under the same id.** The id follows from the schedule and the time of the
run, and a timer whose id is taken is not added again, also after it ran. So there is one run however many
servers there are. No server has to be the leader, and no run has to plan the one after it, which would end
the schedule with the first run that is lost.

**3. A run is split into one job for each record.** `for` picks the records, with `today()` and the computed
fields of that moment. A record whose job fails is tried again alone (ADR-0059), and servers share the jobs.

**4. A run that is missed is made up for once.** The next run is in the store already when the servers stop, and
the first one that is back does it. The runs after that one are not made up for.

**5. What cannot work does not compile.** `for` is required, and `"true"` means every record. A schedule that
creates a record has no `for`, and is refused where a record belongs to a tenant. Names and inputs are checked.

**6. A refusal is an answer.** A job runs as `system` with the roles `system` and `admin`. What the model refuses is
logged and not tried again. When a guard or the state says that it is not the time, nothing is logged.

**7. The clock is the one of `meta.timezone`**, for `cron` and for `today()`. A time that is skipped in spring runs
when the clock has moved, and one that comes twice in autumn runs the first time.

## Consequences

- A schedule reads every record of its entity to find those it picks. For a large table, use a timer on the
  record itself: `{ "timer": { "at": "due" } }`.
- A record that stops matching between the run and its job is still handled. Say in the `when` of the
  operation what has to hold.
- A schedule whose cron expression or time zone changes is planned anew, and the run planned before is dropped.
- A `StorePort` of your own must keep the first timer when an id is used twice. `rescheduleTimer` is new and
  optional: without it, `scheduleCron` is refused.
- The Hono adapter runs no timers and no schedules. A host that uses it runs `KerangkaServer.runner`, or a
  `SchedulerRunner` of its own.
