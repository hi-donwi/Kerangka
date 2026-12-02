import { useCallback, useEffect, useRef, useState } from "react";
import { StudioEditorConflict, readEditorLayout, saveEditorLayout } from "./studio-api";
import type { EditorPositions } from "./layout-keys";

/**
 * Card positions for the canvases.
 *
 * Positions are editor metadata, kept in the layout sidecar and never in a source. A
 * read-only host keeps them for the session only. A write that loses a compare-and-swap
 * adopts the positions that won and replays this move once.
 */
export interface Layout {
  loaded: boolean;
  positions: EditorPositions;
  move: (key: string, position: { x: number; y: number }) => void;
}

const LIMIT = 1_000_000;
const clamp = (value: number) => Math.max(-LIMIT, Math.min(LIMIT, Math.round(value)));

export function useLayout(token: string, writable: boolean): Layout {
  const [loaded, setLoaded] = useState(false);
  const [positions, setPositions] = useState<EditorPositions>({});
  const revision = useRef("");
  const latest = useRef<EditorPositions>({});
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    readEditorLayout(token, controller.signal)
      .then((state) => {
        revision.current = state.revision;
        latest.current = { ...state.positions };
        setPositions(latest.current);
        setLoaded(true);
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoaded(true);
      });
    return () => controller.abort();
  }, [token]);

  const flush = useCallback(
    async (key: string, position: { x: number; y: number }, retry = true) => {
      try {
        const state = await saveEditorLayout(token, { expectedRevision: revision.current, positions: latest.current });
        revision.current = state.revision;
      } catch (error) {
        if (error instanceof StudioEditorConflict && retry) {
          revision.current = error.revision;
          latest.current = { ...error.positions, [key]: position };
          setPositions(latest.current);
          await flush(key, position, false);
        }
      }
    },
    [token],
  );

  const move = useCallback(
    (key: string, raw: { x: number; y: number }) => {
      const position = { x: clamp(raw.x), y: clamp(raw.y) };
      latest.current = { ...latest.current, [key]: position };
      setPositions(latest.current);
      if (!writable) return;
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => void flush(key, position), 350);
    },
    [flush, writable],
  );

  return { loaded, positions, move };
}
