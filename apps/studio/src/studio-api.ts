import type { ComponentPropDescriptor } from "uidl-runtime";
import type {
  DraftRequest,
  DraftResponse,
  EditorSaveRequest,
  EditorState,
  SaveRequest,
  SaveResponse,
  SourceText,
  StudioDiagnostic,
  StudioResponse,
} from "../../../packages/studio-server/src/contracts.js";

export const studioBase = () => new URL(".", window.location.href).pathname;

/** A request that got no answer, in words instead of the browser's own error. */
const unanswered = (signal?: AbortSignal) => (error: unknown): never => {
  if (signal?.aborted) throw error;
  throw new Error("Studio is not answering. Check that the kerangka studio command is still running.");
};

async function post<T>(path: string, payload: unknown, token: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`${studioBase()}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
    signal,
    credentials: "omit",
    cache: "no-store",
    referrerPolicy: "no-referrer",
  }).catch(unanswered(signal));
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      body && typeof body.message === "string" ? body.message : "The request could not be completed.";
    if (response.status === 409)
      throw new StudioConflict(
        typeof body?.revision === "string" ? body.revision : "",
        message,
        body?.sources && typeof body.sources === "object" ? (body.sources as Record<string, SourceText>) : undefined,
      );
    if (response.status === 422 && body?.code === "STUDIO_SAVE_INVALID")
      throw new StudioSaveRefused(
        message,
        typeof body?.revision === "string" ? body.revision : "",
        Array.isArray(body?.diagnostics) ? (body.diagnostics as StudioDiagnostic[]) : [],
      );
    throw new Error(message);
  }
  return body as T;
}

/** A stale revision, so the caller can refresh instead of losing an edit. */
export class StudioConflict extends Error {
  constructor(
    readonly revision: string,
    message: string,
    /** The winning file for each path the save tried to change; absent on draft conflicts. */
    readonly sources?: Record<string, SourceText>,
  ) {
    super(message);
    this.name = "StudioConflict";
  }
}

/** A save the server refused to write, with the diagnostics that explain why. */
export class StudioSaveRefused extends Error {
  constructor(
    message: string,
    readonly revision: string,
    readonly diagnostics: StudioDiagnostic[],
  ) {
    super(message);
    this.name = "StudioSaveRefused";
  }
}

export async function readProject(token: string, signal: AbortSignal): Promise<StudioResponse> {
  const response = await fetch(`${studioBase()}api/project`, {
    headers: { Authorization: `Bearer ${token}` },
    signal,
    credentials: "omit",
    cache: "no-store",
    referrerPolicy: "no-referrer",
  }).catch(unanswered(signal));
  if (!response.ok) {
    const problem: unknown = await response.json();
    const message =
      typeof problem === "object" && problem !== null && "message" in problem && typeof problem.message === "string"
        ? problem.message
        : "The selected project could not be read.";
    throw new Error(message);
  }
  return (await response.json()) as StudioResponse;
}

/** The components of the installed runtime with the props each declares, as the build recorded them. */
export type EditorComponents = Record<string, { props: ComponentPropDescriptor[] } | undefined>;

let editorComponents: Promise<EditorComponents> | undefined;

/** Read once: it changes only with the build. A failed read can be repeated. */
export function readEditorComponents(): Promise<EditorComponents> {
  editorComponents ??= fetch(`${studioBase()}editor-metadata.json`, { credentials: "omit", referrerPolicy: "no-referrer" })
    .then(async (response) => {
      if (!response.ok) throw new Error("The component descriptions are unavailable.");
      return ((await response.json()) as { components: EditorComponents }).components;
    })
    .catch((error: unknown) => {
      editorComponents = undefined;
      throw error;
    });
  return editorComponents;
}

export function submitDraft(token: string, request: DraftRequest, signal?: AbortSignal): Promise<DraftResponse> {
  return post<DraftResponse>("api/draft", request, token, signal);
}

export function saveProject(token: string, request: SaveRequest, signal?: AbortSignal): Promise<SaveResponse> {
  return post<SaveResponse>("api/save", request, token, signal);
}

/** A layout write that lost a compare-and-swap, with the positions that won. */
export class StudioEditorConflict extends Error {
  constructor(
    message: string,
    readonly revision: string,
    readonly positions: Record<string, { x: number; y: number }>,
  ) {
    super(message);
    this.name = "StudioEditorConflict";
  }
}

export async function readEditorLayout(token: string, signal?: AbortSignal): Promise<EditorState> {
  const response = await fetch(`${studioBase()}api/editor`, {
    headers: { Authorization: `Bearer ${token}` },
    signal,
    credentials: "omit",
    cache: "no-store",
    referrerPolicy: "no-referrer",
  });
  if (!response.ok) throw new Error("The canvas layout could not be read.");
  return (await response.json()) as EditorState;
}

export async function saveEditorLayout(token: string, request: EditorSaveRequest): Promise<EditorState> {
  const response = await fetch(`${studioBase()}api/editor`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(request),
    credentials: "omit",
    cache: "no-store",
    referrerPolicy: "no-referrer",
  });
  const body = (await response.json().catch(() => null)) as
    | { message?: string; revision?: string; positions?: Record<string, { x: number; y: number }> }
    | null;
  if (response.status === 409) {
    throw new StudioEditorConflict(
      body?.message ?? "The canvas layout changed elsewhere.",
      typeof body?.revision === "string" ? body.revision : "",
      body?.positions && typeof body.positions === "object" ? body.positions : {},
    );
  }
  if (!response.ok) throw new Error(body?.message ?? "The canvas layout could not be saved.");
  return body as EditorState;
}

export function runScenarioRequest(
  token: string,
  payload: { source: string; entity: string; operation: string; record: Record<string, unknown>; actor?: Record<string, unknown> },
  signal?: AbortSignal,
): Promise<unknown> {
  return post<unknown>("api/scenario", payload, token, signal);
}

/** Check a bundle file and read its sources. Nothing is written. */
export function importBundleRequest(token: string, bundle: unknown): Promise<{ entry: string; sources: Record<string, SourceText> }> {
  return post("api/import", bundle, token);
}
