/**
 * Kerangka In-Memory Store Adapter for fast hermetic testing
 * Specification Version: 0.2
 * Status: Draft
 * License: Apache-2.0
 */

import {
  OutboxMessage,
  QueryFilter,
  QueryOptions,
  QueryResult,
  ReferenceConstraintError,
  StorePort,
  TimerEntry,
  UniqueConstraintError,
  VersionConflictError,
} from "../store.js";
import type { WorkClaim, WorkFailure } from "../shared-work.js";
import { CommitHooks } from "../commit-hooks.js";
import { TransactionGate, type TransactionScope } from "../transaction-gate.js";

function readPath(record: Record<string, unknown>, path: string): unknown {
  return path.split(".").reduce<unknown>((value, key) => {
    if (value === null || typeof value !== "object") return undefined;
    return (value as Record<string, unknown>)[key];
  }, record);
}

const isDecimalText = (value: unknown): boolean => typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value);

function compareValues(left: unknown, right: unknown): number {
  if (left === right) return 0;
  if (left === undefined || left === null) return -1;
  if (right === undefined || right === null) return 1;
  if (typeof left === "number" && typeof right === "number") return left - right;
  // A decimal that no number holds is stored as its wire string (ADR-0057), next to numbers.
  if (typeof left === "number" && isDecimalText(right)) return left - Number(right);
  if (typeof right === "number" && isDecimalText(left)) return Number(left) - right;
  const leftText = String(left ?? "");
  const rightText = String(right ?? "");
  return leftText < rightText ? -1 : leftText > rightText ? 1 : 0;
}

function predicateValue(node: unknown, record: Record<string, unknown>): unknown {
  if (Array.isArray(node)) {
    if (node[0] === "get" && typeof node[1] === "string") return readPath(record, node[1]);
    if (node[0] === "literal") return node[1];
  }
  return node;
}

function samePrimitiveType(left: unknown, right: unknown): boolean {
  if (left === null || left === undefined || right === null || right === undefined) {
    return left === right;
  }
  return typeof left === typeof right && typeof left !== "object";
}

function matchesPredicate(node: unknown, record: Record<string, unknown>): boolean {
  if (!Array.isArray(node) || node.length === 0) return true;
  const [operator, ...args] = node;
  if (operator === "and") return args.every((branch) => matchesPredicate(branch, record));
  // A disjunction or negation is left to the adapter's full evaluator. Returning true is a
  // superset; pushing either by accident could remove rows that a branch or negated predicate
  // needs. See ADR-0039.
  if (operator === "or" || operator === "not") return true;

  const left = predicateValue(args[0], record);
  const right = predicateValue(args[1], record);
  switch (operator) {
    case "==":
      if (right === false && (left === false || left === undefined || left === null)) return true;
      if (left === false && (right === false || right === undefined || right === null)) return true;
      return samePrimitiveType(left, right) ? left === right : true;
    case "!=":
    case "<>":
      return samePrimitiveType(left, right) ? left !== right : true;
    case "<":
    case "<=":
    case ">":
    case ">=": {
      if (!samePrimitiveType(left, right) || left === null || left === undefined) return true;
      const comparison = compareValues(left, right);
      if (operator === "<") return comparison < 0;
      if (operator === "<=") return comparison <= 0;
      if (operator === ">") return comparison > 0;
      return comparison >= 0;
    }
    case "in": {
      if (!Array.isArray(right)) return true;
      if (right.some((value) => !samePrimitiveType(left, value))) return true;
      return right.includes(left);
    }
    // A predicate the in-memory store does not know is advisory: leave it in the candidate set.
    default: return true;
  }
}

function isUnindexed(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "object";
}

function indexKey(value: unknown): string {
  return `${typeof value}:${JSON.stringify(value)}`;
}

/**
 * A reference one entity holds to another: `entity.field` is the key of a record of `target`.
 * The shape of `DeclaredReference` in `@kerangka/compiler`, which derives the rules of a model.
 */
export interface MemoryStoreReference {
  readonly entity: string;
  readonly field: string;
  readonly target: string;
}

/** A field whose value no other record of the entity may hold. The shape of `DeclaredUnique` in `@kerangka/compiler`. */
export interface MemoryStoreUnique {
  readonly entity: string;
  readonly field: string;
}

export interface MemoryStoreOptions {
  /**
   * References to enforce, as a database would with foreign keys: a create or an update that
   * points at a record that does not exist, and a delete of a record that others still point
   * to, throw `ReferenceConstraintError`. Without it the store checks nothing, so a test that
   * seeds records in any order keeps working.
   */
  references?: readonly MemoryStoreReference[];
  /**
   * Fields that are `unique`: a create or an update that gives a field a value another record
   * of the entity already holds throws `UniqueConstraintError`, as a `UNIQUE` column would. A
   * soft deleted record keeps its values, as it keeps its row.
   */
  uniques?: readonly MemoryStoreUnique[];
  /**
   * The property that is the key of each entity, by entity name. A record is stored under the
   * value it has there, so a reference to the entity points at that value, as it does in a
   * database whose primary key is that column. Without it the key is `id`.
   */
  keys?: Readonly<Record<string, string>>;
  /**
   * Whether records belong to tenants. Then a value is unique within a tenant, and a reference points
   * at a record of the same one. Without it `tenantId` is a field like any other.
   */
  multitenant?: boolean;
}

/** A blank is how a form, or a record read back, says "no reference". */
function isBlank(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

/** What was there before a transaction first changed it, newest last. */
type Undo = () => void;

export class MemoryStore implements StorePort {
  // entityName -> id -> record
  private readonly data: Map<string, Map<string | number, Record<string, unknown>>>;
  private readonly indexes = new Map<string, Map<string, Map<string, Set<string | number>>>>();
  /** The place of a record in the order records are listed in: the order they were created in. */
  private readonly places = new Map<string, Map<string | number, number>>();
  // The store a transaction hands out shares every field of this one, so none is ever reassigned.
  private readonly sequence = { next: 0 };
  private readonly outbox: OutboxMessage[] = [];
  private readonly timers: TimerEntry[] = [];
  /** Who holds a message or a timer, and until when. */
  private readonly claims = new WeakMap<OutboxMessage | TimerEntry, { owner?: string; until: number }>();

  private readonly gate = new TransactionGate();
  private readonly commits = new CommitHooks();
  /** Set on the store a transaction hands out. */
  private readonly scope?: TransactionScope;
  /** One list for each open transaction, the innermost last. */
  private readonly undoLists: Undo[][] = [];

  private readonly outgoing = new Map<string, MemoryStoreReference[]>();
  private readonly incoming = new Map<string, MemoryStoreReference[]>();
  private readonly uniqueFields = new Map<string, string[]>();
  private readonly keyFields = new Map<string, string>();
  private readonly multitenant: boolean;
  /** The last number handed out as a generated id, by entity, so a deleted id is not handed out again. */
  private readonly generated = new Map<string, number>();

  constructor(
    initialData?: Map<string, Map<string | number, Record<string, unknown>>>,
    options?: MemoryStoreOptions
  ) {
    for (const rule of options?.references ?? []) {
      this.outgoing.set(rule.entity, [...(this.outgoing.get(rule.entity) ?? []), rule]);
      this.incoming.set(rule.target, [...(this.incoming.get(rule.target) ?? []), rule]);
    }
    for (const rule of options?.uniques ?? []) {
      this.uniqueFields.set(rule.entity, [...(this.uniqueFields.get(rule.entity) ?? []), rule.field]);
    }
    for (const [entity, key] of Object.entries(options?.keys ?? {})) this.keyFields.set(entity, key);
    this.multitenant = options?.multitenant ?? false;
    this.data = initialData ?? new Map();
    for (const [entityName, table] of this.data) {
      for (const [id, record] of table) this.index(entityName, id, undefined, record);
    }
  }

  async get<T = Record<string, unknown>>(
    entityName: string,
    id: string | number,
    options?: { tenantId?: string }
  ): Promise<T | null> {
    return this.gate.enter(() => {
      const record = this.read<Record<string, unknown>>(entityName, id, options);
      return record?.deleted === true ? null : (record as T | null);
    }, this.scope);
  }

  private read<T = Record<string, unknown>>(
    entityName: string,
    id: string | number,
    options?: { tenantId?: string }
  ): T | null {
    const table = this.data.get(entityName);
    if (!table) return null;
    const item = table.get(String(id));
    if (!item) return null;

    if (options?.tenantId && item.tenantId && item.tenantId !== options.tenantId) {
      return null;
    }

    return structuredClone(item) as T;
  }

  async find<T = Record<string, unknown>>(
    entityName: string,
    filter?: QueryFilter,
    options?: QueryOptions
  ): Promise<QueryResult<T>> {
    return this.gate.enter(() => this.list<T>(entityName, filter, options), this.scope);
  }

  private list<T>(entityName: string, filter?: QueryFilter, options?: QueryOptions): QueryResult<T> {
    const table = this.data.get(entityName);
    if (!table) {
      return { items: [], total: 0, limit: options?.limit, offset: options?.offset };
    }

    const constraints: Array<[string, unknown]> = [];
    if (options?.tenantId) constraints.push(["tenantId", options.tenantId]);
    if (filter) constraints.push(...Object.entries(filter));

    let candidateIds: Set<string | number> | undefined;
    for (const [field, value] of constraints) {
      const fieldIndex = this.indexes.get(entityName)?.get(field);
      const ids = fieldIndex?.get(indexKey(value));
      if (!ids) {
        candidateIds = new Set();
        break;
      }
      if (!candidateIds) candidateIds = new Set(ids);
      else candidateIds = new Set([...candidateIds].filter((id) => ids.has(id)));
    }

    const places = this.places.get(entityName);
    let items = candidateIds
      ? [...candidateIds]
          .sort((a, b) => (places?.get(a) ?? 0) - (places?.get(b) ?? 0))
          .map((id) => table.get(id))
          .filter((item): item is Record<string, unknown> => Boolean(item))
      : Array.from(table.values());

    // Soft delete filtering
    if (!options?.includeSoftDeleted) {
      items = items.filter((i) => i.deleted !== true);
    }

    if (options?.tenantId) {
      items = items.filter((i) => i.tenantId === options.tenantId);
    }

    if (filter) {
      items = items.filter((item) => {
        for (const [k, v] of Object.entries(filter)) {
          if (item[k] !== v) return false;
        }
        return true;
      });
    }

    if (options?.where !== undefined) {
      items = items.filter((item) => matchesPredicate(options.where, item));
    }

    const search = options?.search?.trim().toLowerCase();
    if (search) {
      const { unsearched = [] } = options ?? {};
      items = items.filter((item) => Object.entries(item).some(([field, value]) =>
        value !== null && value !== undefined && !unsearched.includes(field) && String(value).toLowerCase().includes(search),
      ));
    }

    const total = items.length;

    if (options?.sort) {
      const clauses = Object.entries(options.sort);
      items.sort((a, b) => {
        for (const [sortField, sortDir] of clauses) {
          const valA = readPath(a, sortField);
          const valB = readPath(b, sortField);
          if (valA === valB) continue;
          const cmp = compareValues(valA, valB);
          return sortDir === "desc" ? -cmp : cmp;
        }
        return 0;
      });
    }

    const offset = options?.offset ?? 0;
    const limit = options?.limit ?? items.length;
    items = items.slice(offset, offset + limit);

    return {
      items: items.map((i) => structuredClone(i) as T),
      total,
      limit: options?.limit,
      offset: options?.offset,
    };
  }

  async create<T = Record<string, unknown>>(
    entityName: string,
    record: Record<string, unknown>,
    options?: { tenantId?: string; actor?: { id?: string } }
  ): Promise<T> {
    return this.gate.enter(() => this.insert<T>(entityName, record, options), this.scope);
  }

  private insert<T>(
    entityName: string,
    record: Record<string, unknown>,
    options?: { tenantId?: string; actor?: { id?: string } }
  ): T {
    if (!this.data.has(entityName)) {
      this.data.set(entityName, new Map());
    }
    const table = this.data.get(entityName)!;

    const data: Record<string, unknown> = structuredClone(record);
    const keyField = this.keyFields.get(entityName);
    const given = keyField !== undefined ? (data[keyField] ?? data.id) : (data.id ?? data.sku ?? data.number);
    const id = isBlank(given) ? this.generateId(entityName, table) : String(given);
    if (table.has(id)) throw new UniqueConstraintError(entityName, keyField ?? "id");
    data.id = id;
    if (options?.tenantId) {
      data.tenantId = options.tenantId;
    }
    this.assertUnique(entityName, id, data);
    this.assertTargetsExist(entityName, id, data);

    data.createdAt = new Date().toISOString();
    data.updatedAt = new Date().toISOString();
    if (options?.actor?.id) {
      data.createdBy = options.actor.id;
      data.updatedBy = options.actor.id;
    }
    // Every record has a version from the start, as a row does in the SQL stores.
    data.version = Number(record.version ?? 1);

    this.put(entityName, id, data);
    return structuredClone(data) as T;
  }

  async update<T = Record<string, unknown>>(
    entityName: string,
    id: string | number,
    patch: Record<string, unknown>,
    options?: { tenantId?: string; actor?: { id?: string }; expectedVersion?: number }
  ): Promise<T> {
    return this.gate.enter(() => this.change<T>(entityName, id, patch, options), this.scope);
  }

  private change<T>(
    entityName: string,
    id: string | number,
    patch: Record<string, unknown>,
    options?: { tenantId?: string; actor?: { id?: string }; expectedVersion?: number }
  ): T {
    const existing = this.read<Record<string, unknown>>(entityName, id, options);
    if (!existing) {
      throw new Error(`Record not found in ${entityName} with id '${id}'`);
    }

    this.assertVersion(entityName, id, existing, options?.expectedVersion);

    const updated: Record<string, unknown> = {
      ...existing,
      ...patch,
      // A write made inside a tenant stays inside it, whatever the patch says.
      ...(options?.tenantId ? { tenantId: options.tenantId } : {}),
      updatedAt: new Date().toISOString(),
      ...(options?.actor?.id ? { updatedBy: options.actor.id } : {}),
    };

    // The store counts versions itself. A caller that sends the whole record back sends the version
    // it read too, and taking that one would leave a changed record looking unchanged.
    updated.version = Number(existing.version ?? 0) + 1;
    this.assertUnique(entityName, String(id), updated, existing);
    this.assertTargetsExist(entityName, String(id), updated, existing);

    this.put(entityName, String(id), updated);
    return structuredClone(updated) as T;
  }

  private assertVersion(
    entityName: string,
    id: string | number,
    existing: Record<string, unknown>,
    expectedVersion: number | undefined
  ): void {
    if (expectedVersion === undefined) return;
    const currentVersion = Number(existing.version ?? 0);
    if (currentVersion !== expectedVersion) {
      throw new VersionConflictError(
        `Record '${entityName}:${id}' version conflict: expected version ${expectedVersion}, got ${currentVersion}`
      );
    }
  }

  async delete(
    entityName: string,
    id: string | number,
    options?: { tenantId?: string; soft?: boolean; actor?: { id?: string }; expectedVersion?: number }
  ): Promise<boolean> {
    return this.gate.enter(() => this.remove(entityName, id, options), this.scope);
  }

  private remove(
    entityName: string,
    id: string | number,
    options?: { tenantId?: string; soft?: boolean; actor?: { id?: string }; expectedVersion?: number }
  ): boolean {
    const existing = this.read<Record<string, unknown>>(entityName, id, options);
    if (!existing) return false;
    this.assertVersion(entityName, id, existing, options?.expectedVersion);

    if (options?.soft) {
      const updated = {
        ...existing,
        deleted: true,
        deletedAt: new Date().toISOString(),
        ...(options?.actor?.id ? { updatedBy: options.actor.id } : {}),
      };
      this.put(entityName, String(id), updated);
      return true;
    }

    this.assertNotReferenced(entityName, String(id));
    this.put(entityName, String(id), undefined);
    return true;
  }

  async transaction<R>(fn: (txStore: StorePort) => Promise<R>): Promise<R> {
    return this.commits.transaction(() => this.gate.transaction(async (scope) => {
      const undo: Undo[] = [];
      this.undoLists.push(undo);
      try {
        const result = await fn(Object.create(this, { scope: { value: scope } }) as MemoryStore);
        // What a nested transaction did is undone with the one around it.
        this.undoLists.at(-2)?.push(...undo);
        return result;
      } catch (err) {
        for (const step of undo.reverse()) step();
        throw err;
      } finally {
        this.undoLists.pop();
      }
    }, this.scope));
  }

  afterCommit(work: () => Promise<void>): Promise<void> {
    return this.commits.afterCommit(work);
  }

  /** Runs a change that an open transaction must be able to take back. */
  private undoable(change: () => void, undo: Undo): void {
    this.undoLists.at(-1)?.push(undo);
    change();
  }

  /** Stores a record, or removes it when there is none, and keeps the indexes in step. */
  private put(entityName: string, id: string, record: Record<string, unknown> | undefined): void {
    const before = this.data.get(entityName)?.get(id);
    const place = this.places.get(entityName)?.get(id);
    this.undoable(
      () => this.write(entityName, id, record),
      () => this.write(entityName, id, before, place)
    );
  }

  private write(entityName: string, id: string, record: Record<string, unknown> | undefined, place?: number): void {
    const table = this.data.get(entityName)!;
    const before = table.get(id);
    this.index(entityName, id, before, record, place);
    if (record) table.set(id, record);
    else table.delete(id);
    // A record that is put back goes back to its place, not to the end of the table.
    if (record && !before && place !== undefined) {
      const places = this.places.get(entityName)!;
      const entries = [...table].sort(([a], [b]) => places.get(a)! - places.get(b)!);
      table.clear();
      for (const [key, value] of entries) table.set(key, value);
    }
  }

  /**
   * The next id for a record that came without a key: the lowest number above every one handed
   * out before that no record holds. Counting the records would hand out the id of a record
   * that is still there once an earlier one has been deleted.
   */
  private generateId(entityName: string, table: Map<string | number, Record<string, unknown>>): string {
    let next = Math.max(this.generated.get(entityName) ?? 0, table.size) + 1;
    while (table.has(String(next))) next += 1;
    this.generated.set(entityName, next);
    return String(next);
  }

  /** Whether two records can be of one tenant. One without a tenant, such as a seeded one, is seen by all of them. */
  private sameTenant(a: Record<string, unknown>, b: Record<string, unknown> | undefined): boolean {
    return !this.multitenant || !a.tenantId || !b?.tenantId || a.tenantId === b.tenantId;
  }

  /**
   * Refuses a record that gives a `unique` field a value another record holds. On an update only
   * a field that changed is checked, as a database checks a constraint only when its column is
   * written. Missing and null values are absent; an empty string is a value like any other.
   */
  private assertUnique(
    entityName: string,
    recordId: string,
    record: Record<string, unknown>,
    before?: Record<string, unknown>
  ): void {
    for (const field of this.uniqueFields.get(entityName) ?? []) {
      const value = record[field];
      if (value === undefined || value === null || typeof value === "object") continue;
      if (before && before[field] === value) continue;
      const holders = this.indexes.get(entityName)?.get(field)?.get(indexKey(value)) ?? [];
      const table = this.data.get(entityName);
      if ([...holders].some((holder) => String(holder) !== recordId && this.sameTenant(record, table?.get(holder)))) {
        throw new UniqueConstraintError(entityName, field);
      }
    }
  }

  /**
   * Refuses a record whose reference fields point at records that are not there. On an update
   * only a field that changed is checked, as a database checks a foreign key only when its
   * column is written, so a record that already held a dangling reference can still be saved.
   */
  private assertTargetsExist(
    entityName: string,
    recordId: string,
    record: Record<string, unknown>,
    before?: Record<string, unknown>
  ): void {
    for (const rule of this.outgoing.get(entityName) ?? []) {
      const value = record[rule.field];
      if (isBlank(value)) continue;
      if (before && before[rule.field] === value) continue;
      const target = typeof value === "object" ? undefined : this.data.get(rule.target)?.get(String(value));
      if (!target || !this.sameTenant(record, target)) throw new ReferenceConstraintError("missing-target", entityName, recordId);
    }
  }

  /**
   * Refuses to remove a record that another still points to. Every record counts, a soft
   * deleted one included, because a foreign key counts every row that is still there.
   */
  private assertNotReferenced(entityName: string, recordId: string): void {
    for (const rule of this.incoming.get(entityName) ?? []) {
      for (const [otherId, record] of this.data.get(rule.entity)?.entries() ?? []) {
        if (rule.entity === entityName && String(otherId) === recordId) continue;
        const value = record[rule.field];
        if (!isBlank(value) && typeof value !== "object" && String(value) === recordId) {
          throw new ReferenceConstraintError("in-use", entityName, recordId);
        }
      }
    }
  }

  /** Moves a record from the values it had to the values it has. */
  private index(
    entityName: string,
    id: string | number,
    before: Record<string, unknown> | undefined,
    after: Record<string, unknown> | undefined,
    place?: number
  ): void {
    const fields = this.indexes.get(entityName) ?? new Map<string, Map<string, Set<string | number>>>();
    this.indexes.set(entityName, fields);
    const places = this.places.get(entityName) ?? new Map<string | number, number>();
    this.places.set(entityName, places);

    for (const [field, value] of Object.entries(before ?? {})) {
      if (isUnindexed(value) || after?.[field] === value) continue;
      const values = fields.get(field);
      const ids = values?.get(indexKey(value));
      ids?.delete(id);
      if (ids?.size === 0) values!.delete(indexKey(value));
    }
    for (const [field, value] of Object.entries(after ?? {})) {
      if (isUnindexed(value) || before?.[field] === value) continue;
      let values = fields.get(field);
      if (!values) fields.set(field, (values = new Map()));
      let ids = values.get(indexKey(value));
      if (!ids) values.set(indexKey(value), (ids = new Set()));
      ids.add(id);
    }

    if (!after) places.delete(id);
    else if (!places.has(id)) places.set(id, place ?? this.sequence.next++);
  }

  // ---------------------------------------------------------------------------
  // Transactional Outbox (ADR-0023 / PLAN.md §8.1)
  // ---------------------------------------------------------------------------

  async enqueueOutbox(message: OutboxMessage, claim?: WorkClaim): Promise<void> {
    const entry = { ...message, createdAt: message.createdAt ?? new Date().toISOString() };
    if (claim) this.claims.set(entry, { owner: claim.owner, until: Date.now() + claim.leaseMs });
    return this.gate.enter(() => this.undoable(
      () => void this.outbox.push(entry),
      () => void this.outbox.splice(this.outbox.indexOf(entry), 1)
    ), this.scope);
  }

  async fetchPendingOutbox(limit = 100): Promise<OutboxMessage[]> {
    return this.gate.enter(() => this.outbox
      .filter((m) => !m.dispatchedAt)
      .slice(0, limit)
      .map((m) => structuredClone(m)), this.scope);
  }

  async markOutboxDispatched(id: string): Promise<void> {
    return this.gate.enter(() => this.markDispatched(this.outbox.find((m) => m.id === id)), this.scope);
  }

  async claimOutbox(claim: WorkClaim, limit = 100): Promise<OutboxMessage[]> {
    return this.gate.enter(() => this.take(this.outbox, (m) => m.createdAt!, claim, limit), this.scope);
  }

  async releaseOutbox(id: string, owner: string, failure?: WorkFailure): Promise<void> {
    return this.gate.enter(() => this.release(this.outbox, id, owner, failure), this.scope);
  }

  // ---------------------------------------------------------------------------
  // Database Timer Table (ADR-0015 / PLAN.md §8.1)
  // ---------------------------------------------------------------------------

  async enqueueTimer(entry: TimerEntry): Promise<void> {
    const timer = { ...entry };
    return this.gate.enter(() => {
      if (this.timers.some(({ id }) => id === timer.id)) return;
      this.undoable(
        () => void this.timers.push(timer),
        () => void this.timers.splice(this.timers.indexOf(timer), 1)
      );
    }, this.scope);
  }

  async fetchDueTimers(now?: string | Date, limit = 100): Promise<TimerEntry[]> {
    const nowMs = now ? new Date(now).getTime() : Date.now();
    return this.gate.enter(() => this.timers
      .filter((t) => !t.dispatchedAt && new Date(t.triggerAt).getTime() <= nowMs)
      .slice(0, limit)
      .map((t) => structuredClone(t)), this.scope);
  }

  async markTimerDispatched(id: string): Promise<void> {
    return this.gate.enter(() => this.markDispatched(this.timers.find((t) => t.id === id)), this.scope);
  }

  async claimDueTimers(claim: WorkClaim, now?: string | Date, limit = 100): Promise<TimerEntry[]> {
    const nowMs = now ? new Date(now).getTime() : Date.now();
    return this.gate.enter(
      () => this.take(this.timers.filter((t) => new Date(t.triggerAt).getTime() <= nowMs), (t) => t.triggerAt, claim, limit),
      this.scope
    );
  }

  async releaseTimer(id: string, owner: string, failure?: WorkFailure): Promise<void> {
    return this.gate.enter(() => this.release(this.timers, id, owner, failure), this.scope);
  }

  async rescheduleTimer(id: string, triggerAt: string): Promise<void> {
    return this.gate.enter(() => {
      const timer = this.timers.find((t) => t.id === id && !t.dispatchedAt);
      if (!timer) return;
      const { attempts, lastError, triggerAt: before } = timer;
      this.undoable(
        () => void Object.assign(timer, { triggerAt, attempts: undefined, lastError: undefined }),
        () => void Object.assign(timer, { triggerAt: before, attempts, lastError })
      );
      this.hold(timer, { until: 0 });
    }, this.scope);
  }

  private take<T extends OutboxMessage | TimerEntry>(
    entries: readonly T[],
    since: (entry: T) => string,
    claim: WorkClaim,
    limit: number
  ): T[] {
    const now = Date.now();
    const free = entries
      .filter((e) => !e.dispatchedAt && (this.claims.get(e)?.until ?? 0) <= now)
      .sort((a, b) => Date.parse(since(a)) - Date.parse(since(b)))
      .slice(0, limit);
    for (const entry of free) this.hold(entry, { owner: claim.owner, until: now + claim.leaseMs });
    return free.map((entry) => structuredClone(entry));
  }

  private release(entries: readonly (OutboxMessage | TimerEntry)[], id: string, owner: string, failure?: WorkFailure): void {
    const entry = entries.find((e) => e.id === id && !e.dispatchedAt);
    if (!entry || this.claims.get(entry)?.owner !== owner) return;
    this.hold(entry, { until: Date.now() + (failure?.retryInMs ?? 0) });
    if (!failure) return;
    const { attempts, lastError } = entry;
    this.undoable(
      () => void Object.assign(entry, { attempts: (attempts ?? 0) + 1, lastError: failure.error }),
      () => void Object.assign(entry, { attempts, lastError })
    );
  }

  private hold(entry: OutboxMessage | TimerEntry, claim: { owner?: string; until: number }): void {
    const before = this.claims.get(entry);
    this.undoable(
      () => void this.claims.set(entry, claim),
      () => void (before ? this.claims.set(entry, before) : this.claims.delete(entry))
    );
  }

  private markDispatched(entry: { dispatchedAt?: string } | undefined): void {
    if (!entry) return;
    const before = entry.dispatchedAt;
    this.undoable(
      () => { entry.dispatchedAt = new Date().toISOString(); },
      () => { entry.dispatchedAt = before; }
    );
  }
}
