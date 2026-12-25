# Kerangka Studio: Local Inspection and Preview

The host serves the canvas console (Map, Data, API flow, Frontend, Automations, and Access; see the
[Studio overview](README.md#the-canvas-console)) over one operator-selected project, with
sanitized diagnostics and the generated OpenAPI and PostgreSQL output. Launched without
`--studio-writable` it never writes a source: edits stay drafts in the browser session. It does not
apply SQL, install model packages, connect to an identity provider or database, or expose
the modeled business API. The test runner on the API flow canvas calls the engine's
scenario runner with a synthetic record and actor; it touches no store.

## Launch a Local Build

Use a Node.js version supported by the root package.json engines field. From the root of a
Kerangka checkout:

```sh
npm ci --ignore-scripts
npm run build
node packages/cli/dist/bin/kerangka.js studio packages/cli/test/fixtures/studio/approval.kerangka.json --port 8080
```

The default mount is `/studio/`, bound only to `127.0.0.1`. Open the **private launch link**
printed in the local terminal; its fragment contains the process/project capability.
Bare `/studio/` displays an access screen, not project data. The capability is not a
business role, cookie session, or tenant identity. Do not share the link or record it in
operational logs. No request log or API response contains it. The console does not put
it in localStorage; launch-link fragments remain available to that tab/history for reload
and expire when the host stops. A manually entered key is held only in memory.

To serve the dev playground and Studio from one command, use
`kerangka dev <model> --studio`. Studio still listens on its own loopback port
(`--studio-port`, default 8080) and prints the same private launch link in the terminal; the
playground page shows that Studio is running and where, never the link. `--studio-prefix` and
`--studio-writable` apply to it, and they are refused without `--studio`. If Studio cannot start,
the dev server does not start either.

Stop with Ctrl+C. Restart for another project or a new capability. A directory is accepted
when it has a canonical `kerangka.json/yaml/yml` entry or exactly one `*.kerangka` model;
choose an explicit model file if ambiguous. A custom mount is available with
`--studio-prefix /inspect`; this is configuration, not a second alias for the console.
Port `0` is supported for disposable test hosts.

This guide describes checked-out local code. It does not claim the command is already
published in a registry release or deployed anywhere.

## Inspect Without Changing Files

1. **Map** shows each screen, the API group it calls, and the table behind it. A link is
   drawn only where the model says which entity a screen shows; nothing is linked by name.
2. **Data** shows each table from the generated PostgreSQL DDL, including the system columns
   the compiler adds, with keys and references. Select a column to read its definition.
3. **API flow** lists the generated endpoints. Select one to see its steps and the refusal
   each step can return. Endpoints are not mounted and SQL is not applied.
4. On a transition or action endpoint, **Test** sends a synthetic record and actor to the
   engine's scenario runner and shows `PASS` with the state change or `FAIL` with the code.
5. The toolbar shows the compiler's problems for the current draft. Fix a file externally
   and reload; a failed load is reported, not presented as a current successful build.

Edits on a read-only host are drafts: the host applies them to an in-memory copy of the
source and recompiles it, and the toolbar counts them until they are undone or the page is
reloaded. The draft exists only in the open page, on a writable host too, so the browser
asks before a reload or a closed tab discards unsaved changes. The console does not copy
model source into browser storage. See [Context Atlas Studio
examples](../../examples/context-atlas-examples.md) for API-only, web-only, and full-stack
sample projects and local launch instructions.

The desktop and stacked narrow layouts use the same source snapshot. A YAML entry opens
read-only, from the inspection alone; no source construct is silently rewritten.

## Source and Inspection Boundaries

The project is selected by the local operator at launch. No HTTP path/query/header can
select another root. Discovery collects the entry, conventional model/UIDL/lock sources;
hidden/generated/dependency/non-source entries and nested independent Git repositories
are excluded and counted. Symlinks/hardlinks, unsupported portable paths, changing files,
invalid UTF-8, excess depth/count/bytes, and more than 10000 visited entries fail closed.
The host is intended for the tested POSIX profile, not a Windows filesystem certification.

Refreshes are coalesced to one job and cached by content revision for this host only.
They are snapshots, not a live filesystem watch. A read that arrives while a refresh is
running receives that refresh's snapshot, so a file changed during it is seen on the next
read; a draft started from the older snapshot is refused as stale and the console asks for
a reload. Saving (on a writable host only) compares the revision before it writes.

Inspection runs built trusted code in a separate process with a 5 s deadline, 128 MiB
V8 heap ceiling, bounded input/output, sanitized environment, and no filesystem-write or
child-process permissions. Filesystem reads are granted only to trusted code/dependency
roots; the project snapshot arrives over stdin. Compilation accepts a single document
and shipped official packs only. Workspace contexts and external/file/installed packages
are source-only with diagnostics, not automatically resolved. Lock text remains inspectable;
P1 is not a package/version resolver or reproducible release builder.

One job inspects at most 50 entities, 500 fields, and 100 screens. A source may be nested 32
levels deep and hold 10000 nodes. A larger model is not inspected, and the diagnostic states the
limit it passed. No setting raises these limits. They do not stop editing or saving, but the
screens, the preview, and the API flow stay empty until the model is under them.

A project over a discovery limit is not opened: `STUDIO_SOURCE_LIMIT` names the limit, and the
file when a single one is too large.

`GET /studio/api/export` returns the open sources as one JSON bundle, and
`POST /studio/api/import` checks such a bundle and returns its sources; it writes nothing. Both
are held to the 4 MiB project budget, so a bundle this host exported can be imported again. A
larger one is answered with `STUDIO_IMPORT_LIMIT`.

The toolbar has a button for each:

- **Export bundle** downloads the open sources as `<model>.bundle.json`. The console writes the
  file from what is on screen, so it holds the unsaved changes; the endpoint knows only the files
  on disk. The file holds the full text of every source: share it as you would the project.
- **Import bundle** checks a bundle file and applies it as one unsaved change on top of the draft.
  Undo takes it back, and only Save writes it, against the revision this host opened; the revision
  in the bundle is not used. Files that are not in the bundle stay as they are.

An import is refused, with the reason, when the file is not a bundle or is over 4 MiB, when its
model file has another name than the open one, when it changes a YAML source, or when it adds a
file that is not a UIDL page. A refused import changes nothing.

Node's permission model is not a general JavaScript/network sandbox. The profile never
loads user code, fetches schemas, installs packages, dispatches connectors, or runs engine
actions. Do not expand that accepted vocabulary without a separate security review.
Diagnostics expose relative pointers/codes/positions, not raw process errors, stderr,
absolute host paths, or stack traces.

## Preview Boundary

The Frontend canvas embeds the preview in its Preview mode, one screen at a time, and this
boundary applies there. The browser tests in `apps/studio/e2e/preview.spec.ts` exercise it.

The real pinned `uidl-runtime@0.4.2` renderer runs in an opaque frame with both iframe
and response sandbox policy. The host uses public DocumentStateStore/DataAdapter seams,
not a duplicate renderer or fake successful mutation handler. List/form records are
generated presentation samples, not evaluated business records or permission evidence.

Only the admitted document and its referenced synthetic collections cross the bound
per-frame channel. Authoring capability, source bundle, unrelated sources, authored
state, recognized inline-data arrays, and event handlers are not sent. Other admitted
literal presentation values can still render; this is not an arbitrary-text secret
scanner or redaction system. The frame revalidates admission.
The host adapter refuses every create/update/remove/transition; no API, command, mutation,
or download capability is supplied. Controls are static/disabled. Business flows wait for
their separate engine/host/store gate.

The safe catalog includes bounded common layout/text/form/list/table/navigation components
and the standard recipe Popover. Images, URL/HTML/dynamic-tag props, reusable definitions,
component references, repeats, oversized structures, and unrecognized versions/features
remain source-only. This restricted profile is not an implementation of every proposed
UIDL envelope/capability feature or every native renderer.

CSP denies preview connect/image/font/frame/worker/object/form egress; only trusted built
scripts/styles are available. Opaque-frame modules use CORS on **public build assets only**.
The source API never enables wildcard CORS or accepts `Origin: null`. Message handling
requires the exact frame Window, nonce/channel, known vocabulary, and bounded values;
`null` alone is not trusted authority. Trusted runtime/registry/build code remains part
of the boundary; this is not a sandbox for arbitrary third-party JavaScript/plugins.

## What the Console Loads

The host sends its assets uncompressed, so the sizes that matter are the raw ones. The console
opens with its own code and React; each canvas is fetched when its tab is first opened, and the
part that checks a document for the preview, with the UIDL schema and Zod, when the preview is.
The renderer is loaded by the preview frame alone. A canvas that cannot be fetched says so and
can be tried again; the draft stays.

| JavaScript the console fetches | Before the split | After | Budget |
|---|---|---|---|
| To open | 768.9 KiB | 249.3 KiB | 280 KiB |
| To show the Map, the first canvas | included above | 185.6 KiB | 210 KiB |
| To open the preview | included above | 107.0 KiB | 125 KiB |

Measured on 2026-12-22, before the split with Vite 8.3.4 and after it with Vite 8.3.7.
`apps/studio/src/bundle-budget.ts` holds the budgets. `npm run build` prints the current sizes
and fails when a step is over its budget, or when the renderer, the schema library, or a canvas
is loaded before it is needed.

## Verification and Remaining Gates

```sh
npm run build
npm run verify
npm run test:conformance
PLAYWRIGHT_BROWSERS_PATH=0 npm exec playwright install chromium
npm run test:studio:e2e
npm audit
```

Browser binaries stay in ignored node_modules; synthetic screenshots/traces stay under
ignored `.local/studio-test-results`. CI installs Chromium in its disposable environment
and runs the same browser suite. A new remote CI result is not implied by local success.

Unit and host tests cover source confinement/limits, auth/Host/Origin/write rejection,
actual launcher and custom prefix, sanitized diagnostics, draft operations and their
bounds, saves and revision conflicts, and the canvas projections against the compiler's
real OpenAPI and DDL output. Browser tests cover access denial, the Map, Data, API flow,
Frontend, Automations, and Access canvases, drafting without writing, the engine test runner,
navigation and page structure edits, save and conflict recovery on a writable host, and
320px overflow on every canvas. Preview isolation in the browser is covered: opaque
parent-DOM denial, blocked local-sink fetch, ignored forged messages, preview reload,
unsupported network documents, and the per-role navigation preview.
The 50-entity/500-field/100-screen fixture passes functional inspection. That is not a
30-sample p95 latency, memory, full WCAG, general-race, or production isolation certification.

The optional repository PostgreSQL suite requires a dedicated disposable database through
`KERANGKA_POSTGRES_URL` and creates/drops tables. Do not point it at production/shared data.
Before writable/shared preview, independently prove verified sessions, role revocation,
cross-tenant same-ID isolation, scoped query/screen/action paths, discriminator handling,
idempotency, rollback, and concurrency against the actual selected store. P2+, hosted
access, migration, publication, and production readiness are not delivered by P1.
