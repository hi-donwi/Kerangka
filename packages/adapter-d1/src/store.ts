/**
 * @kerangka/adapter-d1
 * Cloudflare D1 store adapter. Every write is one statement or one atomic `batch()`, and a
 * transaction collects its statements until its callback resolves. Reads inside a transaction
 * see the writes that wait for the batch.
 *
 * Status: Draft 0.1
 * License: Apache-2.0
 */

import type { KIRDocument } from "@kerangka/compiler";
import {
  CommitHooks,
  type OutboxMessage,
  type QueryFilter,
  type QueryOptions,
  type QueryResult,
  type StorePort,
  type TimerEntry,
  type WorkClaim,
  type WorkFailure,
} from "@kerangka/ports";
import type { D1DatabaseLike, D1Result } from "./d1.js";
import { contextForError, translateWriteError } from "./errors.js";
import { JsonLayout } from "./json/layout.js";
import type { LayoutMode, ReadScope, RecordLayout } from "./layout.js";
import { mergeScope, newScope, setOverlayRecord, type TxScope } from "./overlay.js";
import { findInTransaction } from "./overlay-query.js";
import { ensureInternalTables } from "./shared-tables.js";
import { SharedWorkStore } from "./shared-work-methods.js";
import { assertVersion, readRecord } from "./store-reads.js";
import { TableLayout } from "./tables/layout.js";
import type { Statement, WritePlan } from "./statements.js";

export interface D1StoreOptions {
  d1: D1DatabaseLike;
  kir?: KIRDocument;
  /** `tables` keeps one physical table per entity; `json` keeps metadata rows with indexed JSON. */
  layout?: LayoutMode;
}

export class D1Store implements StorePort {
  readonly d1: D1DatabaseLike;
  readonly kir?: KIRDocument;
  readonly layout: RecordLayout;
  private readonly commits: CommitHooks;
  private readonly scope?: TxScope;
  private internal?: Promise<void>;

  constructor(options: D1StoreOptions) {
    if (!options.d1) throw new Error("D1Store needs a D1 database binding.");
    this.d1 = options.d1;
    this.kir = options.kir;
    this.commits = CommitHooks.of(this);
    const mode = options.layout ?? "tables";
    if (mode === "json" && !options.kir) throw new Error("The JSON layout needs a KIR document.");
    this.layout = mode === "json" ? new JsonLayout(options.d1, options.kir!) : new TableLayout(options.d1, options.kir);
  }

  /** Bound to this store, so a transaction's store buffers its outbox and timer writes. */
  private sharedWork(): SharedWorkStore {
    return new SharedWorkStore({
      d1: this.d1,
      activeScope: () => this.activeScope(),
      ensureInternal: () => this.ensureInternal(),
      runStatements: (statements) => this.runStatements(statements),
    });
  }

  /** Initializes the internal tables, then the physical tables or the JSON tables. */
  async initSchema(): Promise<void> {
    await this.ensureInternal();
    await this.layout.initSchema();
  }

  /** Creates or upgrades the internal tables, once per store. */
  ensureInternal(): Promise<void> {
    if (!this.internal) {
      this.internal = ensureInternalTables(this.d1).catch((err: unknown) => {
        this.internal = undefined;
        throw err;
      });
    }
    return this.internal;
  }

  /** The open transaction, refused once it is over. */
  private activeScope(): TxScope | undefined {
    if (this.scope?.over) throw new Error("The transaction is over, and its store cannot be used any more.");
    if (this.scope?.nestedTransactionOpen) throw new Error("The transaction has an active nested transaction.");
    return this.scope;
  }

  private withScope(scope: TxScope): D1Store {
    return Object.create(this, { scope: { value: scope } }) as D1Store;
  }

  /** Adds a statement to the batch of the open transaction, to be stored with its other writes. */
  async stage(item: Statement): Promise<void> {
    const scope = this.activeScope();
    if (!scope) throw new Error("A statement is staged inside a transaction only.");
    scope.statements.push(item);
  }

  private async runStatements(statements: readonly Statement[]): Promise<D1Result[]> {
    if (statements.length === 1) {
      const only = statements[0]!;
      return [await this.d1.prepare(only.sql).bind(...only.params).all<Record<string, unknown>>()];
    }
    const prepared = statements.map((item) => this.d1.prepare(item.sql).bind(...item.params));
    return this.d1.batch(prepared) as Promise<D1Result[]>;
  }

  private async applyPlan(plan: WritePlan): Promise<void> {
    try {
      await this.runStatements(plan.statements);
    } catch (err) {
      await translateWriteError(err, plan.context, this.layout);
    }
  }

  private buffer(scope: TxScope, plan: WritePlan): void {
    scope.statements.push(...plan.statements);
    scope.contexts.push(plan.context);
  }

  async get<T = Record<string, unknown>>(
    entityName: string,
    id: string | number,
    options?: { tenantId?: string; includeSoftDeleted?: boolean }
  ): Promise<T | null> {
    const scope = this.activeScope();
    const record = await readRecord(this.layout, scope, entityName, id, options);
    return record as T | null;
  }

  async find<T = Record<string, unknown>>(
    entityName: string,
    filter?: QueryFilter,
    options?: QueryOptions
  ): Promise<QueryResult<T>> {
    const scope = this.activeScope();
    if (!scope) return this.layout.find(entityName, filter, options) as Promise<QueryResult<T>>;
    return findInTransaction<T>(this.layout, scope, entityName, filter, options);
  }

  async create<T = Record<string, unknown>>(
    entityName: string,
    record: Record<string, unknown>,
    options?: { tenantId?: string; actor?: { id?: string } }
  ): Promise<T> {
    const scope = this.activeScope();
    await this.ensureInternal();
    const plan = await this.layout.writeCreate(entityName, record, options);
    const id = plan.context.recordId ?? (plan.record?.[this.layout.keyOf(entityName)] as string | number | undefined);
    if (scope) {
      this.buffer(scope, plan);
      setOverlayRecord(scope, entityName, id, plan.record ?? null);
      return plan.record as T;
    }
    await this.applyPlan(plan);
    const created = await this.layout.read(entityName, id!, { tenantId: options?.tenantId, includeSoftDeleted: true });
    return (created ?? plan.record) as T;
  }

  async update<T = Record<string, unknown>>(
    entityName: string,
    id: string | number,
    patch: Record<string, unknown>,
    options?: { tenantId?: string; actor?: { id?: string }; expectedVersion?: number }
  ): Promise<T> {
    const scope = this.activeScope();
    await this.ensureInternal();
    const existing = await readRecord(this.layout, scope, entityName, id, {
      tenantId: options?.tenantId,
      includeSoftDeleted: true,
    });
    if (!existing) throw new Error(`Record ${entityName} with id ${id} not found`);
    assertVersion(entityName, id, existing, options?.expectedVersion);
    const plan = await this.layout.writeUpdate(entityName, existing, id, patch, options);
    if (scope) {
      this.buffer(scope, plan);
      setOverlayRecord(scope, entityName, id, plan.record ?? null);
      return plan.record as T;
    }
    await this.applyPlan(plan);
    const updated = await this.layout.read(entityName, id, { tenantId: options?.tenantId, includeSoftDeleted: true });
    return (updated ?? plan.record) as T;
  }

  async delete(
    entityName: string,
    id: string | number,
    options?: { tenantId?: string; soft?: boolean; actor?: { id?: string }; expectedVersion?: number }
  ): Promise<boolean> {
    const scope = this.activeScope();
    await this.ensureInternal();
    const existing = await readRecord(this.layout, scope, entityName, id, {
      tenantId: options?.tenantId,
      includeSoftDeleted: true,
    });
    if (!existing) return false;
    assertVersion(entityName, id, existing, options?.expectedVersion);
    const plan = await this.layout.writeDelete(entityName, existing, id, options);
    if (scope) {
      this.buffer(scope, plan);
      setOverlayRecord(scope, entityName, id, plan.removed ? null : (plan.record ?? null));
      return true;
    }
    await this.applyPlan(plan);
    return true;
  }

  async transaction<R>(fn: (txStore: StorePort) => Promise<R>): Promise<R> {
    await this.ensureInternal();
    const parent = this.activeScope();
    if (parent) parent.nestedTransactionOpen = true;
    try {
      return await this.commits.transaction(async () => {
        const scope = newScope(parent);
        const tx = this.withScope(scope);
        let result: R;
        try {
          result = await fn(tx);
        } catch (err) {
          scope.over = true;
          throw err;
        }
        scope.over = true;
        if (parent) mergeScope(parent, scope);
        else await this.flush(scope);
        return result;
      }, parent !== undefined);
    } finally {
      if (parent) parent.nestedTransactionOpen = false;
    }
  }

  private async flush(scope: TxScope): Promise<void> {
    if (scope.statements.length === 0) return;
    try {
      await this.runStatements(scope.statements);
    } catch (err) {
      await translateWriteError(err, contextForError(err, scope.contexts), this.layout);
    }
  }

  async afterCommit(work: () => Promise<void>): Promise<void> {
    this.activeScope();
    await this.commits.afterCommit(work);
  }

  // Outbox and timers are delegated to the shared-work module.
  enqueueOutbox(message: OutboxMessage, claim?: WorkClaim): Promise<void> {
    return this.sharedWork().enqueueOutbox(message, claim);
  }

  fetchPendingOutbox(limit?: number): Promise<OutboxMessage[]> {
    return this.sharedWork().fetchPendingOutbox(limit);
  }

  claimOutbox(claim: WorkClaim, limit?: number): Promise<OutboxMessage[]> {
    return this.sharedWork().claimOutbox(claim, limit);
  }

  releaseOutbox(id: string, owner: string, failure?: WorkFailure): Promise<void> {
    return this.sharedWork().releaseOutbox(id, owner, failure);
  }

  markOutboxDispatched(id: string): Promise<void> {
    return this.sharedWork().markOutboxDispatched(id);
  }

  enqueueTimer(entry: TimerEntry): Promise<void> {
    return this.sharedWork().enqueueTimer(entry);
  }

  fetchDueTimers(now?: string | Date, limit?: number): Promise<TimerEntry[]> {
    return this.sharedWork().fetchDueTimers(now, limit);
  }

  claimDueTimers(claim: WorkClaim, now?: string | Date, limit?: number): Promise<TimerEntry[]> {
    return this.sharedWork().claimDueTimers(claim, now, limit);
  }

  releaseTimer(id: string, owner: string, failure?: WorkFailure): Promise<void> {
    return this.sharedWork().releaseTimer(id, owner, failure);
  }

  rescheduleTimer(id: string, triggerAt: string): Promise<void> {
    return this.sharedWork().rescheduleTimer(id, triggerAt);
  }

  markTimerDispatched(id: string): Promise<void> {
    return this.sharedWork().markTimerDispatched(id);
  }
}
