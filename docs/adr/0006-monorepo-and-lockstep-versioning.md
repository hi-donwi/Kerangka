# ADR-0006: Monorepo with Lockstep Minor Versioning

- **Date:** 2026-09-27
- **Status:** Accepted
- **Deciders:** The Kerangka Authors
- **Project:** kerangka

## Context

Coordinating multiple SDKs, compiler packages, and conformance test suites across separate repositories creates dependency hell and version mismatch.

## Decision

We maintain the specification, compiler, CLI, Tier 1 engines, and conformance suite in a single monorepo (`hi-donwi/Kerangka`), releasing all packages with lockstep `major.minor` versions.

## Consequences

### Positive
- Atomic pull requests touching spec, compiler, and conformance tests; absolute version clarity for users.

### Negative
- Requires multi-language build tooling in CI (npm, Maven, poetry, pub, go).

### Neutral
- Individual engine patch versions may vary, but the packages and SDKs of one release share a minor version.

## Alternatives Considered

| Option | Why rejected |
|---|---|
| One repository per language | Creates coordination friction, stale engines, and broken conformance tests. |

## Amendment: the packages may be ahead of the specification (2026-12-23)

This record said that the minor version always matches the specification release. Semantic
versioning asks for a new minor version when a `0.x` package changes behavior, and most such
changes bring an engine or a server to what specification 0.1 already says. The packages are
therefore 0.2.0 while the specification stays at 0.1, and a model still starts with
`"kerangka": "0.1"`. A new minor version of the specification still needs a new minor version of
the packages.

## Follow-up

The decision is recorded in [PLAN.md §22](../../PLAN.md). Conformance coverage and native
engine support are cross-ADR release criteria tracked centrally in [PLAN.md §§11, 14, and
19](../../PLAN.md), not separate tasks repeated on each decision record.
