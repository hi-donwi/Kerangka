# ADR-0058: A Store Keeps Concurrent Work Apart, and Says When a Page Is Exact

- **Date:** 2026-12-23
- **Status:** Accepted
- **Deciders:** The Kerangka Authors
- **Project:** kerangka
- **Amends:** ADR-0039, ADR-0041, ADR-0055

## Context

A model that works for one user has to work for a thousand at once and for a table of any size.
Measured against that, the runtime had two faults.

**Work ran into other work.** A server sends the statements of many requests to one database
connection, and every statement sent while a transaction is open belongs to it. A write of one
request was reported as stored and disappeared when the transaction of another rolled back. On a
PostgreSQL pool the statements of one transaction went to several connections, so a rollback undid
some of its writes and kept others. An action read a record, computed the next one and wrote it
without asking whether the record was still the one it read: of a hundred concurrent `qty + 1`, a few
were counted, and a transition that may happen once happened for everyone who asked in time.

**A list cost the whole table.** ADR-0039 lets a store return more records than match, so the caller
filtered in memory, and to know the total it had to read every candidate. A page of fifty from
50,000 records with a common filter took almost five seconds and blocked every other request. A
clause on a field that may be missing was not given to the store at all, because SQL answers neither
yes nor no where the evaluator has an answer.

## Decision

**1. A transaction has its connection to itself.** Work outside of a transaction waits until it is
over, or uses another connection. A transaction started inside one is a savepoint of it, and an inner
rollback undoes only what the inner one did. The store handed to the callback is refused after the
transaction is over. `TransactionGate` in `@kerangka/ports` does this for a store with one connection;
`PostgresStore` takes one client from a pool for each transaction.

**2. A change is written over the record it was computed from.** Every update counts `version`,
whether or not its caller checks it. The servers pass the version they read as `expectedVersion`. When
it is no longer the version, the action, its guard and its input are evaluated again on the current
record, up to eight times, and then answered with `409`. `RecordWrites` also runs the changes of one
process to one record one after another, so that a busy record does not spend its attempts. Events
and effects follow from the attempt that was stored, and from no other. A delete is a change too: it
takes its turn, and removes the record its permission and its guard were decided on. (Since
2026-12-24. Before, a draft that was closed at the same time could be deleted as if it were open.)

**3. A store may answer a page itself, when it can say that the answer is exact.** The caller passes
`exactPage: { limit, offset }` next to `where`. A store that translated the whole predicate, with the
result the evaluator gives, applies the page, counts the total and answers `exact: true`. A store
that did not ignores `exactPage`, and answers with every candidate as before.

**4. A missing value is written out.** The evaluator answers yes or no for a missing value: it is neither
before nor after another, so `stock < 5` leaves out a record without `stock`, and `not (stock < 5)` keeps
it. The translation says so: `(stock >= 5 OR stock IS NULL)`. (Before 2026-12-23 the evaluator put a
missing value first, against `spec/semantics/expressions.md`.) With no third answer left, `not` and `or` are translated too. An `or`
is given to the store only when every branch is, because one branch alone would drop the records of
the others.

**5. The caller still evaluates every record it returns.** ADR-0055 stands for the records of an exact
page: they are checked against the original predicate before they are answered, and a page that
does not pass whole is discarded and the list is made in memory. What the caller takes from the store
is the total.

**6. A page has one order.** The key, and the tenant where a list is not scoped to one, comes last in
every order, so records that sort the same are neither repeated nor skipped between two pages.

## Consequences

- A custom `StorePort` that ignores all of this keeps working: `exactPage` is optional, and a store
  that never answers `exact` is asked for every candidate. To be safe for concurrent requests it has
  to count versions on every update, to check `expectedVersion` in an update and in a delete, and to
  keep its transactions apart. The certification kit in `@kerangka/ports/test-kits` asks for all of it.
- `planPredicate` in `@kerangka/ports` is the one translation. A store says which of its columns hold
  a field in its declared type, and gets a predicate and whether it is exact.
- What is exact is decided by an answer and not by reasoning: `packages/server/test/store-parity.test.ts`
  asks every store and the evaluator the same predicates over the same records.
- Order comparisons of text are not translated, because a database collates and the evaluator
  compares code units. Such a predicate still reads every candidate.
- One process queues the writes to one record. Several processes meet in the version check, which
  costs a retry and not a wrong record.
- A total is counted for every page that has a limit. In a table without a condition that costs
  time in proportion to its size.
