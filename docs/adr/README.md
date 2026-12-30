# Architecture Decision Records (ADRs)

This directory records all significant architectural, semantic, and structural decisions made for the Kerangka specification and runtimes.

| ADR | Title | Status | Date |
|---|---|---|---|
| [0001](0001-frontend-output-is-uidl.md) | Frontend Output is UIDL | Accepted | 2026-09-27 |
| [0002](0002-canonical-ir-and-single-compiler.md) | Canonical IR with a Single TypeScript Compiler | Accepted | 2026-09-27 |
| [0003](0003-expression-language-and-k1.md) | Expression Language: UIDL AST and K1 Extensions | Accepted | 2026-09-27 |
| [0004](0004-numeric-and-temporal-model.md) | Strict Numeric and Temporal Model | Accepted | 2026-09-27 |
| [0005](0005-pure-engines-and-effects.md) | Pure Engines with I/O as Effects | Accepted | 2026-09-27 |
| [0006](0006-monorepo-and-lockstep-versioning.md) | Monorepo with Lockstep Minor Versioning | Accepted | 2026-09-27 |
| [0007](0007-dual-licensing-apache-and-cc-by.md) | Dual Licensing: Apache-2.0 and CC BY 4.0 | Accepted | 2026-09-27 |
| [0008](0008-fail-closed-evaluation.md) | Fail-Closed Rules, Guards, and Permissions | Accepted | 2026-09-27 |
| [0009](0009-bounded-contexts-and-modularity.md) | Bounded Contexts as the Unit of Modularity | Accepted | 2026-09-27 |
| [0010](0010-single-aggregate-transactions.md) | Single-Aggregate Transactions and Eventual Consistency | Accepted | 2026-09-27 |
| [0011](0011-compile-time-reuse-flattening.md) | Compile-Time Reuse: Traits, Templates, and Inlining | Accepted | 2026-09-27 |
| [0012](0012-separate-deployment-topology.md) | Separate Deployment Topology Configuration | Accepted | 2026-09-27 |
| [0013](0013-package-distribution-via-npm-and-git.md) | Package Distribution via npm and Git | Accepted | 2026-09-27 |
| [0014](0014-first-class-decision-tables.md) | First-Class Decision Tables | Accepted | 2026-09-27 |
| [0015](0015-time-as-an-input-and-declarative-schedules.md) | Time as an Input: Declarative Schedules and Timers | Accepted | 2026-09-27 |
| [0016](0016-declarative-allowlisted-connectors.md) | Declarative Allowlisted Connectors | Accepted | 2026-09-27 |
| [0017](0017-ports-and-adapters-architecture.md) | Ports and Adapters with Database-Only Starter Profile | Accepted | 2026-09-27 |
| [0018](0018-layered-state-and-action-replay-offline.md) | Layered State and Action Replay Offline Sync | Accepted | 2026-09-27 |
| [0019](0019-relational-aggregate-mapping-default.md) | Relational Aggregate Mapping Default | Accepted | 2026-09-27 |
| [0020](0020-multiple-api-projections-with-rfc9457.md) | Multiple API Projections with RFC 9457 Error Parity | Accepted | 2026-09-27 |
| [0021](0021-model-diff-migrations.md) | Automated Migrations from Model Diffs | Accepted | 2026-09-27 |
| [0022](0022-effective-dated-rules.md) | Effective-Dated Rules and Decision Tables | Accepted | 2026-09-27 |
| [0023](0023-cloudevents-envelope.md) | CloudEvents Envelope for Domain Events | Accepted | 2026-09-27 |
| [0024](0024-human-tasks-and-generated-inbox.md) | Human Tasks on Workflows with Generated Inbox | Accepted | 2026-09-27 |
| [0025](0025-privacy-by-model.md) | Privacy and Compliance by Model | Accepted | 2026-09-27 |
| [0026](0026-with-and-without-ai-as-equals.md) | With and Without AI as Equals | Accepted | 2026-09-27 |
| [0027](0027-three-horizon-roadmap-governance.md) | Three-Horizon Roadmap Governance | Accepted | 2026-09-27 |
| [0028](0028-path-to-a-standard.md) | The Path to an Open Standard | Accepted | 2026-09-27 |
| [0029](0029-formal-invariants-and-machine-diagnostics.md) | Formal Invariants and Machine-Readable Diagnostics for AI Self-Healing | Accepted | 2026-09-27 |
| [0030](0030-wasm-component-model-escape-hatch.md) | WebAssembly (Wasm) as the Portable Extension Escape Hatch | Accepted | 2026-09-27 |
| [0031](0031-first-class-multitenancy-and-overlays.md) | First-Class Multi-Tenancy and Tenant Overlays | Accepted | 2026-09-27 |
| [0032](0032-zero-downtime-schema-evolution.md) | Zero-Downtime Schema Evolution via Expand/Contract | Accepted | 2026-09-27 |
| [0033](0033-tests-read-the-workspace-from-source.md) | Tests Read the Workspace from Source | Accepted | 2026-09-30 |
| [0034](0034-http-effect-queue.md) | Where a Failed Effect Goes on the HTTP Path | Accepted | 2026-09-30 |
| [0035](0035-http-event-outbox.md) | The HTTP Path Queues the Events a Run Emitted | Accepted | 2026-09-30 |
| [0036](0036-two-openapi-documents.md) | Two OpenAPI Documents, Two Meanings | Accepted | 2026-09-30 |
| [0037](0037-delivery-queue-before-dispatch.md) | The Delivery Queue Is Opened Before the Dispatch | Accepted | 2026-09-30 |
| [0038](0038-model-document-shape.md) | A Model Document Is Checked for Shape Before It Is Compiled | Accepted | 2026-09-30 |
| [0039](0039-store-predicates-push-down-only-as-a-weakening.md) | Store Predicates Push Down, but Only as a Weakening | Accepted | 2026-10-01 |
| [0040](0040-declared-read-filter-is-enforced-and-absent-means-denied.md) | A Declared Read Filter Is Enforced, and Absent Means Denied | Accepted | 2026-10-01 |
| [0041](0041-a-denied-equality-and-a-literal-list-push-down.md) | A Denied Equality and a Literal List Push Down Under the Same Two Conditions | Accepted | 2026-10-04 |
| [0042](0042-a-postgres-session-store-locks-rows-not-the-file.md) | A Postgres Session Store Locks Rows, Not the File | Accepted | 2026-10-04 |
| [0043](0043-predefined-presets-live-with-their-owner.md) | Predefined Presets Live With Their Owner, and a Template Is Used With `use` | Accepted | 2026-10-12 |
| [0044](0044-role-map-permissions-are-enforced.md) | Role-Map Permissions Are Enforced, and an Empty List Grants No One | Accepted | 2026-10-12 |
| [0045](0045-screens-are-compiled-per-request-through-uidl-recipes.md) | Screens Are Compiled per Request Through UIDL Recipes | Accepted | 2026-10-13 |
| [0046](0046-static-form-presentation-hooks.md) | Static Form Presentation Hooks and Section Titles | Accepted | 2026-10-15 |
| [0047](0047-hono-context-is-owned-by-the-host.md) | Hono Actor and Tenant Context Is Owned by the Host | Accepted | 2026-10-16 |
| [0048](0048-browser-samples-run-in-disposable-workers.md) | Browser Samples Run in Disposable Workers | Accepted | 2026-10-18 |
| [0049](0049-studio-is-an-authoring-host-not-a-second-engine.md) | Studio Is an Authoring Host, Not a Second Engine | Accepted | 2026-10-16 |
| [0050](0050-a-journey-is-a-reference-index-not-a-second-program.md) | A Journey Is a Reference Index, Not a Second Program | Accepted | 2026-10-21 |
| [0051](0051-the-studio-graph-surface-uses-a-pinned-graph-library.md) | The Studio Graph Surface Uses a Pinned Graph Library, Loaded on Demand | Accepted | 2026-10-21 |
| [0052](0052-flow-conditions-are-projections-and-role-landing-comes-from-navigation.md) | Flow Conditions Are Projections, and Role Landing Comes from Navigation | Accepted | 2026-12-03 |
| [0053](0053-the-automations-canvas-is-a-read-only-projection.md) | The Automations Canvas Is a Read-Only Projection of What the Engine Runs | Accepted | 2026-12-03 |
| [0054](0054-a-field-holds-a-value-of-its-declared-type.md) | A Field Holds a Value of Its Declared Type, and Its Bounds Measure What the Type Measures | Accepted | 2026-12-07 |
| [0055](0055-read-filters-are-checked-in-process-after-advisory-pushdown.md) | Read Filters Are Checked in Process After Advisory Store Pushdown | Accepted | 2026-12-11 |
| [0056](0056-a-caller-sets-only-the-fields-that-are-its-to-set.md) | A Caller Sets Only the Fields That Are Its to Set | Accepted | 2026-12-22 |
| [0057](0057-decimals-are-exact-in-every-engine.md) | Decimals Are Exact in Every Engine | Accepted | 2026-12-22 |
| [0058](0058-a-store-keeps-concurrent-work-apart-and-says-when-a-page-is-exact.md) | A Store Keeps Concurrent Work Apart, and Says When a Page Is Exact | Accepted | 2026-12-23 |
| [0059](0059-work-that-servers-share-is-claimed-before-it-is-done.md) | Work That Servers Share Is Claimed before It Is Done | Accepted | 2026-12-23 |
| [0060](0060-a-model-declares-the-indexes-of-its-lists.md) | A Model Declares the Indexes of Its Lists | Accepted | 2026-12-23 |
| [0061](0061-every-server-plans-the-schedules-of-its-model.md) | Every Server Plans the Schedules of Its Model | Accepted | 2026-12-23 |
| [0062](0062-a-value-is-unique-within-its-tenant.md) | A Value Is Unique within Its Tenant | Accepted | 2026-12-23 |
| [0063](0063-a-policy-reacts-through-the-job-queue.md) | A Policy Reacts through the Job Queue | Accepted | 2026-12-24 |
| [0064](0064-a-declared-create-is-the-create-of-its-entity.md) | A Declared `create` Is the Create of Its Entity | Accepted | 2026-12-24 |
| [0065](0065-a-trait-carries-permissions-and-nothing-in-it-goes-unread.md) | A Trait Carries Permissions, and Nothing in It Goes Unread | Accepted | 2026-12-25 |
| [0066](0066-a-named-type-is-enforced-where-its-value-is.md) | A Named Type Is Enforced Where Its Value Is | Accepted | 2026-12-25 |
| [0067](0067-defs-are-written-out-by-the-compiler.md) | Defs Are Written Out by the Compiler | Accepted | 2026-12-25 |
| [0068](0068-a-model-with-roles-says-who-may-do-what.md) | A Model With Roles Says Who May Do What | Accepted | 2026-12-25 |
| [0069](0069-roles-include-roles-and-a-model-can-be-closed.md) | Roles Include Roles, and a Model Can Be Closed | Accepted | 2026-12-25 |
| [0070](0070-patch-is-a-json-merge-patch.md) | `PATCH` Is a JSON Merge Patch | Accepted | 2026-12-25 |
| [0071](0071-both-hosts-serve-an-api-reference-page.md) | Both Hosts Serve an API Reference Page | Accepted | 2026-12-25 |
| [0072](0072-a-condition-for-read-filters-lists.md) | A Condition for `read` Filters Lists | Accepted | 2026-12-25 |
| [0073](0073-an-answer-holds-what-its-caller-may-read.md) | An Answer Holds What Its Caller May Read | Accepted | 2026-12-25 |
| [0074](0074-a-server-answers-under-a-base-path.md) | A Server Answers Under a Base Path | Accepted | 2026-12-25 |
| [0076](0076-a-field-says-who-may-read-it-and-set-it.md) | A Field Says Who May Read It and Set It | Accepted | 2026-12-25 |
| [0077](0077-a-missing-attribute-of-the-actor-grants-nothing.md) | A Missing Attribute of the Actor Grants Nothing | Accepted | 2026-12-25 |
| [0078](0078-a-package-carries-what-a-model-reuses.md) | A Package Carries What a Model Reuses, and `pkg install` Fetches It | Accepted | 2026-12-25 |
| [0079](0079-studio-shows-access-as-a-matrix.md) | Studio Shows Access as a Matrix and Manages Roles | Accepted | 2026-12-25 |
| [0080](0080-a-model-is-published-only-when-its-impact-is-known.md) | A Model Is Published Only When Its Impact Is Known | Proposed | 2026-12-30 |
