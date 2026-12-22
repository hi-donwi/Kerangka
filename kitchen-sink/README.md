# Kitchen Sink

Run synthetic repository samples through the actual TypeScript reference engine in a
fresh browser worker. No server-side execution, persisted state, connector dispatch,
model editing, or network connection is part of the production runner.

## Setup

From the repository root:

```bash
npm ci
npm run build
```

Then from `kitchen-sink/`:

```bash
npm ci
npm run audit:security
npm run typecheck
npm run build
npx playwright install chromium
npm run test:e2e
```

`npm run dev` also requires the root build. Both dev and build regenerate sample KIR
and other projections under `generated/<id>/`; generated output remains gitignored.
Rebuild the root workspace after changing the compiler or engine.

## Dependency security

Vite 6.4.6 replaces the vulnerable Vite 5 toolchain without changing the React plugin
or the execution architecture. It includes the maintained fixes for
[GHSA-fx2h-pf6j-xcff](https://github.com/advisories/GHSA-fx2h-pf6j-xcff) and
[GHSA-p4f5-76q4-ffq7](https://github.com/advisories/GHSA-p4f5-76q4-ffq7); see the
[Vite 6 migration guide](https://v6.vite.dev/guide/migration.html).

`npm run audit:security` includes development dependencies and blocks high/critical
findings and scanner errors. CI runs it before the production build. On 2026-12-22 the
complete npm audit reported one moderate finding, in semver. This does not grant C2/C3
acceptance or permission to publish.

## Execution Boundary

Docs and source links open the published site and the public repository. They are
not loaded by the page, so preview mode still makes no cross-origin request until
the person follows a link.

Each manifest input declares `run: "Entity.operation"`, `record`, optional operation
`input`, and optional `actor`. Expected outcomes can name an exact engine `error` code
as well as expected record fields. The UI shows actual output, PASS/MISMATCH, and engine
time. Reset and navigation cancel pending work; every run starts from the fixture.

Mid-tier mobile profile: 412x823 at 2x scale, 4x CPU, and Slow 4G (150 ms latency,
1.6 Mbps down, 750 Kbps up). Interactive means the first run control is visible and
enabled. A local run on 2026-10-20 reached that control in under 1.1 s. CI uses the
same profile with an 8 s regression ceiling so a slower shared runner does not flake.

Limits: 16 KiB input metadata, 256 KiB KIR, 16 entities, 128 declared operations,
20,000 structural nodes, depth 32, one operation and a 1000 ms worker deadline, and an
8 KiB output preview. Comparisons happen before truncation. Errors, unsupported targets,
missing artifacts, and deadlines show source with a reason rather than a fake result.
See [ADR-0048](../docs/adr/0048-browser-samples-run-in-disposable-workers.md).

Production CSP blocks connections in the page and inherited blob-worker context.
Effects are inspectable data, never delivered, and no storage adapter is imported.
Vite's development server uses HMR and is not this production boundary. This runner
accepts only shipped fixtures; it is not a security sandbox for arbitrary code or models.

`uidl-runtime` renders the sample's generated screens in a read-only preview. The
preview uses an in-memory adapter that does not persist, and it has no mutation
handler, so writes fail closed. Opening the preview is separate from engine
execution and does not change the execution result.

## Catalogs

The catalog has three sections: runnable examples (the default),
`?catalog=starters`, and `?catalog=presets`. Search stays in the page and never puts
fixture records or actors in the URL.

- **Examples** read `samples/manifest.json`; each runner model links to the exact file
  compiled for its fixture, separately from any reference example link. Every scenario
  has a plain-language description and runs as an isolated worker case against its declared
  outcome; current examples include role, invoice-value, and workflow-threshold variants.
- **Starters** read `packages/cli/starters/*/starter.json`, the same manifests used by
  `kerangka init --list`. Cards preview files rendered from the actual starter templates
  using the CLI's JSON substitution rules, with full generated output and source paths
  available per starter.
- **Logic presets** read `@kerangka/std` and the official `identity` and `admin` packs.
  Every card shows a compilable Kerangka model usage example (or the lint configuration
  shape); examples are explanatory and are not reported as execution results. Types, traits,
  templates, and lint presets stay owned by Kerangka. Presentation recipes and widgets stay
  owned by UIDL Runtime and are not copied into this catalog.

The CLI `starters.test.ts` gate verifies every starter can be written, checked, verified,
tested, emitted to contracts, and written as YAML; the browser catalog is a discovery
surface over that source data, not a second starter implementation.
