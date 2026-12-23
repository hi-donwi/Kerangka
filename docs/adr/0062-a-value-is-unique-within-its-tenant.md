# ADR-0062: A Value Is Unique within Its Tenant

- **Date:** 2026-12-23
- **Status:** Accepted
- **Deciders:** The Kerangka Authors
- **Project:** kerangka
- **Amends:** ADR-0021, ADR-0031

## Context

In a model with `multitenancy` the key of a record is unique within its tenant, and so is what a reference
points at. A `unique` field was not: the generated schema kept its values apart across all tenants. Two
companies could not both have an invoice `INV-1`, and the refusal told one of them that the other had it.

`kerangka db diff` also passed over most of what a column accepts. An enum with one value more, a new
minimum, a field that became `unique` or a reference that was added came out as no step, or as a column without
its foreign key. The model accepted the record then, and the database refused it, or the other way round.

## Decision

**1. In a model with `multitenancy`, a `unique` value is unique within its tenant.** The schema has an index over
the tenant and the field. The stores that come with Kerangka do the same, and a `StorePort` of your own has to.

**2. A migration makes the database accept what the new model does.** It has steps for the values of an enum, for
`min` and `max`, `unique`, references and defaults. A database that was migrated has the same constraints as one
that was created from the new model, under the same names, also after a column was renamed.

**3. What lets more in is in the expand phase, and what lets less in is in the contract phase.** Between the two the
database takes what either version of the application writes. A step of the contract phase counts as
destructive: it fails while there are rows that break the new limit.

**4. What cannot be done is refused or said, not left out.** SQLite can change a constraint only by building the
table again, so such a migration is refused. It adds a reference in a model with tenants without its foreign key,
and the step says so. A change of the tenant column or of a key is refused in both databases: the model does not say
what existing rows get.

## Consequences

- Nothing in a model with `multitenancy` is unique across tenants. A name that has to be, such as the subdomain
  of a tenant, belongs in an application of its own, or in an index that you add by hand.
- PostgreSQL databases of 0.2.0 change when their tables are created again (`initSchema`, or the output of
  `kerangka ddl`). SQLite keeps the old constraint until the table is built again.
- An entity with the trait `std:tenantScoped`, in a model without `multitenancy`, has one key space for all
  tenants, and its `unique` values are unique across them as before.
- `MemoryStore` still keeps one key space for all tenants. Use a database when two of them give the same key.
- A database or a `.sql` file as the old side of `db diff` does not tell what its constraints are, so only
  columns, types, nullability and tables are compared then.
