# Kerangka

**A shared model for building software across runtimes.**

Kerangka is an open, general-purpose framework for describing application data, rules,
workflows, permissions, and interface structure in a portable model. It checks the model,
runs its logic through supported engines, and generates contracts and implementation
artifacts for the rest of an application.

Use it for services, APIs, internal tools, customer-facing applications, or other software
that benefits from shared definitions across layers. The examples in this repository
illustrate different capabilities; they are not product modules or limits on what you can
build.

## How it works

A JSON model is checked and compiled to Kerangka's intermediate representation (KIR).
The same source can then drive validation and execution, database schemas, API contracts,
typed models, and interface documents.

~~~json
{
  "kerangka": "0.1",
  "app": "tasks",
  "entities": {
    "Task": {
      "fields": {
        "title": "string!",
        "done": "bool = false",
        "due": "date"
      },
      "rules": [
        { "id": "title-not-blank", "check": "len(trim(title)) > 0", "field": "title" }
      ]
    }
  }
}
~~~

## What is included

| Area | Capabilities |
|---|---|
| Model and compiler | Typed entities, constraints, rules, workflows, actions, permissions, and validation |
| Runtime | A deterministic TypeScript reference engine with explicit host effects |
| Contracts | JSON Schema, OpenAPI, GraphQL, AsyncAPI, and MCP projections |
| Data and code | PostgreSQL and SQLite DDL, migration diffs, and typed model generation |
| Interfaces | UIDL screen projection and a local Kerangka Studio for inspecting and authoring supported model parts |
| Adapters and SDKs | Runtime ports, PostgreSQL and SQLite adapters, and SDKs or scaffolds in Go, Dart, Python, and Java |

Kerangka keeps application logic separate from I/O. The host owns persistence, identity,
network access, and effects; stores and adapters implement those boundaries.

## Get started

Install the CLI, scaffold a starter model, and run it:

~~~sh
npm install kerangka
npx kerangka init my-app
npx kerangka check my-app.kerangka.json
npx kerangka dev my-app.kerangka.json
~~~

The local server exposes the generated app at /app. Add --studio to launch the local
Studio console alongside the development server.

To work from this repository:

~~~sh
npm ci
npm run build
npm run verify
~~~

See [Getting Started](docs-site/src/content/docs/getting-started/first-model.mdx),
[examples](examples/), and the [Studio guide](docs/studio/read-only.md).

## Repository packages

The monorepo includes the compiler, TypeScript engine, CLI, runtime ports, database
adapters, server, Studio host, conformance fixtures, and SDKs for Go, Dart, Python, and
Java. See each package directory for its current implementation and maturity.

## Status

Kerangka is under active development. The specification and runtime evolve through
versioned releases; see [CHANGELOG.md](CHANGELOG.md) and [PLAN.md](PLAN.md) for current
status and roadmap.

## License

- Code: [Apache-2.0](LICENSE-APACHE)
- Specifications: [CC BY 4.0](LICENSE-CC-BY)
