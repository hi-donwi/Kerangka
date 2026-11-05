import { createHash, randomBytes } from "node:crypto";
import { lstat, open, realpath, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  StudioError,
  type EditorSaveRequest,
  type EditorState,
} from "./contracts.js";

/**
 * Editor-only canvas layout, stored beside the project.
 *
 * A card position is not a source. Writing one must never rewrite a model, bump the
 * source revision, or appear in a source bundle: the canvas is a projection, and its
 * layout is metadata about looking at the projection. The file is therefore a
 * host-owned sidecar with its own revision and compare-and-swap, not a field inside
 * Kerangka or UIDL source and not part of `StudioBundle.revision`.
 *
 * The path is fixed. No request can choose it, and the project reader skips dotfiles,
 * so the sidecar can never be mistaken for an authored source.
 */
export const EDITOR_PATH = ".kerangka-studio-editor.json";
export const EDITOR_BYTES = 256 * 1024;
export const EDITOR_POSITIONS = 2000;
const EDITOR_KIND = "kerangka.studio.editor";
const EDITOR_VERSION = "0.1";
const COORDINATE_LIMIT = 1_000_000;
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface EditorSaveResult {
  status: "saved" | "conflict";
  state: EditorState;
}

const inside = (root: string, path: string) => {
  const part = relative(root, path);
  return part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The revision of a layout map.
 *
 * The key order is sorted so two maps with the same cards have the same token even when
 * they arrived in a different order. The domain prefix keeps this token from ever
 * equaling a source revision by accident.
 */
export function editorRevision(positions: Record<string, { x: number; y: number }>): string {
  const hash = createHash("sha256");
  hash.update(`${EDITOR_KIND}/${EDITOR_VERSION}\n`);
  for (const key of Object.keys(positions).sort()) {
    const position = positions[key]!;
    hash.update(`${key.length}:${key}:${position.x},${position.y}\n`);
  }
  return `sha256:${hash.digest("hex")}`;
}

/**
 * Strictly parse an untrusted layout map.
 *
 * Bounds are part of the contract, not a later cleanup: a layout is small, and accepting
 * an unbounded map would turn a cosmetic write into a memory and disk budget.
 */
export function parseEditorPositions(value: unknown): Record<string, { x: number; y: number }> {
  if (!isRecord(value)) throw new StudioError("STUDIO_EDITOR_REQUEST");
  const entries = Object.entries(value);
  if (entries.length > EDITOR_POSITIONS) throw new StudioError("STUDIO_EDITOR_REQUEST");
  const positions: Record<string, { x: number; y: number }> = Object.create(null) as Record<
    string,
    { x: number; y: number }
  >;
  for (const [key, raw] of entries) {
    if (key.length < 1 || key.length > 256 || RESERVED_KEYS.has(key))
      throw new StudioError("STUDIO_EDITOR_REQUEST");
    if (!isRecord(raw)) throw new StudioError("STUDIO_EDITOR_REQUEST");
    const keys = Object.keys(raw);
    if (keys.length !== 2 || !keys.includes("x") || !keys.includes("y"))
      throw new StudioError("STUDIO_EDITOR_REQUEST");
    const x = raw.x;
    const y = raw.y;
    if (typeof x !== "number" || !Number.isFinite(x) || Math.abs(x) > COORDINATE_LIMIT)
      throw new StudioError("STUDIO_EDITOR_REQUEST");
    if (typeof y !== "number" || !Number.isFinite(y) || Math.abs(y) > COORDINATE_LIMIT)
      throw new StudioError("STUDIO_EDITOR_REQUEST");
    positions[key] = { x, y };
  }
  return positions;
}

function emptyState(): EditorState {
  const positions: Record<string, { x: number; y: number }> = Object.create(null) as Record<
    string,
    { x: number; y: number }
  >;
  return { revision: editorRevision(positions), positions };
}

function parseDocument(text: string): EditorState {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new StudioError("STUDIO_EDITOR_INVALID");
  }
  if (!isRecord(value)) throw new StudioError("STUDIO_EDITOR_INVALID");
  const keys = Object.keys(value);
  if (keys.some((key) => !["kind", "version", "positions"].includes(key)))
    throw new StudioError("STUDIO_EDITOR_INVALID");
  if (value.kind !== EDITOR_KIND || value.version !== EDITOR_VERSION)
    throw new StudioError("STUDIO_EDITOR_INVALID");
  let positions: Record<string, { x: number; y: number }>;
  try {
    positions = parseEditorPositions(value.positions);
  } catch {
    // The request parser reports a request error; a file on disk is a host-state error.
    throw new StudioError("STUDIO_EDITOR_INVALID");
  }
  return { revision: editorRevision(positions), positions };
}

async function readEditorFile(root: string): Promise<EditorState> {
  const target = join(root, EDITOR_PATH);
  let info;
  try {
    info = await lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
    throw new StudioError("STUDIO_EDITOR_INVALID");
  }
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1)
    throw new StudioError("STUDIO_EDITOR_INVALID");
  if (info.size > EDITOR_BYTES) throw new StudioError("STUDIO_EDITOR_INVALID");
  if (!inside(root, await realpath(target))) throw new StudioError("STUDIO_EDITOR_INVALID");

  const handle = await open(target, "r");
  try {
    const opened = await handle.stat();
    if (
      opened.dev !== info.dev ||
      opened.ino !== info.ino ||
      opened.nlink !== 1 ||
      !opened.isFile() ||
      opened.size > EDITOR_BYTES
    )
      throw new StudioError("STUDIO_EDITOR_INVALID");
    const buffer = Buffer.alloc(EDITOR_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > EDITOR_BYTES) throw new StudioError("STUDIO_EDITOR_INVALID");
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length));
    } catch {
      throw new StudioError("STUDIO_EDITOR_INVALID");
    }
    return parseDocument(text);
  } finally {
    await handle.close();
  }
}

const writeQueues = new Map<string, Promise<void>>();

/**
 * Write the layout atomically, beside the target and then renamed over it.
 *
 * A rename replaces the link, never what it points at, so a symlink that appears after
 * the preflight check cannot redirect the write. The temporary file is synced before the
 * rename, so a crash leaves either the previous layout or the whole new one.
 */
async function writeEditorFile(root: string, state: EditorState): Promise<void> {
  const target = join(root, EDITOR_PATH);
  let mode = 0o644;
  try {
    const before = await lstat(target);
    if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1)
      throw new StudioError("STUDIO_EDITOR_INVALID");
    mode = before.mode & 0o777;
  } catch (error) {
    if (error instanceof StudioError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new StudioError("STUDIO_EDITOR_INVALID");
  }

  const text = JSON.stringify({
    kind: EDITOR_KIND,
    version: EDITOR_VERSION,
    positions: state.positions,
  });
  if (Buffer.byteLength(text) > EDITOR_BYTES) throw new StudioError("STUDIO_EDITOR_REQUEST");

  const directory = dirname(target);
  const temporary = join(directory, `.studio-editor.${randomBytes(6).toString("hex")}.tmp`);
  const handle = await open(temporary, "wx", mode);
  try {
    await handle.writeFile(text, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temporary, target);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
  try {
    const directoryHandle = await open(directory, "r");
    try {
      await directoryHandle.sync();
    } finally {
      await directoryHandle.close();
    }
  } catch {
    // Directory fsync is unsupported on some filesystems; the rename already replaced the file.
  }
}

export async function readEditorState(root: string): Promise<EditorState> {
  return readEditorFile(root);
}

/**
 * Apply a layout update with compare-and-swap.
 *
 * Two canvases open on the same project must not overwrite each other's card positions
 * silently. A stale token returns the winner so the caller can merge or reload; it does
 * not write the loser.
 */
export async function saveEditorState(root: string, request: EditorSaveRequest): Promise<EditorSaveResult> {
  const previous = writeQueues.get(root) ?? Promise.resolve();
  let release!: () => void;
  const queued = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => queued);
  writeQueues.set(root, tail);
  await previous;
  try {
    const current = await readEditorFile(root);
    if (request.expectedRevision !== current.revision) return { status: "conflict", state: current };
    const positions = parseEditorPositions(request.positions);
    const next: EditorState = { revision: editorRevision(positions), positions };
    if (next.revision === current.revision) return { status: "saved", state: current };
    await writeEditorFile(root, next);
    return { status: "saved", state: next };
  } finally {
    release();
    if (writeQueues.get(root) === tail) writeQueues.delete(root);
  }
}
