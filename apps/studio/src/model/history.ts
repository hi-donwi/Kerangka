import type { StudioResponse } from "../../../../packages/studio-server/src/contracts.js";

/**
 * Undo and redo over draft snapshots.
 *
 * Each entry is a whole server response, so stepping back restores the sources, the
 * inspection, and the diagnostics together. The base revision is the file on disk:
 * a draft is unsaved while the shown revision differs from it.
 */

export interface HistoryEntry {
  label: string;
  response: StudioResponse;
}

export interface History {
  baseRevision: string;
  entries: HistoryEntry[];
  index: number;
}

const LIMIT = 48;

export function openHistory(response: StudioResponse): History {
  return { baseRevision: response.bundle.revision, entries: [{ label: "Opened", response }], index: 0 };
}

export const current = (history: History): HistoryEntry => history.entries[history.index]!;
export const canUndo = (history: History): boolean => history.index > 0;
export const canRedo = (history: History): boolean => history.index < history.entries.length - 1;
export const unsaved = (history: History): boolean => current(history).response.bundle.revision !== history.baseRevision;

/** Count of edits since the file on disk, for the "n unsaved changes" badge. */
export function pendingEdits(history: History): number {
  let count = 0;
  for (let index = history.index; index > 0; index--) {
    if (history.entries[index]!.response.bundle.revision === history.baseRevision) break;
    count++;
  }
  return count;
}

export function push(history: History, entry: HistoryEntry): History {
  const entries = history.entries.slice(0, history.index + 1);
  entries.push(entry);
  const capped = entries.length > LIMIT ? entries.slice(entries.length - LIMIT) : entries;
  return { ...history, entries: capped, index: capped.length - 1 };
}

export function undo(history: History): History {
  return canUndo(history) ? { ...history, index: history.index - 1 } : history;
}

export function redo(history: History): History {
  return canRedo(history) ? { ...history, index: history.index + 1 } : history;
}

/** After a save the saved snapshot is the new base, and the history starts again from it. */
export function rebase(response: StudioResponse, label = "Saved"): History {
  return { baseRevision: response.bundle.revision, entries: [{ label, response }], index: 0 };
}
