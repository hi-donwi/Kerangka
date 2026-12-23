# ADR-0060: A Model Declares the Indexes of Its Lists

- **Date:** 2026-12-23
- **Status:** Accepted
- **Deciders:** The Kerangka Authors
- **Project:** kerangka
- **Amends:** ADR-0021, ADR-0032

## Context

The generated schema has an index for each key, `unique` field and reference, and for the tenant. Nothing
in a model could ask for another one. Since ADR-0058 a database answers a filtered and sorted page
itself, but without an index it still reads the whole table for it, so a list slows down as its table
grows. An index made by hand is in no migration and is missing in the next database.

## Decision

**1. An entity lists its indexes.** Each is a field or a list of fields, written as `orderBy` of a query is:

```json
"indexes": ["email", ["status", "-dueDate"]]
```

Fields that a list compares with a value come first, and the one it sorts by comes last. `createdAt`,
`updatedAt`, `createdBy` and `updatedBy` can be named without being declared. The compiled model holds one
form: `{ "fields": [{ "field": "status", "direction": "asc" }, ...] }`.

**2. The tenant comes first by itself.** With the `discriminator` strategy every list is read within one tenant,
so the generated index starts with that column.

**3. An index that is no use is an error.** That is one over a long text, a document or an embedded entity, one
declared twice, and one over nothing but the key, a `unique` field or a reference, which have an index
already. `kerangka check` says so.

**4. Its name says what it holds.** It ends in a hash of the table, the columns and their directions.
`IF NOT EXISTS` compares names only, and PostgreSQL cuts them at 63 bytes, so a changed index has to have
another name. The schema and the migration name an index the same way, and do not build it twice.

**5. A migration creates what is new and drops what is gone.** An index is created in the expand phase and
dropped in the contract phase. Neither is destructive.

## Consequences

- On PostgreSQL 16 with 500,000 records, a page of one customer's orders took 0.4 ms instead of 22.5 ms, and
  the first page of the open orders by due date 2.0 ms instead of 28.4 ms, each with its total.
- `CREATE INDEX` holds up writes to the table until it is done. The generated migration says so. For a large
  table, run that statement by itself with `CONCURRENTLY`, before a server starts with the new model:
  `initSchema` then finds the index by its name.
- `initSchema` drops nothing. An index that is no longer declared goes with the migration.
- A renamed column gets a new index, and the old one is dropped.
- Every index costs time at each write. The compiler does not guess which ones a list needs.
- The engines read nothing of this. A store in memory ignores it.
