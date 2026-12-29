/**
 * Reads and version checks the store shares between the plain and the transaction path.
 * License: Apache-2.0
 */

import { VersionConflictError } from "@kerangka/ports";
import type { ReadScope, RecordLayout } from "./layout.js";
import { overlayRecord, type TxScope } from "./overlay.js";

/** A record from the open transaction's writes first, then from its layout. */
export async function readRecord(
  layout: RecordLayout,
  scope: TxScope | undefined,
  entityName: string,
  id: string | number,
  readScope: ReadScope = {}
): Promise<Record<string, unknown> | null> {
  if (scope) {
    const hit = overlayRecord(scope, entityName, id);
    if (hit.found) {
      if (hit.value === null) return null;
      return layout.visible(hit.value, readScope) ? hit.value : null;
    }
  }
  return layout.read(entityName, id, readScope);
}

/** Refuses a change the caller based on a version that is no longer the record's. */
export function assertVersion(
  entityName: string,
  id: string | number,
  existing: Record<string, unknown>,
  expectedVersion: number | undefined
): void {
  if (expectedVersion === undefined) return;
  const actual = Number(existing.version ?? 1);
  if (actual !== expectedVersion) throw new VersionConflictError(entityName, String(id), expectedVersion, actual);
}
