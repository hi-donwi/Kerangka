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
}

/** A blank is how a form, or a record read back, says "no reference". */
function isBlank(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

export class MemoryStore implements StorePort {
  // entityName -> id -> record
  private data: Map<string, Map<string | number, Record<string, unknown>>>;
  private indexes = new Map<string, Map<string, Map<string, Set<string | number>>>>();
  private outbox: OutboxMessage[] = [];
  private timers: TimerEntry[] = [];

  private readonly outgoing = new Map<string, MemoryStoreReference[]>();
  private readonly incoming = new Map<string, MemoryStoreReference[]>();
  private readonly uniqueFields = new Map<string, string[]>();
  private readonly keyFields = new Map<string, string>();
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
    this.data = initialData ?? new Map();
    for (const entityName of this.data.keys()) this.rebuildIndexes(entityName);
  }

  async get<T = Record<string, unknown>>(
    entityName: string,
    id: string | number,
    options?: { tenantId?: string }
  ): Promise<T | null> {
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

    let items = candidateIds
      ? [...candidateIds].map((id) => table.get(id)).filter((item): item is Record<string, unknown> => Boolean(item))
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
      items = items.filter((item) => Object.values(item).some((value) =>
        value !== null && value !== undefined && String(value).toLowerCase().includes(search),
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
    this.assertUnique(entityName, id, data);
    this.assertTargetsExist(entityName, id, data);

    if (options?.tenantId) {
      data.tenantId = options.tenantId;
    }
    data.createdAt = new Date().toISOString();
    data.updatedAt = new Date().toISOString();
    if (options?.actor?.id) {
      data.createdBy = options.actor.id;
      data.updatedBy = options.actor.id;
    }
    // Every record has a version from the start, as a row does in the SQL stores.
    data.version = Number(record.version ?? 1);

    table.set(id, data);
    this.rebuildIndexes(entityName);
    return structuredClone(data) as T;
  }

  async update<T = Record<string, unknown>>(
    entityName: string,
    id: string | number,
    patch: Record<string, unknown>,
    options?: { tenantId?: string; actor?: { id?: string }; expectedVersion?: number }
  ): Promise<T> {
    const existing = await this.get<Record<string, unknown>>(entityName, id, options);
    if (!existing) {
      throw new Error(`Record not found in ${entityName} with id '${id}'`);
    }

    if (options?.expectedVersion !== undefined) {
      const currentVersion = Number(existing.version ?? 0);
      if (currentVersion !== options.expectedVersion) {
        throw new VersionConflictError(
          `Record '${entityName}:${id}' version conflict: expected version ${options.expectedVersion}, got ${currentVersion}`
        );
      }
    }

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

    this.data.get(entityName)!.set(String(id), updated);
    this.rebuildIndexes(entityName);
    return structuredClone(updated) as T;
  }

  async delete(
    entityName: string,
    id: string | number,
    options?: { tenantId?: string; soft?: boolean; actor?: { id?: string } }
  ): Promise<boolean> {
    const existing = await this.get(entityName, id, options);
    if (!existing) return false;

    if (options?.soft) {
      const updated = {
        ...existing,
        deleted: true,
        deletedAt: new Date().toISOString(),
        ...(options?.actor?.id ? { updatedBy: options.actor.id } : {}),
      };
      this.data.get(entityName)!.set(String(id), updated);
      this.rebuildIndexes(entityName);
      return true;
    }

    this.assertNotReferenced(entityName, String(id));
    this.data.get(entityName)!.delete(String(id));
    this.rebuildIndexes(entityName);
    return true;
  }

  async transaction<R>(fn: (txStore: StorePort) => Promise<R>): Promise<R> {
    const dataClone = new Map<string, Map<string | number, Record<string, unknown>>>();
    for (const [k, v] of this.data.entries()) {
      dataClone.set(k, new Map(v.entries()));
    }
    const outboxClone = this.outbox.map((o) => ({ ...o }));
    const timersClone = this.timers.map((t) => ({ ...t }));

    try {
      return await fn(this);
    } catch (err) {
      this.data = dataClone;
      for (const entityName of this.data.keys()) this.rebuildIndexes(entityName);
      this.outbox = outboxClone;
      this.timers = timersClone;
      throw err;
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
      const holders = this.indexes.get(entityName)?.get(field)?.get(indexKey(value));
      if (holders && [...holders].some((holder) => String(holder) !== recordId)) {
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
      const found = typeof value !== "object" && this.data.get(rule.target)?.has(String(value));
      if (!found) throw new ReferenceConstraintError("missing-target", entityName, recordId);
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

  private rebuildIndexes(entityName: string): void {
    const table = this.data.get(entityName);
    if (!table) {
      this.indexes.delete(entityName);
      return;
    }
    const fields = new Map<string, Map<string, Set<string | number>>>();
    for (const [id, record] of table.entries()) {
      for (const [field, value] of Object.entries(record)) {
        if (value === undefined || value === null || typeof value === "object") continue;
        let values = fields.get(field);
        if (!values) {
          values = new Map();
          fields.set(field, values);
        }
        let ids = values.get(indexKey(value));
        if (!ids) {
          ids = new Set();
          values.set(indexKey(value), ids);
        }
        ids.add(id);
      }
    }
    this.indexes.set(entityName, fields);
  }

  // ---------------------------------------------------------------------------
  // Transactional Outbox (ADR-0023 / PLAN.md §8.1)
  // ---------------------------------------------------------------------------

  async enqueueOutbox(message: OutboxMessage): Promise<void> {
    this.outbox.push({
      ...message,
      createdAt: message.createdAt ?? new Date().toISOString(),
    });
  }

  async fetchPendingOutbox(limit = 100): Promise<OutboxMessage[]> {
    return this.outbox
      .filter((m) => !m.dispatchedAt)
      .slice(0, limit)
      .map((m) => structuredClone(m));
  }

  async markOutboxDispatched(id: string): Promise<void> {
    const msg = this.outbox.find((m) => m.id === id);
    if (msg) {
      msg.dispatchedAt = new Date().toISOString();
    }
  }

  // ---------------------------------------------------------------------------
  // Database Timer Table (ADR-0015 / PLAN.md §8.1)
  // ---------------------------------------------------------------------------

  async enqueueTimer(entry: TimerEntry): Promise<void> {
    this.timers.push({
      ...entry,
    });
  }

  async fetchDueTimers(now?: string | Date, limit = 100): Promise<TimerEntry[]> {
    const nowMs = now ? new Date(now).getTime() : Date.now();
    return this.timers
      .filter((t) => !t.dispatchedAt && new Date(t.triggerAt).getTime() <= nowMs)
      .slice(0, limit)
      .map((t) => structuredClone(t));
  }

  async markTimerDispatched(id: string): Promise<void> {
    const entry = this.timers.find((t) => t.id === id);
    if (entry) {
      entry.dispatchedAt = new Date().toISOString();
    }
  }
}
