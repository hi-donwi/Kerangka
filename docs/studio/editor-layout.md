# Studio Editor Layout 0.1

Status: implemented host-local sidecar for canvas card positions. This is editor metadata,
not a Kerangka model, a UIDL document, or an execution format.

## Why a sidecar

A card position is a fact about looking at a projection, not about what the application
means. Writing it into a Kerangka or UIDL source would make a cosmetic drag look like a
model change, advance the source revision, and risk reformatting author text. The
source bundle's [`editor.positions`](../../spec/studio/source-bundle.schema.json) is the
same `{ x, y }` map, but a bundle file is a transport envelope, not a place the host can
update on every drag. Studio therefore stores that map in a host-managed sidecar with its
own revision.

## Location and shape

The path is fixed and host-owned: `.kerangka-studio-editor.json` at the project root.
No request may choose another path. The project reader skips dotfiles, so the sidecar can
never be read as an authored source or appear in `bundle.sources`.

```json
{
  "kind": "kerangka.studio.editor",
  "version": "0.1",
  "positions": {
    "map:table:Request": { "x": 680, "y": 0 },
    "erd:Request": { "x": 40, "y": 80 }
  }
}
```

`positions` is exactly the map described by the source-bundle schema: at most 2,000 keys,
each 1–256 characters, each value exactly `{ x, y }` with finite coordinates within
±1,000,000. The `__proto__`, `constructor`, and `prototype` keys are refused. The whole
file is at most 256 KiB.

Keys are canvas-scoped so one id cannot mean two cards (see `apps/studio/src/layout-keys.ts`):

| Key | Card |
|---|---|
| `map:screen:<screen-id>` | A screen on the Map canvas |
| `map:api:<entity>` | An API group on the Map canvas |
| `map:table:<entity>` | A table on the Map canvas |
| `erd:<entity>` | A table on the Data canvas |
| `frontend:gate` | The session gate on the Frontend canvas |
| `frontend:role:<role>` | A role on the Frontend canvas (`*` for a model that declares none) |
| `frontend:screen:<view-id>` | A screen on the Frontend canvas, by view id (an authored page by its screen id) |
| `automation:<kind>:<name>` | A card on the Automations canvas: a schedule, timer, operation (`Entity.operation`), event, policy, or connector |
| `workflow:<entity>:<state>` | A workflow state (reserved for a later canvas) |
| `journey:<journey-id>:<step-id>` | A journey step (reserved for a later canvas) |

The API flow canvas lays out its steps from the endpoint itself and stores no positions.
A new canvas view must add a namespace rather than reuse a bare source id. Keys that no
canvas reads any more are kept as written; the 2,000-key bound applies to all of them.

## Revision and concurrency

The revision is a SHA-256 over the canonical, key-sorted map with an editor-specific
domain prefix. It is **not** `StudioBundle.revision`: a layout-only write must leave the
source revision untouched, and a model save must not invalidate a layout.

Layout writes are compare-and-swap. A request carries `expectedRevision`; a stale write
returns `409` with `code: "STUDIO_EDITOR_CONFLICT"` and the winning positions instead of
overwriting them. Writes are queued per project, so two requests cannot interleave inside
one process.

## Transport

| Method | Path | Meaning |
|---|---|---|
| `GET` | `<prefix>/api/editor` | Read `{ revision, positions }` |
| `POST` | `<prefix>/api/editor` | Apply `{ expectedRevision, positions }` |

Both require the loopback host and bearer capability used by every other Studio endpoint.
`POST` returns `501` when the host was not started writable; `GET` remains available.
Malformed requests and malformed sidecars are refused with `STUDIO_EDITOR_REQUEST` and
`STUDIO_EDITOR_INVALID` respectively (HTTP 422), never repaired silently.

## Filesystem safety

Reads reject symlinks, non-regular files, files with more than one hard link, and paths
outside the project root, and cap both the stat size and the descriptor read. Writes use a
same-directory temporary file, sync it, then rename over the target. A rename replaces the
link rather than following it, so a symlink that appears after the preflight check cannot
redirect the write.

## Known limits

- Positions are host-local. Source bundle export and import still carry authored sources
  only; sharing a layout across machines needs a reviewed bundle-contract change.
- The sidecar is not a source of truth for anything else. Deleting it loses layout, not
  application behavior or authored text.
- The canvas still renders computed positions when the sidecar is absent or unreadable;
  only persistence is unavailable.
