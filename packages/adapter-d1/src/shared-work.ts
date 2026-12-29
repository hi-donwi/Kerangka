/**
 * Outbox messages and timers that several workers share. Outside a transaction a claim is one
 * guarded statement; inside one, the claim is chosen from the rows the transaction sees and
 * its update joins the transaction's batch.
 * License: Apache-2.0
 */

import type { WorkClaim } from "@kerangka/ports";
import type { D1DatabaseLike } from "./d1.js";
import { overlaySharedAll, type TxScope } from "./overlay.js";
import { after, claimStatement, sortedBy } from "./shared-tables.js";
import { statement, type Statement } from "./statements.js";

export type SharedTable = "_outbox" | "_timers";

/** Every row of an internal table with the changes of the open transaction applied. */
export async function mergedRows(
  d1: D1DatabaseLike,
  scope: TxScope | undefined,
  table: "outbox" | "timers"
): Promise<Record<string, unknown>[]> {
  const physical: SharedTable = table === "outbox" ? "_outbox" : "_timers";
  const result = await d1.prepare(`SELECT * FROM "${physical}"`).all<Record<string, unknown>>();
  const byId = new Map<string, Record<string, unknown>>();
  for (const row of result.results) byId.set(String(row.id), row);
  for (const [id, row] of overlaySharedAll(scope, table)) {
    if (row === null) byId.delete(id);
    else byId.set(id, row);
  }
  return [...byId.values()];
}

/** The rows an open transaction sees for one message or timer, from its overlay or the database. */
export async function mergedRow(
  d1: D1DatabaseLike,
  scope: TxScope,
  table: "outbox" | "timers",
  id: string
): Promise<Record<string, unknown> | undefined> {
  const physical: SharedTable = table === "outbox" ? "_outbox" : "_timers";
  const own = scope[table];
  if (own.has(id)) return own.get(id) ?? undefined;
  for (let parent = scope.parent; parent; parent = parent.parent) {
    if (parent[table].has(id)) return parent[table].get(id) ?? undefined;
  }
  const row = await d1.prepare(`SELECT * FROM "${physical}" WHERE id = ?`).bind(id).first<Record<string, unknown>>();
  return row ?? undefined;
}

export function pendingOutbox(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  return rows.filter((row) => row.dispatched_at === null || row.dispatched_at === undefined);
}

export function dueTimers(rows: Record<string, unknown>[], due: string): Record<string, unknown>[] {
  return rows.filter(
    (row) =>
      (row.dispatched_at === null || row.dispatched_at === undefined) &&
      String(row.trigger_at) <= due
  );
}

/** Takes the oldest free rows and marks them claimed in memory; the caller stores the update. */
export function selectClaims(
  rows: Record<string, unknown>[],
  order: "created_at" | "trigger_at",
  claim: WorkClaim,
  limit: number
): Record<string, unknown>[] {
  const now = after(0);
  const free = rows.filter(
    (row) =>
      (row.dispatched_at === null || row.dispatched_at === undefined) &&
      (row.claimed_until === null || row.claimed_until === undefined || String(row.claimed_until) <= now)
  );
  const taken = sortedBy(free, order).slice(0, limit);
  return taken.map((row) => ({ ...row, claimed_by: claim.owner, claimed_until: after(claim.leaseMs) }));
}

export function claimRowStatement(table: SharedTable, row: Record<string, unknown>): Statement {
  return statement(
    `UPDATE "${table}" SET claimed_by = ?, claimed_until = ? WHERE id = ?`,
    row.claimed_by,
    row.claimed_until,
    row.id
  );
}

export function directClaimSql(table: SharedTable, order: "created_at" | "trigger_at", claim: WorkClaim, limit: number, due?: string): Statement {
  return claimStatement(table, order, claim, limit, due);
}
