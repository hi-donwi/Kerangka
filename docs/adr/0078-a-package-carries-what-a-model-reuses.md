# ADR-0078: A Package Carries What a Model Reuses, and `pkg install` Fetches It

- **Date:** 2026-12-25
- **Status:** Accepted
- **Deciders:** The Kerangka Authors
- **Project:** kerangka
- **Amends:** ADR-0013, ADR-0043

## Context

A package held types, traits, templates, defs and lint presets. Decision tables and policies, which organisations
also share, had to be copied. A key that nothing read, such as `policies`, was accepted and had no effect.
`kerangka pkg install` was another name for `kerangka pkg lock` and fetched nothing, and an installed package was
taken whatever version the model asked for.

## Decision

**1. Decision tables.** A manifest may declare `decisions`, written as in a model. Each stands in every model that
names the package, and an expression calls it by its name. An expression has no syntax for a prefix, so the model,
its contexts and its packages share one set of names, as they do for defs. A name declared twice is an error.

**2. Policies are templates.** A policy reacts to an event and acts, so naming a package must not turn one on.
A package declares it as a template of type `policy`, and a model takes it at an entry of `policies`, under a name
of its own, with `use` and `with`. A context does the same, and the taken policy is held to the context's
boundaries. A package manifest has no `policies` key.

**3. Names are not taken over.** A prefixed name, such as `std:auditable`, that a second package declares
differently is an error. A policy template named without a prefix that two packages offer is an error that says
which names to write.

**4. A manifest is read whole.** An unknown key is refused with its place and a hint.

**5. Permission sets need no new mechanism.** A trait carries `permissions` (ADR-0065), and a package shares a
trait.

**6. `pkg install` asks npm.** For each package of `packages` that is not official, not a `file:` path and not
installed in an accepted version, the CLI runs one `npm install --save-exact --ignore-scripts -- <name>@<range>`
in the model's folder, then locks. No script of a package runs. npm is started without a shell, and a name or a
range that is not one of npm is refused before. `pkg lock` downloads nothing. With `--frozen` nothing is run or
written, and the command fails unless `kerangka.lock` matches.

**7. Versions are checked.** An installed package whose version the range does not accept is
`PACKAGE_VERSION_MISMATCH`. A package is looked for in `node_modules` of the model's folder and of the folders
above it, as Node does, because npm installs into the project around a folder.

The compiler writes everything out, so the IR and the engines do not change.

## Consequences

- A model that names a package gets all its decision tables, used or not, and `kerangka verify` reads them.
- A model can be refused that compiled before: for an unknown key in a manifest, a range that the installed
  version does not meet, or a prefixed name that two packages declare.
- The versions of the official packs are not compared with the range a model writes for them, since they come
  with the compiler.
- A tag or a git URL cannot be compared with a version. What is installed is kept, and the lock pins its content.
- `--frozen` does not fetch. CI installs with the project's package manager, such as `npm ci`, first.

## Alternatives Considered

| Alternative | Why Rejected |
|---|---|
| A `policies` key that applies to every model naming the package | An upgrade could start acting on events without a line of the model changing. |
| A `policies` key whose entries a model takes by name | A second mechanism beside templates, with its own parameters and merge rules. |
| Only the decision tables a model calls stand in it | A host also asks a table by name, which the compiler cannot see. |
| Download packages in the compiler | ADR-0013 leaves this to the package manager of the project. |
