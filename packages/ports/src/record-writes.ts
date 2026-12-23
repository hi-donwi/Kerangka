/**
 * One change at a time for each record.
 * Specification Version: 0.2
 * Status: Draft
 * License: Apache-2.0
 */

import { VersionConflictError } from "./store.js";

/** How often a change starts over when another process changed the record first. */
const ATTEMPTS = 8;

const nothing = (): void => undefined;

/**
 * An action, a transition and an update each read a record, decide on what they read, and write
 * the result. Two of them at once both decide on the same record, and the second write undoes the
 * first: of a hundred requests that each add one, a few dozen were counted, and every one of them
 * was answered with success.
 *
 * Changes to one record that come through the same `RecordWrites` run one after the other. For a
 * change made elsewhere, in another process, the caller writes with the version it read as
 * `expectedVersion`; the store then refuses, and the change starts over from the record as it is
 * now, so its guards and permissions are decided again too.
 */
export class RecordWrites {
  private readonly last = new Map<string, Promise<void>>();

  /**
   * @param change Reads the record, decides, and writes it with `expectedVersion`. It may run more
   *   than once, so what must happen once, such as sending an effect, belongs after it.
   */
  run<R>(entityName: string, id: string | number, tenantId: string | undefined, change: () => Promise<R>): Promise<R> {
    const record = JSON.stringify([entityName, String(id), tenantId ?? null]);
    const result = (this.last.get(record) ?? Promise.resolve()).then(() => attempt(change));
    const settled = result.then(nothing, nothing);
    this.last.set(record, settled);
    void settled.then(() => {
      if (this.last.get(record) === settled) this.last.delete(record);
    });
    return result;
  }
}

async function attempt<R>(change: () => Promise<R>): Promise<R> {
  for (let tried = 1; ; tried += 1) {
    try {
      return await change();
    } catch (err) {
      if (!(err instanceof VersionConflictError) || tried === ATTEMPTS) throw err;
      // Two processes that collided do not start over at the same moment.
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 5 * tried));
    }
  }
}

/** The version a record was read at. A store that keeps none, or a model whose own `version` is a text, has none. */
export function versionRead(record: unknown): number | undefined {
  const version = (record as { version?: unknown } | null | undefined)?.version;
  return typeof version === "number" ? version : undefined;
}
