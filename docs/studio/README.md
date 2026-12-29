# Kerangka Studio

Status: CP0 accepted on 2026-10-16. The console is now a set of node canvases (Map, Data,
API flow, Frontend, Automations, and Access) over the same source bundle; see [The Canvas Console](#the-canvas-console)
and the [launch guide and verified boundary](read-only.md). P0 design acceptance and local
tests are not production-readiness or writable/shared-preview approval.

## The Canvas Console

Every canvas reads the compiler's own outputs for the open source bundle: the model, the
generated OpenAPI document, and the generated PostgreSQL DDL. No canvas keeps a second copy
of the model, and every edit is a draft operation applied by the host to the source text.
A draft never touches disk; **Save** writes it only on a host launched writable, and only
when the file on disk still has the revision the draft started from.

| Canvas | Shows | Edits |
|---|---|---|
| Map | Screens, the API group each one calls, and the table behind it | None; opens the other canvases |
| Data | Tables with columns, keys, generated system columns, and references | Add a table; add, change, or delete a column |
| API flow | Each generated endpoint as steps (request, find record, access, state check, validate, change, respond) with the refusals each step can return | Access grants, transitions, and entity rules; a test runner sends a synthetic record and actor to the engine |
| Frontend | How a person moves through the app (ADR-0052): the host's session gate, each role and the screen it lands on, the routes `navigation` gives it, the list that opens each form, and the actions a form offers by state. A route the host will refuse is drawn as a refusal, and a screen no role reaches is marked. Preview mode draws each screen with synthetic records in the isolated frame, as a chosen role sees its navigation | `navigation`: add or remove a list or dashboard, reorder entries, and show an entry to some roles or to every role. Page structure: a list's columns and the form a row opens, a form's sections and their titles; each can return to its default |
| Automations | What runs without a person (ADR-0053): schedules and timed transitions, the operations they start, the events each operation emits, the policies that react to them, and the connectors it calls. What a policy runs, a listener, or a connector is marked when the model lacks it; a schedule or a timer that runs an operation the model lacks does not compile | None; read-only in this phase, edited in source |
| Access | The access matrix of the compiler (ADR-0079): each entity's operations, fields with their own permissions, actions, and transitions, for a caller with no role and for each role. A cell says Yes, No, or If, and why | The grant behind a cell, where it is written; roles, their description and includes; rename and delete with the places listed first; open or closed, with the difference shown first |

The draft operations behind those edits are `addEntity`, `addEntityField`, `setEntityField`,
`removeEntityField`, `setEntityRule`, `removeEntityRule`, `setEntityPermission`,
`setTransition`, `setNavigation`, `setFormSections`, `setListColumns`, `setListOpen`,
`setTraitPermission`, `setFieldPermission`, `setRunRoles`, `addRole`, `setRole`, `renameRole`, `deleteRole`, and
`setAccessMode`. Each one is bounded and validated by the host before it is applied, and
the compiler then checks the result; problems appear in the toolbar, and undo returns to
the previous draft. Card positions are kept in the [editor layout](editor-layout.md).

The toolbar also exports the open project as one bundle file, unsaved changes included, and imports
such a file as an unsaved change. See [Studio local profile](read-only.md#source-and-inspection-boundaries).

Known limits of this phase:

- The test runner exercises transitions and actions only. The engine's scenario runner does
  not execute generic create, read, update, or delete, and it does not enforce field rules.
- A table cannot be deleted and a column cannot be renamed from the canvas. List-shaped
  fields and YAML entries are edited in source; a YAML model opens read-only.
- The Frontend canvas stores no decision of its own. "Signed in?" is the host session
  (ADR-0047) and is not edited; who may open a screen is the entity's permissions, edited on
  the API flow; the actions a form offers are its workflow transitions. This canvas writes
  `navigation` and the page structure of declared list and form views (`columns`, `open`,
  `sections`, `sectionTitles`). A screen generated without a view of its own is arranged by
  declaring one, and a dashboard's KPIs are edited in source.
- The Frontend preview is static and read-only. It runs in a sandboxed frame with an opaque
  origin, no network, and a fixed component catalog; handlers are removed and every input is
  disabled. A document outside that catalog stays source-only. "Preview as" filters the
  shell's navigation links for one role (ADR-0052) and authorizes nothing: where the host
  would refuse the screen to that role, the preview says so. Per-role screens are projected
  only within a budget of 200 documents and 768 KB; a larger model previews every entry and
  says so.
- The Automations canvas draws the keys the engine runs (`schedules`, transition `after` and
  `timer`, `emit`, `policies`, `extensions` and `call`) and runs none of them. It proposes no
  edit yet, and it does not draw task overdue escalations or decision tables.
- The Access canvas needs an inspection, which a workspace of contexts does not have yet. It edits JSON sources in a
  writable session only. A grant from a template or a package, and a condition written as a tree, are shown and not
  edited. A delete is refused for a role that a condition asks for.
- The previous workbench (source explorer, page designer, journey and workflow canvases,
  and Context map) was removed. The server keeps its journey contracts, and the preview
  isolation browser tests now run against the Frontend canvas.

## Decisions and Artifacts

| Artifact | Purpose |
|---|---|
| [Read-only guide](read-only.md) | Launch, implemented profile, verification, and unsupported/remaining gates |
| [Console design](design.md) | Canvas structure, tokens, responsiveness, and accessible states |
| [Editor layout](editor-layout.md) | Where canvas card positions are kept and how they are revised |
| [Hosted authoring plan](../host-integration-plan.md#studio-review) | Proposed storage and revision checks, multi-page preview and the public UIDL editor dependency. Existing local permissions still apply. |
| [ADR-0049](../adr/0049-studio-is-an-authoring-host-not-a-second-engine.md) | Ownership, source-backed reuse audit, app/service boundaries, and graph strategy |
| [Source-bundle contract](source-bundle.md) | Version, raw sources, page ownership, routes, revisions, and validation stages |
| [JSON Schema](../../spec/studio/source-bundle.schema.json) | Offline structural authoring envelope, distinct from runtime/authorization validation |
| [Security model](security.md) | Threats, enforcement owners, acceptance tests, resource budgets, and execution gates |
| [Contract tests](../../packages/cli/test/studio-contract.test.ts) | Positive/negative envelope fixtures and pure-engine approval semantics |
| [Approval model](../../packages/cli/test/fixtures/studio/approval.kerangka.json) | Small synthetic employee/manager model using existing syntax |

## First Target

The first fixture is a synthetic request workflow used to exercise the local authoring
and preview boundaries. It is one example model; it does not define Kerangka's application
scope. Studio features depend on the model and the capabilities currently supported by each
canvas. The future application host uses Hono's host-resolved context; Node may host local
compiler and file jobs but the Node sidecar is not presumed to have Hono's KX-01 boundary.

The reference integration target is a disposable PostgreSQL database and a verified
host session, subject to the actual deployment target's version selection. P0 opens
no connection. SQLite/memory remain options for a synthetic local preview, not substitutes
for proving the chosen production store. PostgreSQL results do not certify D1 or any
other adapter.

## Acceptance Scope

| Scenario | Required outcome | Evidence stage |
|---|---|---|
| Create and submit | An employee creates only their own draft and submits it | Pure-engine fixture tests in P0; direct HTTP proof before writable preview |
| Approve/reject | A different manager transitions a submitted request | Model fixture; complete UI/API journey in P3 |
| Denials | Employee/anonymous approval, self-approval, another employee's submit, and invalid state are denied | Pure-engine fixture tests; host/API denial and revocation tests remain required |
| Bypass prevention | Generic update/delete are closed; create cannot pre-approve | Model permission fixture; real handler/store enforcement is not certified by unit tests |
| Model editing | Add one optional field and inspect form/API/SQL impact | P2, not implemented in P0 |
| Presentation | Change form sections and navigate generated list/form | P2/P3; arbitrary route/page authoring is P4 |
| Save/export | Preserve source, detect external revision conflicts, and recompile without Studio | P2/P3, not implemented in P0 |
| Isolation | No real connector, production record, secret, or external effect in preview | P1 security tests and separate integration gate |

The fixture intentionally grants read to both demonstration roles in a single synthetic
application. It does not promise employee-private reads, tenant isolation, session security,
or production-ready identity policy. Those policies must be designed and tested at the
host/store gate; do not deploy the fixture as an identity or tenant-isolation template.
There are no connector calls, timers, emails, or external side effects in the fixture.

## Verification

From the repository root, with Node 22 and the lockfile-installed dependencies:

```sh
npm ci --ignore-scripts
npm test -- packages/cli/test/studio-contract.test.ts test/adr-index.test.ts
npm run build
npm run verify
npm run test:conformance
npm audit
```

Ajv `8.20.0` is a pinned, MIT-licensed **dev-only** dependency for independent JSON Schema
2020-12 validation. It adds no business/runtime dependency and uses no remote schema loader.
The P0 contract/engine fixture tests do not mutate source, apply DDL, start a server,
authenticate a user, or prove a browser sandbox. Repository-wide verification also runs
the existing adapter, HTTP, and sidecar test harnesses. If `KERANGKA_POSTGRES_URL` is set,
it must name a dedicated disposable test database: the existing PostgreSQL integration
suite creates and drops tables. Never point it at production or a shared application database.
A schema-valid envelope may deliberately contain an unfinished draft; validation stages
in the contract decide whether it can compile, preview, or release.

## CP0 Review

The owner accepted the delivered P0 design on 2026-10-16 and authorized P1 read-only work:

- [x] Accept ADR-0049, reuse boundaries, and reserved app/service locations.
- [x] Accept source-bundle 0.1, JSON/YAML scope, and page ownership rules.
- [x] Accept the threat model, budgets, and enforcement/test ownership.
- [x] Accept the synthetic fixture's scope and the remaining direct API/browser criteria.
- [x] Confirm P1 read-only scope; estimates remain indicative, not staffing/date commitments.

CP0 acceptance permits a separately scheduled P1 read-only explorer, not P2 source writes,
hosted access, database changes, or release. P1 can use synthetic data without waiting for
the entire multi-tenant RFC. Writable/shared preview additionally requires authenticated
host-to-store isolation, revocation, idempotency, rollback, and concurrency evidence.

Acceptance of this design does not activate a live environment or authorize publication.
