/**
 * What a transaction holds before its statements run as one D1 batch: the statements and the
 * records its caller may read back while the transaction is open.
 * License: Apache-2.0
 */

import type { Statement, WriteContext } from "./statements.js";

export interface TxScope {
  readonly parent?: TxScope;
  over: boolean;
  nestedTransactionOpen: boolean;
  readonly statements: Statement[];
  readonly contexts: WriteContext[];
  readonly records: Map<string, Map<string, Record<string, unknown> | null>>;
  readonly outbox: Map<string, Record<string, unknown> | null>;
  readonly timers: Map<string, Record<string, unknown> | null>;
}

export function newScope(parent?: TxScope): TxScope {
  return {
    parent,
    over: false,
    nestedTransactionOpen: false,
    statements: [],
    contexts: [],
    records: new Map(),
    outbox: new Map(),
    timers: new Map(),
  };
}

function entityMap(scope: TxScope, entityName: string): Map<string, Record<string, unknown> | null> {
  let map = scope.records.get(entityName);
  if (!map) scope.records.set(entityName, (map = new Map()));
  return map;
}

export function setOverlayRecord(
  scope: TxScope,
  entityName: string,
  id: unknown,
  record: Record<string, unknown> | null
): void {
  entityMap(scope, entityName).set(String(id), record);
}

/** The newest overlay entry for a record, walking the nested transactions from the inside out. */
export function overlayRecord(
  scope: TxScope | undefined,
  entityName: string,
  id: unknown
): { found: boolean; value: Record<string, unknown> | null } {
  const key = String(id);
  for (let current = scope; current; current = current.parent) {
    const map = current.records.get(entityName);
    if (map?.has(key)) return { found: true, value: map.get(key) ?? null };
  }
  return { found: false, value: null };
}

/** Every record the open transactions changed, the inside one winning. */
export function overlayRecords(scope: TxScope | undefined, entityName: string): Map<string, Record<string, unknown> | null> {
  const merged = new Map<string, Record<string, unknown> | null>();
  const chain: TxScope[] = [];
  for (let current = scope; current; current = current.parent) chain.unshift(current);
  for (const current of chain) {
    for (const [id, record] of current.records.get(entityName) ?? []) merged.set(id, record);
  }
  return merged;
}

/** The newest overlay entry for an outbox message or timer. */
export function overlayShared<T extends "outbox" | "timers">(
  scope: TxScope | undefined,
  table: T,
  id: string
): { found: boolean; value: Record<string, unknown> | null } {
  for (let current = scope; current; current = current.parent) {
    const map = current[table];
    if (map.has(id)) return { found: true, value: map.get(id) ?? null };
  }
  return { found: false, value: null };
}

export function overlaySharedAll(scope: TxScope | undefined, table: "outbox" | "timers"): Map<string, Record<string, unknown> | null> {
  const merged = new Map<string, Record<string, unknown> | null>();
  const chain: TxScope[] = [];
  for (let current = scope; current; current = current.parent) chain.unshift(current);
  for (const current of chain) {
    for (const [id, row] of current[table]) merged.set(id, row);
  }
  return merged;
}

/** Gives a nested transaction's work to its parent, in order. */
export function mergeScope(parent: TxScope, child: TxScope): void {
  parent.statements.push(...child.statements);
  parent.contexts.push(...child.contexts);
  for (const [entity, map] of child.records) {
    for (const [id, record] of map) setOverlayRecord(parent, entity, id, record);
  }
  for (const [id, row] of child.outbox) parent.outbox.set(id, row);
  for (const [id, row] of child.timers) parent.timers.set(id, row);
}
