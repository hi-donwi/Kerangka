# ADR-0055: Read Filters Are Checked in Process After Advisory Store Pushdown

- **Date:** 2026-12-11
- **Status:** Accepted
- **Deciders:** The Kerangka Authors
- **Project:** kerangka

## Context

ADR-0040 makes a declared `readFilter` an authorization rule on collection and item reads. ADR-0039
requires store predicate pushdown to be a weakening: a store may return extra candidates, but it
must not discard a row the evaluator would accept. Passing a security predicate to a database can
look like database-enforced row-level security even when a store only understands part of it.

The Hono REST adapter and the server now pass a `readFilter` together with any request predicate as
`QueryOptions.where`. Actor references are resolved to primitive values when available. A store may
use only the conjuncts it can prove safe. The adapter retains the original predicate and evaluates
it with the actor and KIR field types before it calculates the total, slices the page, or returns a
record. Item reads also check the loaded record against the original read filter.

## Decision

**The application evaluates the complete original read filter for every response. Store pushdown is
advisory and is never the authorization decision.**

- Stores that do not implement `where`, cannot resolve an actor value, or cannot prove a clause is
  implied by the evaluator must return a superset and leave that clause unapplied.
- Collection results are checked against the original AST before count and pagination, so an
  over-inclusive store cannot expose a row through the HTTP or MCP response.
- Item results are checked against the original AST before they are encoded or returned.
- The database is not configured with PostgreSQL row-level security by this contract. A process
  with direct database access must establish its own authorization boundary.

## Consequences

- The framework can safely use supported predicate clauses to reduce reads without trusting a
  storage adapter to make authorization decisions.
- An implementation that violates the superset requirement may omit visible rows; the in-process
  check cannot recover rows it never received. Pushdown conformance tests must therefore assert
  excluded cases as well as emitted SQL.
- Database row-level security remains a separate defense-in-depth choice and needs its own design
  for connection identity, pooled connections, and transaction scope.

## Verification

The Hono access-control tests assert that a resolved read-filter predicate reaches the store and
that the returned collection is filtered before count and paging. The PostgreSQL pushdown suite
pins per-type SQL gates and refusal cases. These tests protect the framework boundary; they do not
claim to configure database row-level security.
