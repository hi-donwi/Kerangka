/**
 * Kerangka SQLite Store Adapter
 * Specification Version: 0.2
 * Status: Draft
 * License: Apache-2.0
 */

import { randomUUID } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
  columnOf,
  generateDDL,
  isDeclaredProperty,
  KIRDocument,
  quoteIdentifier,
  tenantColumn,
  toSnakeCase,
} from "@kerangka/compiler";
import {
  OutboxMessage,
  QueryFilter,
  QueryOptions,
  QueryResult,
  ReferenceConstraintError,
  type ReferenceConstraintKind,
  StorePort,
  TimerEntry,
  UniqueConstraintError,
  DecimalPrecisionError,
  UnknownFieldError,
  VersionConflictError,
} from "@kerangka/ports";

/** SQLITE_CONSTRAINT_FOREIGNKEY, the extended result code `node:sqlite` reports as `errcode`. */
const SQLITE_CONSTRAINT_FOREIGNKEY = 787;
/** SQLITE_CONSTRAINT_PRIMARYKEY: a second record with the same key. */
const SQLITE_CONSTRAINT_PRIMARYKEY = 1555;
/** SQLITE_CONSTRAINT_UNIQUE: a second record with the same value in a column declared `UNIQUE`. */
const SQLITE_CONSTRAINT_UNIQUE = 2067;

/** The significant digits of a decimal that survive in SQLite, which stores it as a binary float. */
const REAL_DIGITS = 15;

const SORT_DIRECTIONS: Readonly<Record<string, string>> = { asc: "ASC", desc: "DESC" };

/** A page size or an offset, which a statement holds as a number and nothing else. */
function wholeNumber(value: number, name: string): number {
  if (!Number.isSafeInteger(value)) throw new RangeError(`${name} must be a whole number.`);
  return value;
}

export interface SqliteStoreOptions {
  dbPath?: string;
  database?: DatabaseSync;
  kir?: KIRDocument;
}

/** The type of a column built from a value rather than from the model. */
function columnType(value: unknown): string {
  if (typeof value === "number") return Number.isInteger(value) ? "INTEGER" : "REAL";
  return typeof value === "boolean" ? "INTEGER" : "TEXT";
}

export class SqliteStore implements StorePort {
  readonly db: DatabaseSync;
  readonly kir?: KIRDocument;
  private inTransaction = false;

  constructor(options: SqliteStoreOptions = {}) {
    this.kir = options.kir;
    this.db = options.database ?? new DatabaseSync(options.dbPath ?? ":memory:");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.initInternalTables();
  }

  /**
   * Initializes the internal outbox and timers tables.
   */
  private initInternalTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS _outbox (
        id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        payload TEXT NOT NULL,
        aggregate_id TEXT,
        aggregate_type TEXT,
        tenant_id TEXT,
        created_at TEXT NOT NULL,
        dispatched_at TEXT
      );
      CREATE TABLE IF NOT EXISTS _timers (
        id TEXT PRIMARY KEY,
        target TEXT NOT NULL,
        payload TEXT,
        trigger_at TEXT NOT NULL,
        dispatched_at TEXT
      );
    `);
  }

  /**
   * Initializes the database tables and indexes from the provided KIR model.
   */
  initSchema(): void {
    if (!this.kir) {
      throw new Error("Cannot initialize schema: No KIR document was provided to SqliteStore");
    }
    const ddl = generateDDL(this.kir, { dialect: "sqlite" });
    this.db.exec(ddl);

    // Upgrade tables created before these runtime-owned columns were part of generated DDL.
    for (const entityName of Object.keys(this.kir.entities)) {
      const tableName = toSnakeCase(entityName);
      const systemColumns: Array<[string, string]> = [
        ["version", "INTEGER NOT NULL DEFAULT 1"],
        ["deleted", "INTEGER NOT NULL DEFAULT 0"],
        ["deleted_at", "TEXT"],
      ];
      for (const [columnName, definition] of systemColumns) {
        if (!this.hasColumn(tableName, columnName)) {
          this.db.exec(`ALTER TABLE ${quoteIdentifier(tableName)} ADD COLUMN ${quoteIdentifier(columnName)} ${definition};`);
        }
      }
    }
  }

  async get<T = Record<string, unknown>>(
    entityName: string,
    id: string | number,
    options?: { tenantId?: string; includeSoftDeleted?: boolean }
  ): Promise<T | null> {
    const tableName = toSnakeCase(entityName);
    if (!this.tableExists(tableName)) return null;

    const pkCol = this.getPkColumn(entityName);
    const tenantCol = this.getTenantColumn();

    let sql = `SELECT * FROM ${quoteIdentifier(tableName)} WHERE ${quoteIdentifier(pkCol)} = ?`;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const params: any[] = [id];

    if (tenantCol && options?.tenantId && this.hasColumn(tableName, tenantCol)) {
      sql += ` AND ${quoteIdentifier(tenantCol)} = ?`;
      params.push(options.tenantId);
    }

    if (!options?.includeSoftDeleted && this.hasColumn(tableName, "deleted")) {
      sql += ` AND ("deleted" = 0 OR "deleted" IS NULL)`;
    }

    const stmt = this.db.prepare(sql);
    const row = stmt.get(...params) as Record<string, unknown> | undefined;

    if (!row) return null;
    return this.deserializeRow(entityName, row) as T;
  }

  async find<T = Record<string, unknown>>(
    entityName: string,
    filter?: QueryFilter,
    options?: QueryOptions
  ): Promise<QueryResult<T>> {
    const tableName = toSnakeCase(entityName);
    if (!this.tableExists(tableName)) {
      return { items: [], total: 0, limit: options?.limit, offset: options?.offset };
    }

    const tenantCol = this.getTenantColumn();
    const whereClauses: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const params: any[] = [];

    if (tenantCol && options?.tenantId && this.hasColumn(tableName, tenantCol)) {
      whereClauses.push(`${quoteIdentifier(tenantCol)} = ?`);
      params.push(options.tenantId);
    }

    if (!options?.includeSoftDeleted && this.hasColumn(tableName, "deleted")) {
      whereClauses.push(`("deleted" = 0 OR "deleted" IS NULL)`);
    }

    if (filter) {
      const columns = this.columnNames(tableName);
      for (const [k, v] of Object.entries(filter)) {
        const column = this.readColumn(entityName, k, columns);
        if (column === undefined) {
          whereClauses.push("1 = 0");
          continue;
        }
        whereClauses.push(`${column} = ?`);
        params.push(this.serializeValue(v));
      }
    }

    const predicateSql = this.buildPredicate(entityName, options?.where, tableName, params);
    if (predicateSql) whereClauses.push(predicateSql);

    const search = options?.search?.trim();
    if (search) {
      const entity = this.kir?.entities?.[entityName];
      const searchableFields = Object.entries(entity?.fields ?? {})
        .filter(([, field]) => ["string", "text", "enum", "ref"].includes(String((field as { type?: unknown }).type)))
        .map(([field]) => field);
      if (entity?.key && !searchableFields.includes(entity.key)) searchableFields.push(entity.key);
      if (searchableFields.length > 0) {
        params.push(`%${search}%`);
        whereClauses.push(`(${searchableFields.map((field) => `LOWER(CAST(${quoteIdentifier(toSnakeCase(field))} AS TEXT)) LIKE LOWER(?)`).join(" OR ")})`);
      }
    }

    const whereSql = whereClauses.length > 0 ? ` WHERE ${whereClauses.join(" AND ")}` : "";

    // Count total
    const countStmt = this.db.prepare(`SELECT COUNT(*) as count FROM ${quoteIdentifier(tableName)}${whereSql}`);
    const countRow = countStmt.get(...params) as { count: number };
    const total = countRow?.count ?? 0;

    // Fetch items
    let querySql = `SELECT * FROM ${quoteIdentifier(tableName)}${whereSql}`;

    if (options?.sort) {
      const columns = this.columnNames(tableName);
      const orderClauses: string[] = [];
      for (const [k, dir] of Object.entries(options.sort)) {
        const direction = SORT_DIRECTIONS[String(dir).toLowerCase()];
        if (!direction) throw new RangeError("A sort direction must be asc or desc.");
        const column = this.readColumn(entityName, k, columns);
        if (column !== undefined) orderClauses.push(`${column} ${direction}`);
      }
      if (orderClauses.length > 0) querySql += ` ORDER BY ${orderClauses.join(", ")}`;
    }

    if (options?.limit !== undefined) {
      querySql += ` LIMIT ${wholeNumber(options.limit, "limit")}`;
      if (options.offset !== undefined) {
        querySql += ` OFFSET ${wholeNumber(options.offset, "offset")}`;
      }
    }

    const fetchStmt = this.db.prepare(querySql);
    const rows = fetchStmt.all(...params) as Record<string, unknown>[];

    const items = rows.map((r) => this.deserializeRow(entityName, r) as T);

    return {
      items,
      total,
      limit: options?.limit,
      offset: options?.offset,
    };
  }

  private buildPredicate(
    entityName: string,
    node: unknown,
    tableName: string,
    params: unknown[],
  ): string | undefined {
    if (!Array.isArray(node) || node.length === 0) return undefined;
    const [operator, ...args] = node;
    if (operator === "and") {
      const clauses: string[] = [];
      for (const branch of args) {
        const branchParams = [...params];
        const clause = this.buildPredicate(entityName, branch, tableName, branchParams);
        if (clause) {
          params.splice(0, params.length, ...branchParams);
          clauses.push(clause);
        }
      }
      return clauses.length > 0 ? `(${clauses.join(" AND ")})` : undefined;
    }
    if (operator === "or") {
      const candidateParams = [...params];
      const clauses = args.map((branch) => this.buildPredicate(entityName, branch, tableName, candidateParams));
      if (clauses.some((clause) => !clause)) return undefined;
      params.splice(0, params.length, ...candidateParams);
      return clauses.length > 0 ? `(${clauses.join(" OR ")})` : undefined;
    }
    if (operator === "not") {
      const candidateParams = [...params];
      const clause = this.buildPredicate(entityName, args[0], tableName, candidateParams);
      if (clause) params.splice(0, params.length, ...candidateParams);
      return clause ? `(NOT ${clause})` : undefined;
    }

    const left = args[0];
    if (!Array.isArray(left) || left[0] !== "get" || typeof left[1] !== "string") return undefined;
    const field = left[1];
    const entity = this.kir?.entities?.[entityName];
    if (!entity || (field !== entity.key && !(field in entity.fields)) || !this.hasColumn(tableName, toSnakeCase(field))) {
      return undefined;
    }
    const column = quoteIdentifier(toSnakeCase(field));
    const value = args[1];
    if (Array.isArray(value) && operator === "in") {
      if (value.length === 0) return "1 = 0";
      params.push(...value);
      return `${column} IN (${value.map(() => "?").join(", ")})`;
    }
    if (operator === "between" && Array.isArray(value) && value.length === 2) {
      params.push(value[0], value[1]);
      return `${column} BETWEEN ? AND ?`;
    }
    if (value === null || value === undefined || Array.isArray(value)) return undefined;
    if (operator === "like") {
      params.push(`%${String(value)}%`);
      return `LOWER(CAST(${column} AS TEXT)) LIKE LOWER(?)`;
    }
    const sqlOperator: Record<string, string> = { "==": "=", "!=": "<>", "<": "<", "<=": "<=", ">": ">", ">=": ">=" };
    const comparison = sqlOperator[String(operator)];
    if (!comparison) return undefined;
    params.push(value);
    return `${column} ${comparison} ?`;
  }

  /**
   * Runs a write, turning a foreign key violation into a `ReferenceConstraintError`. The caller
   * names which kind it can be: a violation on an insert or an update is a reference to a record
   * that is not there, and one on a delete is a record that is still referenced. Every other
   * error goes through unchanged.
   */
  private guardWrite<R>(
    kind: ReferenceConstraintKind,
    entityName: string,
    recordId: string | number | undefined,
    run: () => R
  ): R {
    try {
      return run();
    } catch (err) {
      const errcode = (err as { errcode?: number } | null)?.errcode;
      if (errcode === SQLITE_CONSTRAINT_FOREIGNKEY) {
        throw new ReferenceConstraintError(kind, entityName, recordId === undefined ? undefined : String(recordId));
      }
      if (errcode === SQLITE_CONSTRAINT_PRIMARYKEY || errcode === SQLITE_CONSTRAINT_UNIQUE) {
        throw new UniqueConstraintError(entityName, this.violatedProperty(entityName, err));
      }
      throw err;
    }
  }

  /**
   * The property a unique violation is about. SQLite words it `UNIQUE constraint failed:
   * table.column`; when that cannot be read the key is the best answer, since a second record
   * with the same key is the violation every table has.
   */
  private violatedProperty(entityName: string, err: unknown): string {
    const key = this.kir?.entities[entityName]?.key ?? "id";
    const column = /constraint failed: [^.\s,]+\.([^\s,]+)/.exec(err instanceof Error ? err.message : "")?.[1];
    if (!column || column === toSnakeCase(key)) return key;
    const fields = Object.keys(this.kir?.entities[entityName]?.fields ?? {});
    return fields.find((field) => toSnakeCase(field) === column) ?? column;
  }

  /**
   * Refuses a record that gives a field the model declares `unique` a value another record
   * holds. A table that was built from data has no `UNIQUE` column to refuse it, so the store
   * asks; with nothing awaited between the question and the write, no other write in this
   * process can slip in. Missing and null values are absent; an empty string is a value. A soft deleted
   * record still counts, as its row does.
   */
  private assertUnique(entityName: string, values: Record<string, unknown>, selfId?: string | number): void {
    const entity = this.kir?.entities[entityName];
    if (!entity) return;
    const tableName = toSnakeCase(entityName);
    const pkCol = this.getPkColumn(entityName);
    for (const [field, def] of Object.entries(entity.fields ?? {})) {
      if (!def.unique || field === entity.key) continue;
      const value = values[field];
      if (value === undefined || value === null || typeof value === "object") continue;
      const col = toSnakeCase(field);
      if (!this.hasColumn(tableName, col)) continue;
      const bound = this.serializeValue(value) as SQLInputValue;
      const taken =
        selfId === undefined
          ? this.db.prepare(`SELECT 1 FROM ${quoteIdentifier(tableName)} WHERE ${quoteIdentifier(col)} = ? LIMIT 1`).get(bound)
          : this.db
              .prepare(`SELECT 1 FROM ${quoteIdentifier(tableName)} WHERE ${quoteIdentifier(col)} = ? AND ${quoteIdentifier(pkCol)} != ? LIMIT 1`)
              .get(bound, selfId);
      if (taken) throw new UniqueConstraintError(entityName, field);
    }
  }

  async create<T = Record<string, unknown>>(
    entityName: string,
    record: Record<string, unknown>,
    options?: { tenantId?: string; actor?: { id?: string } }
  ): Promise<T> {
    const pkCol = this.getPkColumn(entityName);
    const pkProp = this.kir?.entities[entityName]?.key ?? "id";

    const data: Record<string, unknown> = { ...record };
    if (!data[pkProp] && !data[pkCol] && !data.id) {
      data[pkProp] = randomUUID();
    }

    // A write made inside a tenant stays inside it, whatever the record says.
    if (options?.tenantId) {
      this.dropTenant(data);
      data[this.getTenantColumn()] = options.tenantId;
    }

    if (data.version === undefined) {
      data.version = 1;
    }

    if (options?.actor?.id) {
      data.createdBy = options.actor.id;
      data.updatedBy = options.actor.id;
    }

    this.ensureTable(entityName, data);

    const tableName = toSnakeCase(entityName);
    const cols: string[] = [];
    const placeholders: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const values: any[] = [];

    const taken = new Set<string>();
    for (const [k, v] of Object.entries(data)) {
      const colName = this.writeColumn(entityName, k);
      // A record read back holds one property under two names when a column was read untranslated.
      if (taken.has(colName)) continue;
      taken.add(colName);
      cols.push(quoteIdentifier(colName));
      placeholders.push("?");
      values.push(this.serializeField(entityName, k, v));
    }

    const sql = `INSERT INTO ${quoteIdentifier(tableName)} (${cols.join(", ")}) VALUES (${placeholders.join(", ")})`;
    const id = (data[pkProp] ?? data[pkCol] ?? data.id) as string | number;
    const stmt = this.db.prepare(sql);
    this.assertUnique(entityName, data);
    this.guardWrite("missing-target", entityName, id, () => stmt.run(...values));

    const created = await this.get<T>(entityName, id, {
      tenantId: options?.tenantId,
      includeSoftDeleted: true,
    });
    return created!;
  }

  async update<T = Record<string, unknown>>(
    entityName: string,
    id: string | number,
    patch: Record<string, unknown>,
    options?: { tenantId?: string; actor?: { id?: string }; expectedVersion?: number }
  ): Promise<T> {
    const tableName = toSnakeCase(entityName);
    const pkCol = this.getPkColumn(entityName);
    const tenantCol = this.getTenantColumn();

    const existing = await this.get<Record<string, unknown>>(entityName, id, {
      tenantId: options?.tenantId,
      includeSoftDeleted: true,
    });
    if (!existing) {
      throw new Error(`Record ${entityName} with id ${id} not found`);
    }

    if (options?.expectedVersion !== undefined) {
      const currentVersion = (existing.version as number | undefined) ?? 1;
      if (currentVersion !== options.expectedVersion) {
        throw new VersionConflictError(entityName, String(id), options.expectedVersion, currentVersion);
      }
    }

    const sets: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const values: any[] = [];

    const changes: Record<string, unknown> = { ...patch };
    // A write made inside a tenant stays inside it, whatever the patch says.
    if (options?.tenantId) this.dropTenant(changes);

    this.addMissingColumns(entityName, tableName, changes);

    for (const [k, v] of Object.entries(changes)) {
      const colName = this.writeColumn(entityName, k);
      if (colName === pkCol) continue;
      sets.push(`${quoteIdentifier(colName)} = ?`);
      values.push(this.serializeField(entityName, k, v));
    }

    if (this.hasColumn(tableName, "updated_at")) {
      sets.push(`"updated_at" = datetime('now')`);
    }
    if (options?.actor?.id && this.hasColumn(tableName, "updated_by")) {
      sets.push(`"updated_by" = ?`);
      values.push(options.actor.id);
    }

    if (this.hasColumn(tableName, "version")) {
      const nextVersion = ((existing.version as number | undefined) ?? 1) + 1;
      sets.push(`"version" = ?`);
      values.push(nextVersion);
    }

    let sql = `UPDATE ${quoteIdentifier(tableName)} SET ${sets.join(", ")} WHERE ${quoteIdentifier(pkCol)} = ?`;
    values.push(id);

    if (tenantCol && options?.tenantId && this.hasColumn(tableName, tenantCol)) {
      sql += ` AND ${quoteIdentifier(tenantCol)} = ?`;
      values.push(options.tenantId);
    }

    const stmt = this.db.prepare(sql);
    this.assertUnique(entityName, patch, id);
    this.guardWrite("missing-target", entityName, id, () => stmt.run(...values));

    const updated = await this.get<T>(entityName, id, {
      tenantId: options?.tenantId,
      includeSoftDeleted: true,
    });
    return updated!;
  }

  async delete(
    entityName: string,
    id: string | number,
    options?: { tenantId?: string; soft?: boolean; actor?: { id?: string } }
  ): Promise<boolean> {
    const tableName = toSnakeCase(entityName);
    if (!this.tableExists(tableName)) return false;

    const pkCol = this.getPkColumn(entityName);
    const tenantCol = this.getTenantColumn();

    if (options?.soft) {
      if (!this.hasColumn(tableName, "deleted")) {
        this.db.exec(`ALTER TABLE ${quoteIdentifier(tableName)} ADD COLUMN "deleted" INTEGER DEFAULT 0;`);
      }
      if (!this.hasColumn(tableName, "deleted_at")) {
        this.db.exec(`ALTER TABLE ${quoteIdentifier(tableName)} ADD COLUMN "deleted_at" TEXT;`);
      }

      const sets = [`"deleted" = 1`, `"deleted_at" = datetime('now')`];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const params: any[] = [];
      if (options.actor?.id && this.hasColumn(tableName, "updated_by")) {
        sets.push(`"updated_by" = ?`);
        params.push(options.actor.id);
      }
      params.push(id);

      let sql = `UPDATE ${quoteIdentifier(tableName)} SET ${sets.join(", ")} WHERE ${quoteIdentifier(pkCol)} = ?`;
      if (tenantCol && options.tenantId && this.hasColumn(tableName, tenantCol)) {
        sql += ` AND ${quoteIdentifier(tenantCol)} = ?`;
        params.push(options.tenantId);
      }

      return this.db.prepare(sql).run(...params).changes > 0;
    }

    let sql = `DELETE FROM ${quoteIdentifier(tableName)} WHERE ${quoteIdentifier(pkCol)} = ?`;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const params: any[] = [id];

    if (tenantCol && options?.tenantId && this.hasColumn(tableName, tenantCol)) {
      sql += ` AND ${quoteIdentifier(tenantCol)} = ?`;
      params.push(options.tenantId);
    }

    // Nothing removed is an answer of its own: no such record, or not this tenant's.
    const stmt = this.db.prepare(sql);
    let removed = 0;
    this.guardWrite("in-use", entityName, id, () => {
      removed = Number(stmt.run(...params).changes);
    });
    return removed > 0;
  }

  async transaction<R>(fn: (txStore: StorePort) => Promise<R>): Promise<R> {
    if (this.inTransaction) {
      return fn(this);
    }
    this.inTransaction = true;
    this.db.exec("BEGIN TRANSACTION;");
    try {
      const res = await fn(this);
      this.db.exec("COMMIT;");
      return res;
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    } finally {
      this.inTransaction = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Outbox Operations (ADR-0023 / PLAN.md §8.1)
  // ---------------------------------------------------------------------------

  async enqueueOutbox(message: OutboxMessage): Promise<void> {
    const stmt = this.db.prepare(
      `INSERT INTO _outbox (id, event_type, payload, aggregate_id, aggregate_type, tenant_id, created_at, dispatched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const createdAt = message.createdAt ?? new Date().toISOString();
    const payloadStr = typeof message.payload === "string" ? message.payload : JSON.stringify(message.payload);
    stmt.run(
      message.id,
      message.eventType,
      payloadStr,
      message.aggregateId ?? null,
      message.aggregateType ?? null,
      message.tenantId ?? null,
      createdAt,
      message.dispatchedAt ?? null
    );
  }

  async fetchPendingOutbox(limit = 100): Promise<OutboxMessage[]> {
    const stmt = this.db.prepare(
      `SELECT * FROM _outbox WHERE dispatched_at IS NULL ORDER BY created_at ASC LIMIT ?`
    );
    const rows = stmt.all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: r.id as string,
      eventType: r.event_type as string,
      payload: typeof r.payload === "string" ? JSON.parse(r.payload) : r.payload,
      aggregateId: (r.aggregate_id as string) ?? undefined,
      aggregateType: (r.aggregate_type as string) ?? undefined,
      tenantId: (r.tenant_id as string) ?? undefined,
      createdAt: r.created_at as string,
      dispatchedAt: (r.dispatched_at as string) ?? undefined,
    }));
  }

  async markOutboxDispatched(id: string): Promise<void> {
    const stmt = this.db.prepare(`UPDATE _outbox SET dispatched_at = datetime('now') WHERE id = ?`);
    stmt.run(id);
  }

  // ---------------------------------------------------------------------------
  // Timer Operations (ADR-0015 / PLAN.md §8.1)
  // ---------------------------------------------------------------------------

  async enqueueTimer(entry: TimerEntry): Promise<void> {
    const stmt = this.db.prepare(
      `INSERT INTO _timers (id, target, payload, trigger_at, dispatched_at)
       VALUES (?, ?, ?, ?, ?)`
    );
    const payloadStr = entry.payload
      ? typeof entry.payload === "string"
        ? entry.payload
        : JSON.stringify(entry.payload)
      : null;
    stmt.run(entry.id, entry.target, payloadStr, entry.triggerAt, entry.dispatchedAt ?? null);
  }

  async fetchDueTimers(now: string, limit = 100): Promise<TimerEntry[]> {
    const stmt = this.db.prepare(
      `SELECT * FROM _timers WHERE dispatched_at IS NULL AND trigger_at <= ? ORDER BY trigger_at ASC LIMIT ?`
    );
    const rows = stmt.all(now, limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: r.id as string,
      target: r.target as string,
      payload: r.payload ? (typeof r.payload === "string" ? JSON.parse(r.payload) : r.payload) : undefined,
      triggerAt: r.trigger_at as string,
      dispatchedAt: (r.dispatched_at as string) ?? undefined,
    }));
  }

  async markTimerDispatched(id: string): Promise<void> {
    const stmt = this.db.prepare(`UPDATE _timers SET dispatched_at = datetime('now') WHERE id = ?`);
    stmt.run(id);
  }

  // ---------------------------------------------------------------------------
  // Internal Helpers
  // ---------------------------------------------------------------------------

  private tableExists(tableName: string): boolean {
    const row = this.db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name = ?`)
      .get(tableName);
    return Boolean(row);
  }

  private hasColumn(tableName: string, colName: string): boolean {
    return this.columnNames(tableName).has(colName);
  }

  private columnNames(tableName: string): Set<string> {
    const rows = this.db.prepare(`PRAGMA table_info(${quoteIdentifier(tableName)})`).all() as { name: string }[];
    return new Set(rows.map((c) => c.name));
  }

  /**
   * The quoted column a filter or a sort reads. A name that is no column of the table is refused,
   * unless the model declares it: a table built from data has no column for a property no record
   * has had yet, which is undefined here and means no record has a value there.
   */
  private readColumn(entityName: string, property: string, columns: ReadonlySet<string>): string | undefined {
    const column = columnOf(this.kir, entityName, property);
    if (column !== undefined && columns.has(column)) return quoteIdentifier(column);
    if (column !== undefined && isDeclaredProperty(this.kir, entityName, property)) return undefined;
    throw new UnknownFieldError(entityName, property);
  }

  /** The column a write stores a property in. A name that cannot be a column is refused. */
  private writeColumn(entityName: string, property: string): string {
    const column = columnOf(this.kir, entityName, property);
    if (column === undefined) throw new UnknownFieldError(entityName, property);
    return column;
  }

  private dropTenant(values: Record<string, unknown>): void {
    const tenantCol = this.getTenantColumn();
    for (const key of Object.keys(values)) {
      if (key === "tenantId" || toSnakeCase(key) === tenantCol) delete values[key];
    }
  }

  /**
   * Gives a table the columns a write needs. For an entity of the model those are its own
   * properties and what the store keeps itself: a write naming any other is refused, since the
   * name came from outside and a column, once added, stays. A store without a model takes its
   * columns from the data, so there any ordinary name becomes one.
   */
  private addMissingColumns(entityName: string, tableName: string, values: Record<string, unknown>): void {
    const columns = this.columnNames(tableName);
    const missing: string[] = [];
    for (const [property, value] of Object.entries(values)) {
      const column = this.writeColumn(entityName, property);
      if (columns.has(column)) continue;
      if (this.kir?.entities[entityName] && !isDeclaredProperty(this.kir, entityName, property)) {
        throw new UnknownFieldError(entityName, property);
      }
      columns.add(column);
      missing.push(`${quoteIdentifier(column)} ${columnType(value)}`);
    }
    for (const definition of missing) {
      this.db.exec(`ALTER TABLE ${quoteIdentifier(tableName)} ADD COLUMN ${definition};`);
    }
  }

  private ensureTable(entityName: string, record: Record<string, unknown>): void {
    const tableName = toSnakeCase(entityName);

    if (!this.tableExists(tableName)) {
      const pkCol = this.getPkColumn(entityName);
      // Every name is checked before the table exists, so a refused record leaves nothing behind.
      const columns = new Map<string, string>([[pkCol, "TEXT PRIMARY KEY"]]);
      for (const [property, value] of Object.entries(record)) {
        const column = this.writeColumn(entityName, property);
        if (this.kir?.entities[entityName] && !isDeclaredProperty(this.kir, entityName, property)) {
          throw new UnknownFieldError(entityName, property);
        }
        if (!columns.has(column)) columns.set(column, columnType(value));
      }
      const runtimeColumns: Array<[string, string]> = [
        [this.getTenantColumn(), "TEXT"],
        ["deleted", "INTEGER DEFAULT 0"],
        ["deleted_at", "TEXT"],
        ["created_at", "TEXT DEFAULT (datetime('now'))"],
        ["updated_at", "TEXT DEFAULT (datetime('now'))"],
        ["version", "INTEGER DEFAULT 1"],
      ];
      for (const [column, definition] of runtimeColumns) {
        if (!columns.has(column)) columns.set(column, definition);
      }

      const definitions = [...columns].map(([column, definition]) => `${quoteIdentifier(column)} ${definition}`);
      this.db.exec(`CREATE TABLE IF NOT EXISTS ${quoteIdentifier(tableName)} (${definitions.join(", ")});`);
      return;
    }

    this.addMissingColumns(entityName, tableName, record);
    const columns = this.columnNames(tableName);
    for (const [column, definition] of [
      ["deleted", "INTEGER DEFAULT 0"],
      ["deleted_at", "TEXT"],
      ["version", "INTEGER DEFAULT 1"],
    ] as const) {
      if (!columns.has(column)) {
        this.db.exec(`ALTER TABLE ${quoteIdentifier(tableName)} ADD COLUMN ${quoteIdentifier(column)} ${definition};`);
      }
    }
  }

  private getPkColumn(entityName: string): string {
    const prop = this.kir?.entities[entityName]?.key ?? "id";
    return toSnakeCase(prop);
  }

  /** Kept for a model without multitenancy too: a caller may scope any store by tenant. */
  private getTenantColumn(): string {
    return tenantColumn(this.kir) ?? "tenant_id";
  }

  /** A field's value as it is bound, or a refusal when the column would round it. */
  private serializeField(entityName: string, property: string, value: unknown): unknown {
    if (typeof value === "string" && this.kir?.entities[entityName]?.fields[property]?.type === "decimal") {
      const [, whole = "", fraction = ""] = /^-?(\d+)(?:\.(\d+))?$/.exec(value.trim()) ?? [];
      const digits = `${whole}${fraction}`.replace(/^0+|0+$/g, "");
      if (digits.length > REAL_DIGITS) throw new DecimalPrecisionError(entityName, property, REAL_DIGITS);
    }
    return this.serializeValue(value);
  }

  private serializeValue(val: unknown): unknown {
    if (val === null || val === undefined) return null;
    if (typeof val === "object") return JSON.stringify(val);
    if (typeof val === "boolean") return val ? 1 : 0;
    return val;
  }

  private deserializeRow(entityName: string, row: Record<string, unknown>): Record<string, unknown> {
    const entity = this.kir?.entities[entityName];
    const tenantField = (tenantColumn(this.kir) ? this.kir?.multitenancy?.field : undefined) ?? "tenantId";
    const tenantCol = this.getTenantColumn();
    const result: Record<string, unknown> = {};

    for (const [colName, val] of Object.entries(row)) {
      // The tenant is read back under the name the engine's read filter looks for. Left as its
      // column, every record of a multitenant model was refused to the tenant that owns it.
      const fieldProp =
        Object.keys(entity?.fields ?? {}).find((p) => toSnakeCase(p) === colName) ??
        (colName === tenantCol ? tenantField : colName);

      const fieldDef = entity?.fields?.[fieldProp];

      if (val === null || val === undefined) {
        result[fieldProp] = null;
        continue;
      }

      if (fieldDef?.type === "list" || (typeof val === "string" && (val.startsWith("[") || val.startsWith("{")))) {
        try {
          result[fieldProp] = JSON.parse(val as string);
          continue;
        } catch {
          // not valid json, fall through
        }
      }

      if (fieldDef?.type === "boolean" || fieldDef?.type === "bool") {
        result[fieldProp] = Boolean(val);
        continue;
      }

      result[fieldProp] = val;
    }

    return result;
  }
}
