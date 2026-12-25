# Kerangka Semantics: Modules and Bounded Contexts

- **Specification Version:** 0.1
- **Status:** Draft

## 1. Modularity Principles

Kerangka organizes applications into **Bounded Contexts** following Domain-Driven Design (DDD) strategic design principles:

1. **Explicit Boundaries:** Each context owns its private entities, internal rules, and ubiquitous language.
2. **Contract-First Exports:** Contexts interact strictly through explicitly declared `exports` (actions, queries, events).
3. **ID-Only References:** Entities in Context A cannot hold direct object references or foreign-key joins to Context B. Cross-context references are strictly foreign identifier strings (`customerId: uuid`).
4. **Acyclic Structural Dependencies:** The dependency graph between contexts must form a Directed Acyclic Graph (DAG). Circular dependencies fail compilation with `CIRCULAR_DEPENDENCY`.

## 2. Context Directory Structure

```
contexts/<name>/
├── context.kerangka.json       Context manifest (name, exports, dependsOn, glossary)
├── aggregates/                 One file per aggregate root
├── views/                      UIDL view declarations
├── policies/                   Event reactions
└── tests/                      Executable scenarios
```

## 3. Compile-Time Flattening

All high-level abstraction constructs are flattened during compilation into the flat IR (`*.kir.json`):

- **Traits:** Reusable bundles of fields, rules, defaults, and permissions (`std:auditable`, `std:tenantScoped`) are injected into target entities.
- **Defs:** Named pure expressions are inlined at their call sites.
- **Templates:** Parameterised workflow, action, view, entity, and policy templates are expanded where an instance names them (`{ "use": "std:approval", "with": { ... } }`), with their parameter values substituted. See §4.
- **Packages:** Reusable packages installed from npm or Git repositories are resolved, validated, and flattened into the consuming workspace IR.

## 4. Template Instances

A template instance stands where a declaration of the template's `type` goes:

| Template `type` | Position |
|---|---|
| `workflow` | `entities.<Entity>.workflow` |
| `action` | `entities.<Entity>.actions.<name>` |
| `view` | `views.<name>` |
| `entity` | `entities.<Entity>` (the document chooses the name) |
| `policy` | `policies.<name>`, of the document or of a context (the model chooses the name) |

1. **Resolution.** `use` names a template exported by a package the document uses
   (`std:approval`, `@kerangka/std:approval`). An unknown name is `TEMPLATE_UNKNOWN`; a template
   at a position of another type is `TEMPLATE_KIND_MISMATCH`.
2. **Arguments.** `with` maps parameter names to JSON values. An argument the template does not
   declare is `TEMPLATE_PARAM_UNKNOWN`; a declared parameter with no argument and no `default` is
   `TEMPLATE_PARAM_MISSING`.
3. **Substitution.** A string that is exactly `${p}` is replaced by the argument's JSON value.
   `${p}` inside a longer string is replaced by the argument's text, and the argument must then be
   a string, number, or boolean (`TEMPLATE_PARAM_NOT_SCALAR`). Placeholders containing `.` or `:`
   are not template parameters and are left unchanged. Object keys are never substituted; a
   placeholder in one is `TEMPLATE_PARAM_IN_KEY`. A placeholder the template does not declare is
   `TEMPLATE_PARAM_UNDECLARED`.
4. **Order.** An entity instance expands first; workflow and action instances in its result,
   including ones written beside its `use`, expand after it. An entity template whose own body
   contains an instance is `TEMPLATE_INVALID`.
5. **Metadata.** `template`, `type`, `description`, and `params` describe the template and are not
   part of its expansion. A template whose body contains `use` is `TEMPLATE_INVALID`: templates do
   not nest.
6. **Local keys.** Any key beside `use` and `with` must be a key of the position. It is merged into
   the expansion: a key the expansion lacks is added; when both are objects their entries are
   merged; an entry or key present in both is `TEMPLATE_KEY_CONFLICT`.
7. **Checking.** The expansion is validated by the structural layer exactly as hand-written input
   is, and its diagnostics carry the pointer of the position inside the instance.

## 5. Packages

A model names its packages in `packages`, each with a version range, a tag, a git URL or a `file:` path. The
manifest of a package is its `kerangka.json` (a `file:` package may also write YAML). It holds `package`,
`version`, `description`, `types`, `traits`, `templates`, `defs`, `decisions`, `presets` and `$schema`. Any other
key is `UNKNOWN_KEY`, and a part that is not written as declarations is `SCHEMA_INVALID`.

1. **Names.** A type, trait or template of a package is named `<prefix>:<name>`, where the prefix is the package
   name without its scope, or `<full package name>:<name>`, or bare. Two packages that declare one prefixed name
   differently are `PACKAGE_NAME_CONFLICT`.
2. **Defs and decision tables** are used by their bare names, which the model, its contexts and its packages
   share. A def declared twice is `DEF_DUPLICATE`, a decision table declared twice `DUPLICATE_DECLARATION`. The
   name of a table of a package must be one that an expression can call (`DECISION_INVALID`). Every table of a
   package stands in the compiled model.
3. **Policies** are templates of type `policy`. A package's policy has no effect in a model that does not take it
   with `use`. A bare name that two packages offer is `TEMPLATE_AMBIGUOUS`. A policy that a context takes is held
   to the rules for the events of other contexts.
4. **Permission sets** are shared as traits that hold `permissions`.
5. **Versions.** A package is found in `node_modules` of the model's folder or of a folder above it. A version that
   the range does not accept is `PACKAGE_VERSION_MISMATCH`. Ranges are those of npm. A tag or a git URL is not
   compared.
6. **Lockfile.** `kerangka.lock` records each package's version, origin, contents, and a hash of its whole
   manifest.
