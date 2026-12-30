/**
 * The internal tables every D1 store keeps: outbox, timers and the guard records that make a
 * failed condition abort a batch with CHECK(ok = 1) instead of committing a silent no-op.
 * License: Apache-2.0
 */

import type { OutboxMessage, TimerEntry, WorkClaim, WorkFailure } from "@kerangka/ports";
import type { D1DatabaseLike } from "./d1.js";
import { execSqlScript } from "./ddl.js";
import { statement, type Statement } from "./statements.js";

const GUARD_TABLES = {
  version: "_kerangka_guard_version",
  exists: "_kerangka_guard_exists",
  reference: "_kerangka_guard_reference",
} as const;

export type GuardKind = keyof typeof GUARD_TABLES;

/** A guard statement that always writes its result: 1 passes, 0 fails the batch. */
export function guardStatement(kind: GuardKind, condition: string, params: readonly unknown[] = []): Statement {
  const table = `"${GUARD_TABLES[kind]}"`;
  const sql =
    `INSERT INTO ${table} (id, ok) VALUES (1, CASE WHEN (${condition}) THEN 1 ELSE 0 END) ` +
    `ON CONFLICT (id) DO UPDATE SET ok = excluded.ok`;
  return statement(sql, ...params);
}

export const INTERNAL_TABLES_DDL = `
CREATE TABLE IF NOT EXISTS "_outbox" (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  payload TEXT NOT NULL,
  aggregate_id TEXT,
  aggregate_type TEXT,
  tenant_id TEXT,
  created_at TEXT NOT NULL,
  dispatched_at TEXT,
  claimed_by TEXT,
  claimed_until TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);
CREATE TABLE IF NOT EXISTS "_timers" (
  id TEXT PRIMARY KEY,
  target TEXT NOT NULL,
  payload TEXT,
  trigger_at TEXT NOT NULL,
  dispatched_at TEXT,
  claimed_by TEXT,
  claimed_until TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);
CREATE TABLE IF NOT EXISTS "_receipts" (
  consumer TEXT NOT NULL,
  message_id TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  PRIMARY KEY (consumer, message_id)
);
CREATE INDEX IF NOT EXISTS "_outbox_pending" ON "_outbox" (created_at) WHERE dispatched_at IS NULL;
CREATE INDEX IF NOT EXISTS "_timers_pending" ON "_timers" (trigger_at) WHERE dispatched_at IS NULL;
CREATE TABLE IF NOT EXISTS "_kerangka_guard_version" (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  ok INTEGER NOT NULL CONSTRAINT guard_version CHECK (ok = 1)
);
CREATE TABLE IF NOT EXISTS "_kerangka_guard_exists" (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  ok INTEGER NOT NULL CONSTRAINT guard_exists CHECK (ok = 1)
);
CREATE TABLE IF NOT EXISTS "_kerangka_guard_reference" (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  ok INTEGER NOT NULL CONSTRAINT guard_reference CHECK (ok = 1)
);
`;

const CLAIM_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["claimed_by", "TEXT"],
  ["claimed_until", "TEXT"],
  ["attempts", "INTEGER NOT NULL DEFAULT 0"],
  ["last_error", "TEXT"],
];

/** Creates the internal tables, and adds the claim columns to a table that an earlier version made. */
export async function ensureInternalTables(d1: D1DatabaseLike): Promise<void> {
  await execSqlScript(d1, INTERNAL_TABLES_DDL);
  for (const table of ["_outbox", "_timers"]) {
    for (const [column, definition] of CLAIM_COLUMNS) await addColumnIfMissing(d1, table, column, definition);
  }
  await addColumnIfMissing(d1, "_outbox", "redrives", "INTEGER NOT NULL DEFAULT 0");
}

export async function addColumnIfMissing(
  d1: D1DatabaseLike,
  table: string,
  column: string,
  definition: string
): Promise<void> {
  const exists = async () => {
    const info = await d1.prepare(`PRAGMA table_info("${table}")`).all<{ name: string }>();
    return info.results.some((row) => row.name === column);
  };
  if (await exists()) return;
  try {
    await execSqlScript(d1, `ALTER TABLE "${table}" ADD COLUMN "${column}" ${definition};`);
  } catch (err) {
    // Another Worker may have added it between the check and here.
    if (!(await exists())) throw err;
  }
}

export function after(milliseconds: number): string {
  return new Date(Date.now() + milliseconds).toISOString();
}

export function payloadIn(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function attemptsOf(row: Record<string, unknown>): { attempts?: number; lastError?: string } {
  return row.attempts ? { attempts: Number(row.attempts), lastError: (row.last_error as string) ?? undefined } : {};
}

export function outboxMessage(row: Record<string, unknown>): OutboxMessage {
  return {
    id: row.id as string,
    eventType: row.event_type as string,
    payload: payloadIn(row.payload),
    aggregateId: (row.aggregate_id as string) ?? undefined,
    aggregateType: (row.aggregate_type as string) ?? undefined,
    tenantId: (row.tenant_id as string) ?? undefined,
    createdAt: row.created_at as string,
    dispatchedAt: (row.dispatched_at as string) ?? undefined,
    ...attemptsOf(row),
  };
}

export function timerEntry(row: Record<string, unknown>): TimerEntry {
  return {
    id: row.id as string,
    target: row.target as string,
    payload: payloadIn(row.payload) ?? undefined,
    triggerAt: row.trigger_at as string,
    dispatchedAt: (row.dispatched_at as string) ?? undefined,
    ...attemptsOf(row),
  };
}

/** The internal row an outbox message is stored as, so a transaction can read back its own write. */
export function outboxRow(message: OutboxMessage, claim?: WorkClaim): Record<string, unknown> {
  return {
    id: message.id,
    event_type: message.eventType,
    payload: JSON.stringify(message.payload ?? null),
    aggregate_id: message.aggregateId ?? null,
    aggregate_type: message.aggregateType ?? null,
    tenant_id: message.tenantId ?? null,
    created_at: message.createdAt ?? new Date().toISOString(),
    dispatched_at: message.dispatchedAt ?? null,
    claimed_by: claim?.owner ?? null,
    claimed_until: claim ? after(claim.leaseMs) : null,
    attempts: 0,
    last_error: null,
  };
}

export function timerRow(entry: TimerEntry): Record<string, unknown> {
  return {
    id: entry.id,
    target: entry.target,
    payload: entry.payload === undefined ? null : JSON.stringify(entry.payload),
    trigger_at: entry.triggerAt,
    dispatched_at: entry.dispatchedAt ?? null,
    claimed_by: null,
    claimed_until: null,
    attempts: 0,
    last_error: null,
  };
}

export function insertOutboxStatement(message: OutboxMessage, claim?: WorkClaim): Statement {
  const row = outboxRow(message, claim);
  return statement(
    `INSERT INTO "_outbox" (id, event_type, payload, aggregate_id, aggregate_type, tenant_id, created_at,
       dispatched_at, claimed_by, claimed_until) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.id,
    row.event_type,
    row.payload,
    row.aggregate_id,
    row.aggregate_type,
    row.tenant_id,
    row.created_at,
    row.dispatched_at,
    row.claimed_by,
    row.claimed_until
  );
}

export function insertTimerStatement(entry: TimerEntry): Statement {
  const row = timerRow(entry);
  return statement(
    `INSERT INTO "_timers" (id, target, payload, trigger_at, dispatched_at)
     VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
    row.id,
    row.target,
    row.payload,
    row.trigger_at,
    row.dispatched_at
  );
}

export function markDispatchedStatement(table: "_outbox" | "_timers", id: string): Statement {
  return statement(`UPDATE "${table}" SET dispatched_at = ? WHERE id = ?`, new Date().toISOString(), id);
}

export function releaseStatement(
  table: "_outbox" | "_timers",
  id: string,
  owner: string,
  failure?: WorkFailure
): Statement {
  return statement(
    `UPDATE "${table}" SET claimed_by = NULL, claimed_until = ?, attempts = attempts + ?, last_error = COALESCE(?, last_error)
     WHERE id = ? AND claimed_by = ? AND dispatched_at IS NULL`,
    failure ? after(failure.retryInMs) : null,
    failure ? 1 : 0,
    failure?.error ?? null,
    id,
    owner
  );
}

export function rescheduleTimerStatement(id: string, triggerAt: string): Statement {
  return statement(
    `UPDATE "_timers" SET trigger_at = ?, claimed_by = NULL, claimed_until = NULL, attempts = 0, last_error = NULL
     WHERE id = ? AND dispatched_at IS NULL`,
    triggerAt,
    id
  );
}

export function claimStatement(
  table: "_outbox" | "_timers",
  order: "created_at" | "trigger_at",
  claim: WorkClaim,
  limit: number,
  due?: string
): Statement {
  const dueClause = due === undefined ? "" : ` AND "${order}" <= ?`;
  const params: unknown[] = [claim.owner, after(claim.leaseMs), after(0)];
  if (due !== undefined) params.push(due);
  params.push(limit);
  return statement(
    `UPDATE "${table}" SET claimed_by = ?, claimed_until = ? WHERE id IN (
       SELECT id FROM "${table}"
       WHERE dispatched_at IS NULL AND (claimed_until IS NULL OR claimed_until <= ?)${dueClause}
       ORDER BY "${order}" ASC LIMIT ?
     ) RETURNING *`,
    ...params
  );
}

/** `RETURNING` says nothing about an order. */
export function sortedBy(rows: Record<string, unknown>[], column: string): Record<string, unknown>[] {
  return [...rows].sort((a, b) => {
    const left = String(a[column] ?? "");
    const right = String(b[column] ?? "");
    return left < right ? -1 : left > right ? 1 : 0;
  });
}
