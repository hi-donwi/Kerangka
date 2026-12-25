import { useCallback, useEffect, useRef, useState } from "react";
import type {
  DraftOperation,
  DraftResponse,
  SourceText,
  StudioDiagnostic,
  StudioResponse,
} from "../../../packages/studio-server/src/contracts.js";
import { StudioConflict, StudioSaveRefused, importBundleRequest, readProject, saveProject, submitDraft } from "./studio-api";
import { canRedo, canUndo, current, openHistory, pendingEdits, push, rebase, redo, undo, type History } from "./model/history";
import { compareSources, importSummary } from "./model/transfer";

/** `reload` offers to read the project again beside the text. */
export type Notice = { tone: "ok" | "warn" | "error"; text: string; reload?: boolean } | null;

/** A save that lost to a change on disk: both versions are kept until the author picks one. */
export interface SaveConflict {
  revision: string;
  mine: Record<string, SourceText>;
  theirs: Record<string, SourceText>;
}

export interface Project {
  token: string;
  setToken: (token: string) => void;
  loading: boolean;
  loadError: string | null;
  response: StudioResponse | null;
  writable: boolean;
  busy: boolean;
  notice: Notice;
  dismissNotice: () => void;
  saveProblems: StudioDiagnostic[];
  conflict: SaveConflict | null;
  pending: number;
  canUndo: boolean;
  canRedo: boolean;
  undoLabel?: string;
  redoLabel?: string;
  apply: (label: string, operations: DraftOperation[]) => Promise<boolean>;
  /** What operations would give on the draft, without adding them to it. */
  preview: (operations: DraftOperation[]) => Promise<DraftResponse>;
  importBundle: (file: File) => Promise<void>;
  undo: () => void;
  redo: () => void;
  save: () => Promise<void>;
  reload: () => void;
  keepDisk: () => void;
  keepMine: () => void;
}

const errorText = (error: unknown, fallback: string) => (error instanceof Error ? error.message : fallback);
const changedOnDisk: Notice = { tone: "error", text: "The file changed on disk since it was opened. Reload to continue.", reload: true };
const errorsIn = (response: StudioResponse) => response.diagnostics.filter((item) => item.severity === "error");
const problems = (count: number) => `${count} problem${count === 1 ? "" : "s"}`;
const IMPORT_BYTES = 4 * 1024 * 1024;

export function useProject(): Project {
  const [token, setToken] = useState(() => new URLSearchParams(window.location.hash.slice(1)).get("token") ?? "");
  const [history, setHistory] = useState<History | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [saveProblems, setSaveProblems] = useState<StudioDiagnostic[]>([]);
  const [conflict, setConflict] = useState<SaveConflict | null>(null);
  // Each new object reads the project again; its notice is shown once that read has succeeded.
  const [refresh, setRefresh] = useState<{ done: Notice }>({ done: null });
  const historyRef = useRef<History | null>(null);
  historyRef.current = history;

  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    setLoading(true);
    setLoadError(null);
    readProject(token, controller.signal)
      .then((response) => {
        if (controller.signal.aborted) return;
        setHistory(openHistory(response));
        setLoading(false);
        if (refresh.done) setNotice(refresh.done);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        const reason = errorText(error, "The project could not be read.");
        setLoadError(reason);
        setLoading(false);
        // With a project on screen nobody sees the load error, and nothing was replaced.
        const open = historyRef.current;
        if (!open) return;
        const kept = pendingEdits(open) > 0 ? "Your draft is still here." : "Studio still shows the version it read before.";
        setNotice({ tone: "error", text: `Reloading failed. ${reason} ${kept}`, reload: true });
      });
    return () => controller.abort();
  }, [token, refresh]);

  const apply = useCallback(
    async (label: string, operations: DraftOperation[]): Promise<boolean> => {
      const state = historyRef.current;
      if (!state || busy) return false;
      const shown = current(state).response;
      const draftOnTop = shown.bundle.revision !== state.baseRevision;
      setBusy(true);
      setNotice(null);
      try {
        const next = await submitDraft(token, {
          expectedRevision: state.baseRevision,
          operations,
          ...(draftOnTop ? { sources: shown.bundle.sources } : {}),
        });
        const errors = errorsIn(next);
        if (next.applied.length === 0) {
          setNotice({ tone: "error", text: errors[0]?.message ?? "The change was not applied." });
          return false;
        }
        setHistory((value) => (value ? push(value, { label, response: next }) : value));
        setNotice(
          errors.length
            ? { tone: "warn", text: `${label}: applied, but the model now has ${problems(errors.length)}.` }
            : null,
        );
        return true;
      } catch (error) {
        if (error instanceof StudioConflict) {
          setNotice(changedOnDisk);
        } else {
          setNotice({ tone: "error", text: errorText(error, "The change could not be applied.") });
        }
        return false;
      } finally {
        setBusy(false);
      }
    },
    [busy, token],
  );

  const preview = useCallback(
    async (operations: DraftOperation[]): Promise<DraftResponse> => {
      const state = historyRef.current;
      if (!state) throw new Error("No project is open.");
      const shown = current(state).response;
      const draftOnTop = shown.bundle.revision !== state.baseRevision;
      return submitDraft(token, { expectedRevision: state.baseRevision, operations, ...(draftOnTop ? { sources: shown.bundle.sources } : {}) });
    },
    [token],
  );

  // An import is one more change on top of the draft: Undo takes it back, and only Save writes it.
  const importBundle = useCallback(
    async (file: File) => {
      const state = historyRef.current;
      if (!state || busy) return;
      const open = current(state).response.bundle;
      setBusy(true);
      setNotice(null);
      try {
        if (file.size > IMPORT_BYTES) throw new Error("The file is larger than 4 MiB, the most Studio imports.");
        // The host says what a bundle is, for text that is not JSON as well.
        const text = await file.text();
        let value: unknown = null;
        try {
          value = JSON.parse(text);
        } catch {
          // Left as null, which is not a bundle.
        }
        const imported = await importBundleRequest(token, value);
        // Studio does not rename files, so a model under another name would sit beside this one.
        if (imported.entry !== open.entry)
          throw new Error(`The model file in this bundle is ${imported.entry}, and the open one is ${open.entry}. Open a project whose model file has that name.`);
        const comparison = compareSources(open.sources, imported.sources);
        if (!comparison.changed.length && !comparison.added.length) {
          setNotice({ tone: "ok", text: `${file.name} matches what is open. Nothing was imported.` });
          return;
        }
        const next = await submitDraft(token, {
          expectedRevision: state.baseRevision,
          operations: [],
          sources: { ...open.sources, ...imported.sources },
        });
        setHistory((value) => (value ? push(value, { label: `Import ${file.name}`, response: next }) : value));
        const errors = errorsIn(next).length;
        const summary = importSummary(file.name, comparison);
        setNotice(errors ? { tone: "warn", text: `${summary} The model now has ${problems(errors)}.` } : { tone: "ok", text: summary });
      } catch (error) {
        setNotice(
          error instanceof StudioConflict
            ? changedOnDisk
            : { tone: "error", text: `Nothing was imported. ${errorText(error, "The file could not be read.")}` },
        );
      } finally {
        setBusy(false);
      }
    },
    [busy, token],
  );

  const save = useCallback(async () => {
    const state = historyRef.current;
    if (!state || busy) return;
    const shown = current(state).response;
    setBusy(true);
    setNotice(null);
    setSaveProblems([]);
    try {
      const saved = await saveProject(token, { expectedRevision: state.baseRevision, sources: shown.bundle.sources });
      setHistory(rebase(saved));
      setConflict(null);
      setNotice({ tone: "ok", text: saved.saved.length ? `Saved ${saved.saved.join(", ")} to disk.` : "Nothing to save." });
    } catch (error) {
      if (error instanceof StudioConflict) {
        setConflict({ revision: error.revision, mine: shown.bundle.sources, theirs: error.sources ?? {} });
      } else if (error instanceof StudioSaveRefused) {
        setSaveProblems(error.diagnostics);
        setNotice({ tone: "error", text: "Not saved: the model does not compile. Fix the problems listed, then save again." });
      } else {
        setNotice({ tone: "error", text: errorText(error, "The draft could not be saved.") });
      }
    } finally {
      setBusy(false);
    }
  }, [busy, token]);

  const readAgain = useCallback((done: Notice) => {
    setConflict(null);
    setNotice(null);
    setSaveProblems([]);
    setRefresh({ done });
  }, []);

  const reload = useCallback(() => readAgain(null), [readAgain]);

  const keepDisk = useCallback(
    () => readAgain({ tone: "ok", text: "The file on disk was kept. Your draft was discarded." }),
    [readAgain],
  );

  // Keep the draft and take the disk revision as the new base: the next save then
  // replaces the file on disk, which is what the author chose.
  const keepMine = useCallback(() => {
    setHistory((value) => (value && conflict ? { ...value, baseRevision: conflict.revision } : value));
    setConflict(null);
    setNotice({ tone: "warn", text: "Your draft was kept. Saving now replaces the file on disk." });
  }, [conflict]);

  const shown = history ? current(history) : null;
  const pending = history ? pendingEdits(history) : 0;
  const hasDraft = pending > 0;

  // The draft lives in this page only, so a reload or a closed tab would drop it silently.
  // The browser asks first, in its own words: a page cannot supply the text.
  useEffect(() => {
    if (!hasDraft) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true; // Browsers that predate preventDefault() here read this instead.
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [hasDraft]);

  return {
    token,
    setToken,
    loading,
    loadError,
    response: shown?.response ?? null,
    writable: shown?.response.writable === true,
    busy,
    notice,
    dismissNotice: () => setNotice(null),
    saveProblems,
    conflict,
    pending,
    canUndo: history ? canUndo(history) : false,
    canRedo: history ? canRedo(history) : false,
    undoLabel: history && canUndo(history) ? history.entries[history.index]!.label : undefined,
    redoLabel: history && canRedo(history) ? history.entries[history.index + 1]!.label : undefined,
    apply,
    preview,
    importBundle,
    undo: () => setHistory((value) => (value ? undo(value) : value)),
    redo: () => setHistory((value) => (value ? redo(value) : value)),
    save,
    reload,
    keepDisk,
    keepMine,
  };
}
