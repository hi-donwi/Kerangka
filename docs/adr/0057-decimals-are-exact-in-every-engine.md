# ADR-0057: Decimals Are Exact in Every Engine

- **Date:** 2026-12-22
- **Status:** Accepted
- **Deciders:** The Kerangka Authors
- **Project:** kerangka

## Context

`spec/semantics/numbers.md` prohibits binary floating point for business calculations, caps a
decimal at 28 digits and rounds `HALF_EVEN` (ADR-0004). The reference engine scaled a double,
rounded it half up and divided again. `123456789012345.67 * 3` came to `370370367037037` in place
of `370370367037037.01`, `9007199254740993.01` lost its last digits when it was read, and
`1.50 * 0.35` at two digits was `0.53` in place of `0.52`. The Go, Python and Dart engines read a
decimal into a double and rounded half away from zero.

A public API that handed out a decimal object everywhere would be exact and would break every
caller that computes with `record.total`.

## Decision

**A number stands for the decimal it prints as. A decimal that no number holds is an exact type
inside an engine, and its wire string outside it.**

- A double prints every decimal of up to 15 digits as it was written, so such a decimal stays a
  plain number, and callers see what they saw before. A longer one becomes a `Decimal`: an integer
  of any size and a scale.
- Arithmetic works on integers and a scale in both forms, never on binary fractions.
- What the engine returns is plain data. A field whose value no number holds is its wire string,
  as it is in JSON.
- Rounding is `HALF_EVEN` everywhere: `round`, the scale a field is written at, and the 28 digit
  cap.
- A quotient that asks for no scale has ten fraction digits, or four more than either operand when
  that is more. The specification said four more than the operands; the reference engine always
  gave ten, and `1 / 3` at four digits would have changed the result of existing models.
- A whole power is exact. A root, a logarithm or a fractional power has no exact decimal and is
  given to ten fraction digits.
- A decimal of more than 28 digits is `INVALID_DECIMAL`.
- PostgreSQL compares a decimal column as `numeric`. The cast to `double precision` that ADR-0039
  and ADR-0041 describe is superseded: it matched an evaluator that no longer exists.
- SQLite keeps a number as a double. A declared decimal of more than 15 digits is refused with
  `DecimalPrecisionError` (`422 DECIMAL_PRECISION`) and is not stored rounded.
- The Go, Python and Dart engines follow the same rule with `math/big`, `decimal.Decimal` and
  `BigInt`. In Go, `DecodeRecord` returns a `Decimal` string type for a longer value.

## Consequences

- A result that was halfway between two values can differ by one in the last digit from the one an
  earlier version gave.
- A caller in TypeScript sees a string in a decimal field when the value has more digits than a
  number holds. Code that assumed a number there was reading a rounded amount.
- A model that stores amounts of more than 15 digits needs PostgreSQL or the in-memory store.
- A numeric literal of more than 15 digits in an expression is still read as a number. Such a
  constant belongs in a field or a decision table.

## Alternatives Considered

| Alternative | Why Rejected |
|---|---|
| Return a decimal object for every decimal field | Exact, and a breaking change for every caller, including those with small amounts. |
| Integers of minor units in a double | Exact to 15 digits only, which is the limit this removes. |
| A decimal library | The engine has no runtime dependencies, and the operations it needs are few. |
| Store SQLite decimals as text | Exact, but it changes the column type of databases that exist and the order of their indexes. It needs a migration of its own. |

## Verification

`packages/k1/test/exact-decimal.test.ts` and `packages/engine-ts/test/exact-decimals.test.ts` cover
the arithmetic and the form values leave in; `packages/server/test/exact-decimals.test.ts` runs both
servers over the in-memory and SQLite stores, and the PostgreSQL integration suite stores and
compares a wide value. The `k1-expressions` and `decimal-output` conformance suites pin rounding
and exact products, and each SDK tests the same cases.
