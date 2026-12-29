# Canvas Authoring Capability Matrix

**Status:** Contract inventory for the first canvas implementation increment. This is not a claim that every listed value already has a GUI editor.

## Kerangka model contract

The compiler remains authoritative for model structure and semantics. Studio's form coverage must be generated or checked against the public compiler API, not inferred from compiled KIR or a second Studio-only schema.

The compiler exports these key inventories from `@kerangka/compiler`:

| Scope | Public inventory | Current editor interpretation |
|---|---|---|
| Model root | `ROOT_KEYS` | Model-level cards/forms or explicit source-only status |
| Entity | `ENTITY_KEYS` | Entity card and nested declarations |
| Field | `FIELD_KEYS` | Typed field editor; preserve shorthand/object source form |
| Workflow | `WORKFLOW_KEYS` | Model-owned state machine fields |
| Transition | `TRANSITION_KEYS` | Source-backed state transition editor; connector is a projection |
| Action | `ACTION_KEYS` | Model-owned action fields; no Studio execution semantics |
| Rule | `RULE_KEYS` | Rule form validated by the compiler |
| Rule version | `VERSION_KEYS` | Versioned rule form validated by the compiler |
| View | `VIEW_KINDS`, `VIEW_KEYS` | View forms with recipe ownership preserved |
| Invariant | `INVARIANT_KEYS` | Invariant form validated by the compiler |
| Template instance | `TEMPLATE_INSTANCE_KEYS` | Template references and parameters; expansion remains compiler-owned |

The `ROOT_KEYS` inventory currently contains: `kerangka`, `app`, `$schema`, `meta`, `roles`, `lint`, `multitenancy`, `packages`, `types`, `contexts`, `traits`, `entities`, `queries`, `events`, `policies`, `decisions`, `defs`, `schedules`, `extensions`, `views`, `navigation`, and `examples`.

`modelSchema()` is a structural contract and currently agrees with the compiler's root-key inventory. It is deliberately permissive for unknown nested declaration properties, and its nested descriptions do not enumerate every accepted entity/view/action field. Therefore, the model schema alone is not a complete form descriptor for every Kerangka construct. Before claiming complete model forms, the next implementation slice must either consume compiler-owned descriptors for every scope or add an explicit, reviewed compiler public contract. Unknown or unsupported declarations must remain intact and visibly source-only.

The implementation exposes `VIEW_KEYS`, `VIEW_KINDS`, `INVARIANT_KEYS`, and `TEMPLATE_INSTANCE_KEYS` through the public compiler package root. Tests pin their values to the structural validator; Studio must consume these exports rather than private compiler paths.

## UIDL Runtime contract

Studio pins `uidl-runtime@0.4.2` in its manifest and lockfile. The
[upstream version test](https://github.com/hi-donwi/UIDL-Runtime/blob/54a7055/packages/core/src/__tests__/version.test.ts)
checks that `UIDL_RUNTIME_VERSION` matches the package release. The document
specification version and registry fingerprint are separate compatibility inputs.

The public `DocumentSchema` currently exposes document fields:

`$schema`, `version`, `id`, `name`, `route`, `theme`, `presentationPreset`, `layout`, `state`, `dataSources`, `definitions`, `root`.

The `UIDLNode` contract currently exposes node fields:

`id`, `type`, `name`, `props`, `style`, `children`, `slots`, `responsive`, `visibility`, `bindings`, `events`, `repeat`, `ref`, `componentId`, `themeRef`, `testId`.

The installed `defaultRegistry` currently contains 38 widget manifests. Its public fields useful to an authoring host are `type`, `category`, `acceptsChildren`, `defaultProps`, `propDescriptors`, `propSchema`, `slots`, `events`, `eventDescriptors`, and `hideFromPalette`. React component functions and `toTailwind` functions are not serializable editor metadata and must not cross the host boundary.

`propDescriptors` describe component properties and their primitive/editor hints. They do not cover document fields or all node-level properties such as `style`, `responsive`, `visibility`, `bindings`, `events`, or `repeat`. Those need their own schema-backed forms or an explicit source-only reason. The runtime exports `DocumentSchema` and the `UIDLDocument`/`UIDLNode` types, but does not export `NodeSchema` as a package-root value; a typed public node-editor descriptor may be required before the complete node-form catalog is built.

## Studio metadata contract

`apps/studio/src/editor-catalog.ts` is built from the installed public `defaultRegistry`, not from a copied widget catalog. The generated trusted asset now preserves each manifest's category, child/slot capabilities, property descriptors/schema, events/event descriptors, defaults, and palette visibility. The server-side `EditorCatalog` type remains additive and accepts older test fixtures that omit the new optional metadata.

The current property inspector renders `propDescriptors`; this metadata pass-through does not by itself implement GUI controls for every document/node field or event. Coverage must not be marked complete until each field has a source-mapped draft operation, accessible control, validator path, and round-trip test, or a concrete reason why it is read-only/source-only.

## Canvas projection and layout persistence

The canvas is a projection of source-owned objects, not an executable graph. A projected card must retain a relative source path and source pointer (or another stable identifier already owned by that source); edits must dispatch through the existing source-aware draft operations and validation. A typed link is valid only when it represents a reference or relationship present in Kerangka, UIDL, or an accepted journey source. Drawing an edge must not create an unowned action, guard, role, or business effect. Journey links remain references, not execution instructions.

The schema permits optional `editor.positions`, keyed by editor reference, and documents those coordinates as editor-only state. Studio now persists that same map in a host-owned sidecar at a fixed path (`.kerangka-studio-editor.json`), with a separate editor revision and compare-and-swap. A layout write never advances `StudioBundle.revision`, never rewrites a source, and never appears in `bundle.sources`. See [editor-layout.md](editor-layout.md) for the contract, limits, and filesystem rules.

The sidecar is host-local: source bundle export/import still carries authored sources only. Sharing layout across machines remains a future, separately reviewed bundle-contract change. Canvas coordinates must never be written into Kerangka or UIDL sources.

## Proposed hosted editor checks

The [hosted authoring plan](../host-integration-plan.md#studio-review) pairs
Studio milestones with the public UIDL Runtime editor. Each row describes
future evidence. Keep the existing local storage and preview limits until its
replacement passes the applicable security review.

| Studio review | Public input | Demonstration |
|---|---|---|
| K11a | Existing document schema and registry | Concurrent editors keep separate source and layout revisions. A stale write fails and an authorized recovery preserves the other revision. |
| K11b | U-R02 site composition and U-R07a controlled document | Resolve a page to its source, edit one binding and compare two preview audiences with effects disabled. Round-trip an unsupported property unchanged. |
| K11c | U-R07b node and document descriptors | Check the descriptor inventory against the installed package. Verify keyboard editing, undo, optimistic save and external revision conflict handling. Mark each unsupported capability source-only. |

## Evidence and gates

- `apps/studio/src/editor-catalog.test.ts` checks that the public UIDL document/node field inventory is stable and that the emitted widget catalog preserves every serializable registry descriptor.
- The same test checks that public Kerangka root keys and `modelSchema()` stay aligned.
- Focused verification: `npm test -- apps/studio/src/editor-catalog.test.ts`.
- Layout persistence is covered by `packages/studio-server/test/editor-state.test.ts` (empty read, fixed path, source-revision isolation, stale and concurrent conflicts, bounds, path smuggling, symlink refusal, read-only host) and `apps/studio/src/layout-keys.test.ts`.
- Full form coverage, compiler-owned nested descriptors, a unified typed canvas projection, and new source creation remain future gates; no new source-bundle version or execution capability is introduced by this increment.
