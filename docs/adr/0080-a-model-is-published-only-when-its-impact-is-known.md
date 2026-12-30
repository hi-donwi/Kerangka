# ADR-0080: A Model Is Published Only When Its Impact Is Known

- **Date:** 2026-12-30
- **Status:** Proposed
- **Deciders:** The Kerangka Authors
- **Project:** kerangka

## Context

A host that serves many tenants wants to publish a submitted model without a deployment. It has to compile it in
a runtime without a filesystem, cache the result without ever serving one version for another, and know what the
new version lets happen that the old one did not. `diffModels` reports what breaks a client. It says nothing
about rules, read filters or new entities, and a change that it does not look at is not in its report.

## Decision

`validateModel`, `analyzeImpact` and `evaluatePublication` of `@kerangka/compiler` are that contract.

- A submission refers only to what ships with the compiler. Context files, other packages and ranges that the
  shipped version does not satisfy are refused before compiling. `CompilerOptions.hermetic` reads no lockfile.
- The identity of a compiled model is a SHA-256 of its KIR, without `compiledAt`, and of the packages it was
  compiled with. Its key is the cache key. A host adds its own tenant scope.
- The analysis starts from the two KIR documents and visits every difference. A rule may call a difference safe,
  restricting, breaking or widening. What no rule names is unclassified.
- Access is compared gate by gate: each list of roles and each map of grants. The engine joins gates with "and"
  and the roles of an actor with "or", so access cannot grow when no gate grows.
- Breaking, widening and unclassified differences hold publication. An approval names the key of the candidate and
  of the baseline, and counts for nothing else. A model that does not compile or verify, and a published model
  that does not match its identity, cannot be approved.

## Consequences

- A first publication is always held: every grant in it is new.
- Changes to views, navigation, queries, decisions, schedules, actions and new enum values are held, though many
  of them are harmless. A rule is added when a change can be shown to be safe, with a test.
- The identity detects a damaged artifact. It is not a signature, so the host has to protect what it stores.
- A change of an engine that reads the same KIR differently does not change the key. A host that caches what an
  engine derives adds the release of Kerangka to its key.
