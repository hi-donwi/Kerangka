/**
 * The outbox and timer methods of the D1 store. Outside a transaction a claim is one guarded
 * statement; inside one, the claim is chosen from the rows the transaction sees and its
 * update joins the transaction's batch.
 * License: Apache-2.0
 */

import type { OutboxMessage, TimerEntry, WorkClaim, WorkFailure } from "@kerangka/ports";
import type { D1DatabaseLike, D1Result } from "./d1.js";
import type { TxScope } from "./overlay.js";
import {
  claimStatement,
  insertOutboxStatement,
  insertTimerStatement,
  markDispatchedStatement,
  outboxMessage,
  outboxRow,
  releaseStatement,
  rescheduleTimerStatement,
  sortedBy,
  timerEntry,
  timerRow,
} from "./shared-tables.js";
import { claimRowStatement, dueTimers, mergedRow, mergedRows, pendingOutbox, selectClaims } from "./shared-work.js";
import type { Statement } from "./statements.js";

export interface SharedWorkHost {
  readonly d1: D1DatabaseLike;
  activeScope(): TxScope | undefined;
  ensureInternal(): Promise<void>;
  runStatements(statements: readonly Statement[]): Promise<D1Result[]>;
}

export class SharedWorkStore {
  constructor(private readonly host: SharedWorkHost) {}

  private get d1(): D1DatabaseLike {
    return this.host.d1;
  }

  async enqueueOutbox(message: OutboxMessage, claim?: WorkClaim): Promise<void> {
    const scope = this.host.activeScope();
    await this.host.ensureInternal();
    const insert = insertOutboxStatement(message, claim);
    if (scope) {
      scope.statements.push(insert);
      scope.outbox.set(message.id, outboxRow(message, claim));
      return;
    }
    await this.host.runStatements([insert]);
  }

  async fetchPendingOutbox(limit = 100): Promise<OutboxMessage[]> {
    const scope = this.host.activeScope();
    await this.host.ensureInternal();
    if (!scope) {
      const result = await this.d1
        .prepare(`SELECT * FROM "_outbox" WHERE dispatched_at IS NULL ORDER BY created_at ASC LIMIT ?`)
        .bind(limit)
        .all<Record<string, unknown>>();
      return result.results.map(outboxMessage);
    }
    const rows = sortedBy(pendingOutbox(await mergedRows(this.d1, scope, "outbox")), "created_at").slice(0, limit);
    return rows.map(outboxMessage);
  }

  async claimOutbox(claim: WorkClaim, limit = 100): Promise<OutboxMessage[]> {
    const scope = this.host.activeScope();
    await this.host.ensureInternal();
    if (!scope) {
      const sql = claimStatement("_outbox", "created_at", claim, limit);
      const result = await this.d1.prepare(sql.sql).bind(...sql.params).all<Record<string, unknown>>();
      return sortedBy(result.results, "created_at").map(outboxMessage);
    }
    const taken = selectClaims(pendingOutbox(await mergedRows(this.d1, scope, "outbox")), "created_at", claim, limit);
    this.bufferClaim(scope, "outbox", taken);
    return taken.map(outboxMessage);
  }

  async markOutboxDispatched(id: string): Promise<void> {
    const scope = this.host.activeScope();
    await this.host.ensureInternal();
    if (!scope) return void (await this.host.runStatements([markDispatchedStatement("_outbox", id)]));
    scope.statements.push(markDispatchedStatement("_outbox", id));
    const row = await mergedRow(this.d1, scope, "outbox", id);
    if (row) scope.outbox.set(id, { ...row, dispatched_at: new Date().toISOString() });
  }

  async releaseOutbox(id: string, owner: string, failure?: WorkFailure): Promise<void> {
    await this.releaseShared("outbox", id, owner, failure);
  }

  async enqueueTimer(entry: TimerEntry): Promise<void> {
    const scope = this.host.activeScope();
    await this.host.ensureInternal();
    const insert = insertTimerStatement(entry);
    if (scope) {
      scope.statements.push(insert);
      scope.timers.set(entry.id, timerRow(entry));
      return;
    }
    await this.host.runStatements([insert]);
  }

  async fetchDueTimers(now?: string | Date, limit = 100): Promise<TimerEntry[]> {
    const scope = this.host.activeScope();
    await this.host.ensureInternal();
    const due = new Date(now ?? Date.now()).toISOString();
    if (!scope) {
      const result = await this.d1
        .prepare(`SELECT * FROM "_timers" WHERE dispatched_at IS NULL AND trigger_at <= ? ORDER BY trigger_at ASC LIMIT ?`)
        .bind(due, limit)
        .all<Record<string, unknown>>();
      return result.results.map(timerEntry);
    }
    const rows = sortedBy(dueTimers(await mergedRows(this.d1, scope, "timers"), due), "trigger_at").slice(0, limit);
    return rows.map(timerEntry);
  }

  async claimDueTimers(claim: WorkClaim, now?: string | Date, limit = 100): Promise<TimerEntry[]> {
    const scope = this.host.activeScope();
    await this.host.ensureInternal();
    const due = new Date(now ?? Date.now()).toISOString();
    if (!scope) {
      const sql = claimStatement("_timers", "trigger_at", claim, limit, due);
      const result = await this.d1.prepare(sql.sql).bind(...sql.params).all<Record<string, unknown>>();
      return sortedBy(result.results, "trigger_at").map(timerEntry);
    }
    const taken = selectClaims(dueTimers(await mergedRows(this.d1, scope, "timers"), due), "trigger_at", claim, limit);
    this.bufferClaim(scope, "timers", taken);
    return taken.map(timerEntry);
  }

  async releaseTimer(id: string, owner: string, failure?: WorkFailure): Promise<void> {
    await this.releaseShared("timers", id, owner, failure);
  }

  async rescheduleTimer(id: string, triggerAt: string): Promise<void> {
    const scope = this.host.activeScope();
    await this.host.ensureInternal();
    if (!scope) return void (await this.host.runStatements([rescheduleTimerStatement(id, triggerAt)]));
    scope.statements.push(rescheduleTimerStatement(id, triggerAt));
    const row = await mergedRow(this.d1, scope, "timers", id);
    if (row && (row.dispatched_at === null || row.dispatched_at === undefined)) {
      scope.timers.set(id, {
        ...row,
        trigger_at: triggerAt,
        claimed_by: null,
        claimed_until: null,
        attempts: 0,
        last_error: null,
      });
    }
  }

  async markTimerDispatched(id: string): Promise<void> {
    const scope = this.host.activeScope();
    await this.host.ensureInternal();
    if (!scope) return void (await this.host.runStatements([markDispatchedStatement("_timers", id)]));
    scope.statements.push(markDispatchedStatement("_timers", id));
    const row = await mergedRow(this.d1, scope, "timers", id);
    if (row) scope.timers.set(id, { ...row, dispatched_at: new Date().toISOString() });
  }

  private bufferClaim(scope: TxScope, table: "outbox" | "timers", rows: Record<string, unknown>[]): void {
    const physical = table === "outbox" ? "_outbox" : "_timers";
    for (const row of rows) {
      scope[table].set(String(row.id), row);
      scope.statements.push(claimRowStatement(physical, row));
    }
  }

  private async releaseShared(table: "outbox" | "timers", id: string, owner: string, failure?: WorkFailure): Promise<void> {
    const scope = this.host.activeScope();
    await this.host.ensureInternal();
    const physical = table === "outbox" ? "_outbox" : "_timers";
    if (!scope) return void (await this.host.runStatements([releaseStatement(physical, id, owner, failure)]));
    scope.statements.push(releaseStatement(physical, id, owner, failure));
    const row = await mergedRow(this.d1, scope, table, id);
    if (row && row.claimed_by === owner && (row.dispatched_at === null || row.dispatched_at === undefined)) {
      scope[table].set(id, {
        ...row,
        claimed_by: null,
        claimed_until: failure ? new Date(Date.now() + failure.retryInMs).toISOString() : null,
        attempts: Number(row.attempts ?? 0) + (failure ? 1 : 0),
        last_error: failure?.error ?? row.last_error ?? null,
      });
    }
  }
}
