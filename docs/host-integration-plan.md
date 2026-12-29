# Hosted models and Studio integration

**Planning draft · 29 December 2026.** Source baseline [Kerangka 0.10.0](../packages/cli/package.json) at `bb6c855`, paired with UIDL Runtime 0.4.2 at `54a7055`. The proposed work below has no release date. Existing behavior is identified separately. The [roadmap](../PLAN.md#19-roadmap), [RFC process](../rfcs/README.md) and accepted decisions still govern changes to the specification.

A host should be able to publish a catalog, add a sign-in area and later add order processing without re-entering a product. A second site may use the same products and publish independently. A small catalog should work without a ledger, a factory model, a tenant overlay or an assistant. Start with a single public request and verify what happens when two reviewers act at once.

## Ownership and current evidence

| Boundary | What exists in this revision | Next evidence needed |
|---|---|---|
| Model | The [compiler](../packages/compiler/src/index.ts) accepts text or a parsed document. [Reusable packages](adr/0078-a-package-carries-what-a-model-reuses.md) can supply definitions, decisions and policy templates. | Compile a pinned bundle without disk access. Show dependency and compatibility changes before activating a revision. |
| Authorization | [Hono](../packages/adapter-hono/src/hono-app.ts) accepts a host resolver. [ADR-0047](adr/0047-hono-context-is-owned-by-the-host.md) covers data requests and leaves some metadata public. | A hosted application needs explicit control over discovery, retrieval and effects, including replay when access changes. Verify each endpoint and each projection. |
| Screens | [RecipeProjector](../packages/uidl-projector/src/project.ts) projects lists, forms and dashboards per request. The [Studio dependency](../apps/studio/package.json) pins `0.4.2` and the [projector](../packages/uidl-projector/package.json) declares `^0.4.2`. | Test the installed versions and public exports together. Test parameterized actions and routes with restricted views. |
| Persistence | [StorePort](../packages/ports/src/store.ts) exposes a callback transaction. The [shared store kit](../packages/ports/src/test-kits/store-test-kit.ts) and SQLite and PostgreSQL adapters are comparison points. | An edge SQL adapter is proposed. Its transaction guarantees need a separate decision and evidence on the target store. |
| Workflows | [Task timer tests](../packages/engine-ts/test/engine-timers.test.ts) cover entry, due time and cancellation on exit. [ADR-0024](adr/0024-human-tasks-and-generated-inbox.md) describes a broader inbox. | Verify assignment, generation, competing claims, expiration and a recoverable review queue before promising the full inbox. |
| Authoring | [Studio](studio/README.md) edits supported source objects. [Layout state](studio/editor-layout.md) is separate. [Automations](adr/0053-the-automations-canvas-is-a-read-only-projection.md) is a read-only projection. | Demonstrate revision-safe hosted storage, safe previews and source-backed editing. Keep the local profile working. |

Kerangka owns the model, KIR, K1, permissions, invariants, storage ports and projections. Studio is the visual authoring host. UIDL Runtime owns document and site composition, the registry, recipes and the public editor interface. The deploying host owns identities, verified request scope, model activation, site routing, caches, billing, queue consumers, credentials and external effects.

The [host embedding RFC](../rfcs/20261016-host-embedding-and-application-export.md) uses KX identifiers. The companion [UIDL proposal](https://github.com/hi-donwi/UIDL-Runtime/blob/54a7055/docs/adr/0012-host-integration-for-generated-modules-and-exported-apps.md) uses UX identifiers. The shorter K and U-R labels below identify reviewable work in this plan and UIDL Runtime's `docs/architecture/host-integration-plan.md`. They carry no wire semantics. A partial proof here does not accept either proposal.

## First integration

The prerequisites below govern the start of each review. Experiments can run in parallel. For integration follow the draft RFC order. First review verified scope (K05, KX-01), then portability (K01a, KX-03) and in-memory compilation (K03, KX-04) before integrating the adapter (K01, KX-02). A successful adapter experiment alone cannot authorize hosted writes.

| Work | Requires | Owner and scope | Evidence for review |
|---|---|---|---|
| K01a | Pinned package | Compiler and ports maintainers, KX-03 | Bundle the engine, K1, compiler, ports, Hono and projector separately and together using published entries. Compare operation identifiers and concurrent request isolation with Node. Show a Worker import path free of Node dependencies. Record any compatibility flags separately. |
| K05 | Verified host identity fixtures | Engine and Hono maintainers with host, KX-01 | Complete the [scope tests](#authority-at-every-read-and-write). Keep existing callers working. No inference from a body, header or route parameter. |
| K03 | K01a | Compiler maintainers with host, KX-04 | Compile a closed, versioned set of documents and packages. Compare KIR, diagnostics and model diffs with the existing compiler. Reject missing packages, cycles and resource overruns before activation. |
| K04 | K01a and K05 | Projector maintainers with host | Verify index, list, detail, action inputs and dashboard output from the same actor context. Validate generated documents with UIDL Runtime. Unknown actions and unbound inputs cannot dispatch. |
| K01 | K01a and a written comparison of storage and HTTP guarantees | Store maintainers with host, KX-02 | Run the [transaction matrix](#transaction-decision) for physical tables and indexed metadata. Report the full result and any strictly narrower capability separately. |
| K02 | K01 for the operations used | Ports maintainers with host | Check quarantine, outbox delivery and timer recovery against the [port scenarios](#host-adapters). Compare the bus and scheduler with their existing kits. |
| K11a | K01, K03 and K05 | Studio server maintainers with host | Prove draft persistence, conflict handling and recovery under [Studio review](#studio-review). Keep layout-only edits independent. |

**First joint check.** The host supplies a published route and a narrowly scoped visitor. UIDL Runtime supplies U-R02a and the package checks in U-R01. Submit a synthetic request twice. Two reviewers decide from the same version. Require one accepted decision, one receipt, one internal follow-up and no external contact. A link to an existing party grants neither an account nor access to its orders. On restart, recover the same result or a pending reconciliation record. Keep broader features closed if this fails.

**Portability check.** Trace transitive imports from the installed package. Start with [compiler package resolution](../packages/compiler/src/packages/resolver.ts), [commit hooks](../packages/ports/src/commit-hooks.ts) and [request identity](../packages/adapter-hono/src/idempotency.ts). Keep disk resolution and CLI imports off the Worker path. Where Web Crypto replaces a Node helper, compare existing idempotency keys and replay behavior. Check concurrent success and rollback on independent requests. A stub or externalized Node import fails the portability check.

### Authority at every read and write

1. Map one verified principal to the existing [actor](../packages/engine-ts/src/types.ts) `id`. Bind organization and workspace to an unambiguous server-owned tenant scope. Deny a missing identity or scope, including an anonymous request without an explicitly resolved visitor. Require applicable roles, unit restrictions, policy revision and effective permissions. Keep the narrow profile additive. Do not make optional legacy properties an implicit grant.
2. Distinguish a workforce session, a scoped anonymous visitor, an application account linked to a party, and an account acting for one selected subtenant. An ordinary business account can operate without a subtenant. Require one in the subtenant profile. Authenticate services and agents under explicit, revocable mandates. Reject a workforce session on an application endpoint and an application session on a workforce endpoint. Switching party or application replaces the scope.
3. Require a positive `authorizeRead` result, an effective scope and field permission. A bare `readFilter()` returning `null` cannot distinguish denial from a permitted unfiltered result. A protected binding without its required restriction is unavailable for both reads and writes. Preserve [in-process filtering](adr/0055-read-filters-are-checked-in-process-after-advisory-pushdown.md) after any advisory store optimization.
4. Check discovery as well as execution. Compare visible screen names, API schemas, MCP tool names and parameters, lookup choices, counts, aggregates, downloads and exports. Block raw discovery on protected routes until filtered discovery is available. Recheck policy after revocation, before resuming work and before returning a cached or replayed result.
5. Keep [field access](adr/0076-a-field-says-who-may-read-it-and-set-it.md), operation permission and workflow guards independent. A visible button grants no action. A claim cannot grant a transition. Every mutation goes through the authorized command path.
6. Use host-managed credential bindings. Exclude secrets from model bundles, KIR projections, UIDL, prompts, errors, logs, examples and exports. Use synthetic markers in tests to detect accidental exposure through hidden fields or tool arguments.

**HTTP review.** Test absent, malformed, matching and stale version inputs. Hono currently accepts optional version headers and reports version conflicts with 409. Review a failed explicit [If-Match precondition](https://www.rfc-editor.org/rfc/rfc9110.html#section-13.1.1) (normally 412) separately from a domain conflict. Agree how a missing mandatory precondition is reported before changing behavior. Reuse the [problem response contract](adr/0020-multiple-api-projections-with-rfc9457.md) and existing error catalog. A client must retain its draft and cannot silently overwrite a newer revision.

### Transaction decision

[ADR-0058](adr/0058-a-store-keeps-concurrent-work-apart-and-says-when-a-page-is-exact.md) requires isolation and inner rollback. [D1 batches](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch) run a prepared sequence atomically. [D1 manages transaction control](https://developers.cloudflare.com/d1/sql-api/sql-statements/#transactions) and rejects direct savepoints. These facts leave callback equivalence open.

| Comparison | Required observation |
|---|---|
| Read after write, branch on the result, roll back an inner transaction and continue the outer one | Outer changes persist, inner changes disappear. Other requests remain isolated. A captured transaction handle cannot be used after completion. |
| Conditional update misses its version, subject or scope | Include a negative control in which [a zero-row update](https://www.sqlite.org/lang_update.html) is followed by an unconditional insert. The protected path must fail inside the atomic unit. Checking counts after commit is too late. Missing and null conditions fail closed. |
| Race for the same record or the last available inventory | Exactly one eligible writer succeeds. The losing command leaves no success receipt, derived record, audit of success, timer or outbox entry. Repeat after losing the response. |
| Fail a child, a declared create, an invariant or a unique key | All required local writes roll back. Run `afterCommit` only after a successful outer commit. Reconcile external delivery using a stable effect identity. |
| Filter, sort and paginate a scoped query | Compare returned rows, totals and permission-sensitive fields with the reference stores, including nulls, concurrent changes and tenant-local uniqueness. |

If full conformance fails, hold that claim. A separate proposal could restrict a command to a single prepared batch with all local inputs, predicates and effects known up front. Unsupported operations must then fail before the first write. Such a capability needs a versioned decision, an explicit operation list and its own tests. It cannot replace the callback tests or approve hosted writes by itself.

Respect [one aggregate per action](adr/0010-single-aggregate-transactions.md) and the limited [declared create semantics](adr/0064-a-declared-create-is-the-create-of-its-entity.md). Keep journal lines with their balanced entry. Use pending states, events and reconciliation between independent aggregates. KX-06 remains open. Never compensate for a half-posted journal by treating it as a completed transaction.

### Host adapters

- **FilesPort and R2.** Keep uploaded bytes quarantined until verified. Bind the opaque reference to its owner, workspace, version and content. Recheck access on download, replacement and deletion. Test an abandoned upload and a revoked link.
- **BusPort and Queues.** Store the outbox record in the local commit. Interrupt delivery before enqueue and after an external acknowledgement. Redeliver twice and reconcile by effect identity. Expect one authorized result. In a separate run revoke the mandate before dispatch and expect no new effect.
- **SchedulerPort, Cron and Workflows.** Let the host trigger due work in UTC. Recheck generation, permission and cancellation on resume. Repeat a wake-up after a crash and ignore stale work. Keep CachePort and RealtimePort optional and scoped. A cache miss or lost notification cannot change correctness.

## Independent extensions

After the first integration and recovery check, choose only the rows needed by a host. The table identifies the first reviewable proof for each capability. Each later expansion repeats the affected checks.

| Work | Requires | Owner and first proof | What must remain closed |
|---|---|---|---|
| K06 | K02 | Compiler and files port. Propose single and multiple typed file references. Round-trip through schema, API, import and U-R04a with authorized private retrieval. | Unverified objects, replaced content, revoked downloads and raw user-supplied URLs. |
| K07 | K03 | Engine and host. Extend the existing [workflow task decision](adr/0024-human-tasks-and-generated-inbox.md). Start with two claims, one generation and a timer. Migrate an open review without losing its history. | Duplicate decisions, expired claims, stale escalations and transitions without an authorized reviewer. |
| K10 | K03 | Model and package maintainers. Begin with independent catalog, sales, inventory and ledger fixtures. Pin units, decimal precision, effective dates and rounding. Follow with purchasing, production and inspection. | Implicit activation of policies, connectors or sample data. A sales package must not pull in manufacturing or a full ledger. |
| K11b | K11a, U-R02 and U-R07a | Studio and UIDL maintainers. Edit a multi-page draft and preview two audiences. Prove a second site can be withdrawn while the first remains open. | Publishing from preview, cross-site edits or changes to a source the editor cannot safely encode. |
| K12 | K07 | Model and projection maintainers. Add optional, versioned workflow and evidence packages. Run a manual review first, then compare scoped assistance with the same inputs. | Autonomous privilege escalation, unsupported claims, unreviewed effects and unbounded retries. |
| K08 | K05 and a verified application session | Engine and host. Prove logical isolation for two subtenants before evaluating [overlays](adr/0031-first-class-multitenancy-and-overlays.md) under KX-05. | Weaker permissions, invalidated base invariants and silent routing to another database. |
| K11c | K11b and U-R07b | Studio maintainers. Round-trip one supported property from the shared editor to a source revision and back. Extend per capability with keyboard and conflict tests. | Unknown source loss, deep imports and direct editor persistence to the business store. |
| K09 | Separate extension and security review | Extension maintainers. Evaluate the [Wasm decision](adr/0030-wasm-component-model-escape-hatch.md) with resource, determinism and capability tests. | Ambient credentials, unrestricted I/O or making custom code a prerequisite for hosted applications. |

**Model lifecycle.** Resolve exact package versions and validate the dependency graph. Compare the old base, local adjustments and proposed base. Simulate data migration and policy changes under each affected scope. Pin the compiler, model, KIR, views and dependencies for each revision. Let the host select an immutable revision after review. Never bake session grants into KIR. Retain the prior revision, outstanding work and the recovery procedure. Block removal while payments, reservations or historical references still require the package.

**Manufacturing proof.** Start with the business cases from UIDL Runtime's `factoryAbc` and Meridian fixtures. Derive the authoritative model in Kerangka. Keep example UI state and calculations out of the model import. Reuse a catalog item in a sales order. Reserve stock, plan the remainder against an effective bill of materials, receive components and release only the quantity that passed inspection. Ship partially, cancel the balance and post a balanced invoice exactly once. A later posting failure must leave a recoverable accounting state without repeating shipment. Treat capacity scheduling, lot recall and period close as additional proofs. Evaluate any new rule or numeric semantics through KX-09 and [exact decimals](adr/0057-decimals-are-exact-in-every-engine.md).

**Optional assistance.** Following [ADR-0026](adr/0026-with-and-without-ai-as-equals.md), a model can represent a playbook, mission, dependent steps, evidence, artifact revisions and decisions through ordinary versioned entities. Include synthetic sales, campaign, research and experiment examples. Require an acyclic plan, a bounded mandate and explicit handoffs. Derive authorized MCP tools from the model. Research can read approved evidence only. Treat retrieved text as data with no authority to call a tool. Invalidate dependent results when a source or price changes. The host owns inference, budgets, retries, scheduling and enforcement of the model's approval requirements. A public answer or private order lookup needs no mission package.

### Assisted work and human review

For K12, test a playbook with two dependent steps and an independently reviewed artifact. Link step attempts to their evidence and to the exact revision approved under K07. Apply K1 rules and the same read filters as the human path. Pause for a fresh decision when a relevant input, recipient or proposed action changes. A retry reuses the effect identity. Cancellation or a smaller mandate must prevent further effects.

| Synthetic input | Permitted result | Stop or repeat the review when |
|---|---|---|
| Sales request and an effective price list | A draft offer with amounts calculated by model rules | Price, stock, discount authority or recipient changes |
| Campaign brief and a permitted segment | Reviewed copy and a proposed delivery list | Consent changes, a recipient is suppressed or a retry could contact someone twice |
| Research question and conflicting sources | A comparison with scoped citations, dates and unresolved claims | Evidence is inaccessible, revoked or too weak for the conclusion |
| Product experiment with a baseline and two runs | A versioned comparison of measurements, assumptions and uncertainty | A metric definition changes, a run fails or evidence cannot be reproduced |

## Studio review

1. **K11a.** Keep source revisions and [editor layout revisions](studio/editor-layout.md) independent. Evaluate a proposed `StudioStoragePort` for opening, checking, saving and restoring authorized drafts. For a D1 host, compare and swap each authorized revision in D1 without writing local files. A stale draft returns the existing conflict response and retains the user's input. No server path or storage credential enters the document. Review concurrent saves, stale layout edits, revoked access and recovery across two users. Leave the [local security profile](studio/security.md) intact.
2. **K11b.** Resolve bindings across model contexts using the compiler. Connect Frontend and PageStructure to the controlled editor and UIDL's validated site manifest. Store source references through existing draft operations. Keep the authoring identity separate from the preview actor. Preview can only narrow access and must not submit, publish or trigger an effect. Block unresolved references across contexts.
3. **Automation editing.** Preserve [ADR-0053](adr/0053-the-automations-canvas-is-a-read-only-projection.md) until a follow-up authoring decision defines source operations for schedules, policies and timers. Project playbooks only after K12. After that decision, K11b should demonstrate saving an inactive draft and simulating its effects without changing live schedules. The canvas does not store a second executable graph.
4. **K11c.** Use the public UIDL editor contract and the [capability matrix](studio/canvas-capability-matrix.md) for layout, properties, bindings, events, repeats, responsive rules, visibility and themes. A change requires a stable source pointer, accessible control, validation result and round trip. Preserve unsupported declarations as source-only.

## Shared acceptance cases

Use the same synthetic inputs and case names in the peer plan. The tests below concern the model and server. UIDL tests the corresponding user-visible outcome. The host checks both against one release and scope.

| Case | Server observation |
|---|---|
| Public request | A duplicate submission and two concurrent reviewers yield a single authorized result. The public receipt cannot retrieve the submitted data. |
| Two sites | Publishing or withdrawing one site cannot change the other's generation, the product identifier or a pending order. A newly added cost field stays private. |
| Party switch | A buyer can reorder, a finance user can read approved invoices, and an unrelated party can do neither for the first party. Recheck counts, exports, discovery, downloads and delayed work. |
| Concurrent drafts | A stale source save fails. A layout save does not overwrite source. A preview cannot write. |
| Inventory race | Competing orders cannot reserve the same stock. A retried shipment produces one posting. An unbalanced entry leaves no lines. |
| Package upgrade | A new optional field preserves local labels and history. A conflicting type or permission change blocks activation. |
| Tenant change | Two tenants reuse a record number. A member switches tenant and loses the old mandate. Cache, keys, exports, search, jobs and recovery stay scoped. |
| Assistance disabled | No model request is needed for ordinary work. On opt-in, public answers use released facts, private order status uses an authorized read, and internal proposals require a separate decision. |

## Release evidence

| Evidence | What the reviewer can conclude |
|---|---|
| Source checkout or SQLite-backed D1 test double | Record the exact revision, skipped cases and differences from memory, SQLite and PostgreSQL. This demonstrates local behavior only. |
| Packed candidate | Install the exact artifact into a clean consumer. Verify public imports, KIR output, operation identity, dependencies and the declared Worker profile. Record whether the artifact has been published. |
| Worker with a real D1 binding | Run the same candidate against isolated synthetic data. Exercise both storage layouts, the transaction matrix, retry after failure and recovery. Withhold any guarantee with a failing, skipped or untested case. |

- Record the source revision, tarball digest, resolved dependency tree, KIR format, engine, projector, UIDL package, document version and registry fingerprint for each candidate (KX-10). Verify compatibility with the previously supported pair before changing pins.
- Run the affected package tests, `npm run verify`, `npm run test:conformance` and `npm run test:public-package` for implementation changes. Add the appropriate database, Worker and `npm run test:studio:e2e` runs on capable hosts. Mark unavailable environments untested. Keep negative tests, recovery evidence and rollback instructions with each result.
- Treat KX-08 typed import and KX-07 standalone export as separate proposals. Export requires the peer host shell (UX-05), scoped data import, regeneration boundaries and a clean install from published artifacts. A hosted site does not depend on export.
- Review changes to shared formats, authorization, persistence guarantees or error semantics with Kerangka, UIDL Runtime and host maintainers. Version agreed changes before use. A browser bundle, a local simulator or one store passing alone cannot establish production readiness.
