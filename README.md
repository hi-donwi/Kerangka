# Kerangka

**One JSON skeleton. Every stack.**

*Part of the DONWI App Stack.*

*Kerangka* (Indonesian for *skeleton* or *framework*) turns a declarative JSON model
into production application **logic** (validation, computed expressions, business rules,
workflows, actions, permissions) and **frontend** screens, running with identical semantics
across stacks.

```json
{
  "kerangka": "0.1",
  "app": "todo",
  "entities": {
    "Task": {
      "fields": {
        "title": "string!",
        "done": "bool = false",
        "due": "date"
      },
      "rules": [{ "id": "title-not-blank", "check": "len(trim(title)) > 0", "field": "title" }]
    }
  }
}
```

## Features

- **Sidecar Host Boundary:** The sidecar is the smallest honest host: a run's aggregates, events, and host effects commit together, events wait in an outbox until acknowledged, and a `call`, notification, or timer is queued for the host to perform rather than dropped. The store performs nothing itself — it cannot know what "delivered" means.
- **Durable Sessions:** `kerangka serve --stdio --session <file>` keeps the session in SQLite, so a restarted sidecar still holds the events it promised to deliver and the effects nobody has performed. A commit is a transaction, so a crash leaves neither half. One sidecar owns a session file: a second one is refused with the process that holds it, a claim left behind by a crash is taken over, and a sidecar that has lost its claim is refused rather than allowed to write beside its replacement.
- **A Model Is Checked for Shape Before It Is Compiled (ADR-0038):** the compiler validates names, and it always has — but a *structurally* wrong document was not rejected, it was half-read. A typo'd `fieds` key dropped every field on an entity and compilation **succeeded**; an entity written as a string vanished from the model; a field with no `type` threw a raw `TypeError`. An L0 layer now runs first and reports each as a diagnostic with a pointer and a suggestion. The same shape is published as JSON Schema 2020-12 at `packages/compiler/schemas/kerangka.model.schema.json` for editors and CI. There is no `ajv` and no network fetch, by design: the compiler has to run where nothing is installed, and a validator that cannot run is one nobody runs.
- **The Delivery Queue Opens Before the Dispatch (ADR-0037):** a run's events and effects are queued *before* the effects are dispatched and settled after, rather than recorded once the dispatch has already finished. The crash window between writing the record and recording what the run promised used to span the whole dispatch — every connector call, email and timer registration in the run. A connector that takes thirty seconds was a thirty-second window in which a crash lost every event the run emitted and every effect it owed. It is now two adjacent store calls with no I/O between them, and an interrupted dispatch leaves the effects pending and drainable. The record write still comes first, because queueing before it would let a host perform effects for a write that never committed. The MCP action path records delivery the same way, and takes the actor's roles from the tool arguments so it can drive role-guarded actions at all.
- **Two OpenAPI Documents (ADR-0036):** `kerangka emit openapi` describes the **model**; `GET /openapi.json` on a running server describes the **running server**, and includes the operational routes the model does not describe — `/api/mcp/*`, and `/api/events` and `/api/effects` with their `ack`/`nack` routes when the server was started with a session. The two are not the same document and are not meant to be: the emitter cannot know whether a deployment has a session, so the queue routes are added by the server, and a path this deployment cannot serve is not advertised.

  Every route the server serves outside the model's own REST surface is declared once, in `OPERATIONAL_ROUTES`, and that single table is what the router matches against and what the document is built from — so a route cannot be served without being described. Each entry says whether it belongs in the document, and those that do not (`/`, `/playground`, `/app`, `/app/`, `/app/assets/{file}`, `/openapi.json`, `/schema.graphql`) carry the reason in writing. Excluded means absent from the document, not absent from the server.
- **An Event Outbox on the HTTP Path:** started with a `session`, the events a run emitted are queued as well as returned, so a client that drops the response does not lose them. `GET /api/events` lists the outbox, `POST /api/events/{id}/ack` or `/nack` settles one, and events are keyed by CloudEvent id so a retried request cannot queue the same event twice. The response is unchanged — the ids are already in it, so a host correlates without a second list.
- **Undelivered effects on the HTTP path:** a run whose connector call failed or that nothing could perform answers with `effectsFailed`, naming each effect and whether it was unhandled or failed — the connector's own error stays in the log. Started with a `session`, those effects are also queued: `GET /api/effects` lists them, and `POST /api/effects/{id}/ack` or `/nack` settles one, so a failed effect is retried rather than lost. Without a session the endpoints answer 501, because an empty list would read as "nothing failed".
- **Pure Reference Engine:** Executes computations, rules, invariants, and state transitions deterministically without direct I/O.
- **Effective-Dated Rules:** A rate or fee that changes over time keeps its history: `versions` with `validFrom`/`validTo` on a rule or a decision table, the period chosen by the field the model names (PLAN.md §5.12). A record from 2026 is decided with the 2026 rules, and `kerangka verify` reports periods that overlap, leave a gap, or are not oldest first.
- **Runtime Ports & Adapters:** Pluggable store contracts (`StorePort`, `CachePort`, `BusPort`, etc.) with out-of-the-box adapters for PostgreSQL and zero-dependency SQLite (Node 22 `node:sqlite`).
- **Declarative Projections:**
  - **JSON Schema 2020-12:** One definition per entity and per event payload, with `readOnly` on what the engine computes.
  - **OpenAPI 3.1 & REST API:** Generates comprehensive OpenAPI specifications and RFC 9457 Problem Details error schemas.
  - **GraphQL SDL:** Generates complete GraphQL schemas with queries, mutations, and filter inputs.
  - **Model Context Protocol (MCP):** Generates tool schemas for AI coding agents (`list_*`, `get_*`, `create_*`, `update_*`, `delete_*`, `transition_*`).
  - **UIDL Screens:** Co-evolved with [UIDL-Runtime](https://github.com/hi-donwi/UIDL-Runtime) to project declarative dashboards, tables, forms, and navigation shells directly into valid UIDL documents.
- **Zero-Config Dev Server:** Instant local server (`kerangka dev`) providing REST endpoints, MCP dispatch, the model's screens as a working application at `/app`, and a developer index at `/`.
- **Cross-Platform Conformance:** Validated by language-neutral cross-platform test fixtures.

## CLI Usage

Install the public CLI and SDKs from the unscoped npm package:

```sh
npm install kerangka   # or: pnpm add kerangka, yarn add kerangka
npx kerangka init todo
npx kerangka check todo.kerangka.json
```

An ESM application can import `compile` from `kerangka/compiler` and `loadEngine`
from `kerangka/engine-ts`. To build the same distribution from source, use the Node
version in `.nvmrc`, then run `npm ci`, `npm run build`, and `npm run pack:public`.
The publishable tarball is written to `dist/`.

```bash
# Check model syntax, types, and expression validity
kerangka check examples/invoicing.kerangka.json

# Report boundaries, naming rules, and complexity budgets
kerangka lint examples/invoicing.kerangka.json
kerangka lint examples/commerce --topology distributed --fail-on warning
kerangka lint examples/invoicing.kerangka.json --format json

# Compile model into canonical Intermediate Representation (KIR)
kerangka build examples/invoicing.kerangka.json -o build/invoicing.kir.json

# Generate SQL DDL for PostgreSQL or SQLite
kerangka ddl examples/invoicing.kerangka.json --dialect postgres -o schema.sql

# Generate OpenAPI 3.1 specification
kerangka openapi examples/invoicing.kerangka.json -o openapi.json

# Generate GraphQL SDL schema
kerangka graphql examples/invoicing.kerangka.json -o schema.graphql

# Generate Model Context Protocol (MCP) tool declarations
kerangka mcp examples/invoicing.kerangka.json -o mcp-tools.json

# Generate static UIDL documents (lists and forms) for UIDL-Runtime.
# Dashboard figures are not in that output; a running server computes them at GET /screens/{viewId}.
kerangka uidl examples/invoicing.kerangka.json -o uidl-screens/

# Generate typed language models (TypeScript, Java 21, Python, Go, Rust, Dart)
kerangka codegen examples/invoicing.kerangka.json --target ts -o models.ts
kerangka codegen examples/invoicing.kerangka.json --target java -o Invoice.java
kerangka codegen examples/invoicing.kerangka.json --target python -o models.py
kerangka codegen examples/invoicing.kerangka.json --target go -o models.go
kerangka codegen examples/invoicing.kerangka.json --target rust -o models.rs
kerangka codegen examples/invoicing.kerangka.json --target dart -o models.dart

# Scaffold full-stack polyglot project (switch backend & frontend stacks seamlessly)
kerangka scaffold my-app --backend go --frontend react --db postgres
kerangka scaffold my-app --backend python --frontend flutter --db sqlite
kerangka scaffold my-app --backend rust --frontend react --db postgres

# Instant stack switcher for existing projects
kerangka switch backend rust
kerangka switch backend python
kerangka switch backend go
kerangka switch frontend flutter
kerangka switch frontend react



# Analyze breaking and structural changes between model versions
# Every contract the model publishes: entities, workflows, event payloads,
# policies, and actions — an event is what a consumer subscribes to, and an action
# is what a client may do (ADR-0032)
kerangka diff old.json new.json --check-breaking

# Generate production-ready Docker Compose infrastructure
kerangka compose examples/invoicing.kerangka.json -o docker-compose.yml

# Unified emission for any target
kerangka emit compose examples/invoicing.kerangka.json -o docker-compose.yml
kerangka emit openapi examples/invoicing.kerangka.json -o openapi.json
kerangka emit sql:postgres examples/invoicing.kerangka.json -o schema.sql

# The event contract a consumer subscribes to (AsyncAPI 3.0, CloudEvents payloads)
kerangka emit asyncapi examples/commerce -o asyncapi.json
kerangka emit asyncapi examples/invoicing.kerangka.json --broker nats --host events:4222

# The data shape and form contract (JSON Schema 2020-12): one definition per entity
# and per event payload, readOnly on what the engine computes
kerangka emit json-schema examples/invoicing.kerangka.json -o schema.json
kerangka emit json-schema examples/invoicing.kerangka.json --entity Invoice   # one form
kerangka emit json-schema examples/commerce --event OrderPlaced              # one payload

# Launch zero-config dev server: the application at /app, the developer index at /
kerangka dev examples/invoicing.kerangka.json --port 3000

# Same, plus Studio on its own loopback port (launch link with its token prints in the terminal)
kerangka dev examples/invoicing.kerangka.json --studio
```

## Monorepo Packages & SDKs

| Package | Path | Description |
|---|---|---|
| `@kerangka/k1` | `packages/k1` | Pratt expression parser, exact decimal arithmetic, three-valued logic |
| `@kerangka/compiler` | `packages/compiler` | Shorthand expander, linter, DDL generator, JSON Schema, OpenAPI, AsyncAPI, GraphQL, MCP, UIDL, and Compose projections |
| `@kerangka/engine-ts` | `packages/engine-ts` | Pure reference execution engine in TypeScript |
| `@kerangka/ports` | `packages/ports` | 10 runtime port contracts and memory adapters |
| `@kerangka/client` | `packages/client` | Offline-first client runtime, mutation outbox, and action replay sync |
| `@kerangka/adapter-sqlite` | `packages/adapter-sqlite` | Native SQLite adapter using Node 22 `node:sqlite` |
| `@kerangka/adapter-postgres` | `packages/adapter-postgres` | Parameterized PostgreSQL query builder and store adapter |
| `@kerangka/server` | `packages/server` | Dev server with REST, MCP dispatcher, application page, and developer playground |
| `kerangka` | `packages/cli` | Command-line developer interface |
| `conformance` | `conformance/` | Language-neutral cross-platform conformance fixtures |
| `sdk/go` | `sdk/go` | Go SDK with reference engine and `net/http` REST server adapter |
| `sdk/dart` | `sdk/dart` | Dart & Flutter SDK with pure reference engine |
| `sdk/python` | `sdk/python` | Python SDK with pure reference engine |
| `sdk/java` | `sdk/java` | Java 21 SDK scaffolding |

## Status

Phase 0 (Foundations), Phase 1 (Spec & Core Engine), Phase 2 (Ports & Adapters), Phase 3 (Projections, UIDL & Dev Server), Phase 4 (Multi-Language Codegen & Model Differ), and Phase 5 (Dart SDK, Offline Outbox, Go Server & Compose Emission) are completed. See [PLAN.md](PLAN.md) for the long-term roadmap.

## License

- Code: [Apache-2.0](LICENSE-APACHE)
- Specifications: [CC BY 4.0](LICENSE-CC-BY)

## Form presentation metadata

Form views can add `sectionTitles` parallel to `sections`, for example
`"sectionTitles": ["Identity", "Lifecycle"]`. Titles must be nonempty and unique
after heading-id normalization. Both projection paths preserve these titles. Static
forms also emit bounded field groups and runtime-owned `uidl-admin-*` layout hooks;
use the matching UIDL Runtime stylesheet. See
[ADR-0046](docs/adr/0046-static-form-presentation-hooks.md).

## Read-Only Studio

[Kerangka Studio](docs/studio/read-only.md) inspects one local model, entity/field metadata,
source-linked diagnostics, generated OpenAPI/SQL, and static synthetic UIDL screens.
Build the checkout, then launch the loopback-only host:

```sh
node packages/cli/dist/bin/kerangka.js studio packages/cli/test/fixtures/studio/approval.kerangka.json --port 8080
```

Use its private launch link; it grants read access to the selected project for that process.
No source writes, business API, database connection, or connector execution is enabled.
The [foundation and security gates](docs/studio/README.md) remain separate from production readiness.
