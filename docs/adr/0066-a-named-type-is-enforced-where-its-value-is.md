# ADR-0066: A Named Type Is Enforced Where Its Value Is

- **Date:** 2026-12-25
- **Status:** Accepted
- **Deciders:** The Kerangka Authors
- **Project:** kerangka
- **Amends:** ADR-0011

## Context

A model can declare `types`, and `@kerangka/std` ships `Money`, `Address` and `Period`. Nothing held a value to them.
A scalar type, such as a `Score` that is a whole number from 0 to 100, was taken for an object, so 50 was refused. A
value of an object type was accepted with any keys and any values, its rules never ran, and OpenAPI and the DDL called
it a string.

## Decision

**1. A scalar type is gone after compiling.** It is written as a shorthand or as an object with a base type. A field of
it is a field of the base type with the constraints of the type. The field may add `required`, `default`, `unique` and
`description`, and may make a bound or an enum narrower. Making one wider is a compile error. A type may build on
another, and a cycle is an error. This is the flattening of ADR-0011: no engine learns what a scalar type is.

**2. An object type is kept in the compiled model, compiled.** `types.<name>` holds `fields`, `rules` and
`invariants` in the form that an entity has. A value of one is an object, checked like a row of an embedded entity. It
has no key besides the fields. The rules run when the fields hold, and a broken one is reported at the path of the
value. The literal defaults of the fields are filled in. A blank string where a value could be is no value.

**3. Every engine that validates does the same**, wherever the value is: in a field, in a list, in a row, in another
type and in the input of an action. An engine that is given a type whose fields are not compiled refuses its values
with `TYPE_UNSUPPORTED`, and one that cannot evaluate a rule refuses with the codes it already has for that.

**4. What describes the model describes the type.** An object type is a named component in OpenAPI, AsyncAPI and JSON
Schema, a type in GraphQL and a struct or interface in client code. A scalar type appears as its base type.

**5. A column has the type of what it holds.** A scalar field uses the column of its base type. An object, or a list
of them, is JSON: `JSONB` on PostgreSQL and `TEXT` on SQLite.

**6. A database of an earlier version keeps its data.** Objects were stored as JSON in `TEXT` columns, and the stores
still read and write them there. A scalar field had a `TEXT` column too. It is read back as the number or the boolean
it spells, and `kerangka db diff` writes the change of the column type. Until it is applied, PostgreSQL compares such
a column as text. SQLite has no `ALTER COLUMN TYPE`, so there the table has to be made again.

## Consequences

- A model with a mistake in `types` no longer compiles: an unknown key or field type, a rule that names an unknown
  field or function, a name that is taken by an entity or a primitive, a cycle, a widened bound, or a field of a type
  with `compute` or `unique`.
- A type that was written as an object without `fields` or a base type is refused.
- A request that was accepted can be refused now. A record that already holds a value that its type does not allow
  cannot be updated until the value is corrected.
- The inputs of an action are checked against their types when they are sent.
- A standard type is written under its own name, `Money` and not `std:Money`, and a type that no field uses is left
  out of the compiled model.
- A compiled model of an earlier version has to be compiled again.

## Alternatives Considered

| Alternative | Why Rejected |
|---|---|
| Turn an object type into an embedded entity | An entity has routes, permissions and a key that a value has no use for. |
| Copy the constraints and rules of a type into every field that uses it | A rule of a type reads the fields of the value, not of the record, and no rule of a record can express that for a list. |
| Change the column types when the server starts | A server does not rewrite a table on its own (ADR-0032). |
