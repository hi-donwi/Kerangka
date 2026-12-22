import { useEffect, useState, type ReactNode } from "react";

/**
 * A part of the console that is fetched when it is first shown.
 *
 * A fetch can fail: the host stopped, or Studio was rebuilt and the old file is gone. The
 * failure is a state with a way to try again, never an error thrown while rendering, because
 * an error that unmounts the console takes the unsaved draft with it.
 */
export interface LazyPart<T> {
  /** The part once it has arrived, so a part that is already here is shown at once. */
  readonly value: T | undefined;
  /** Fetch the part. Calls share one fetch, and a failed one can be repeated. */
  load(): Promise<T>;
}

export function lazyPart<T>(fetchPart: () => Promise<T>): LazyPart<T> {
  let value: T | undefined;
  let pending: Promise<T> | undefined;
  return {
    get value() {
      return value;
    },
    load() {
      pending ??= fetchPart().then(
        (loaded) => (value = loaded),
        (error: unknown) => {
          pending = undefined;
          throw error;
        },
      );
      return pending;
    },
  };
}

/** Show a part, what it is waiting for, or why it is not here. */
export function LazyView<T>({ part, name, children }: { part: LazyPart<T>; name: string; children: (value: T) => ReactNode }) {
  const value = part.value;
  const [attempt, setAttempt] = useState(0);
  const [settled, setSettled] = useState<{ part: LazyPart<T>; failed: boolean } | null>(null);

  useEffect(() => {
    if (value !== undefined) return;
    let shown = true;
    const settle = (failed: boolean) => {
      if (shown) setSettled({ part, failed });
    };
    part.load().then(
      () => settle(false),
      () => settle(true),
    );
    return () => {
      shown = false;
    };
  }, [part, attempt, value]);

  if (value !== undefined) return children(value);
  if (settled?.part === part && settled.failed)
    return (
      <div className="empty lazy-part" role="alert">
        <p className="empty-title">The {name} could not be loaded.</p>
        <p className="empty-body">Unsaved changes are kept. Check that Studio is still running, then try again.</p>
        <button
          type="button"
          className="button"
          onClick={() => {
            setSettled(null);
            setAttempt((count) => count + 1);
          }}
        >
          Try again
        </button>
      </div>
    );
  return <p className="muted lazy-part">Opening the {name}</p>;
}
