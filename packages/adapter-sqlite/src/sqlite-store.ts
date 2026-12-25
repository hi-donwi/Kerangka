/**
 * Kerangka SQLite Store Adapter
 * Specification Version: 0.2
 * Status: Draft
 * License: Apache-2.0
 */

import { randomUUID } from "node:crypto";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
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
  planPredicate,
  type PredicatePlan,
  predicateSql,
  CommitHooks,
  TransactionGate,
  type TransactionScope,
  UnknownFieldError,
  VersionConflictError,
  type WorkClaim,
  type WorkFailure,
} from "@kerangka/ports";

/** The field types whose values are numbers to SQLite. A table made before may hold them as text. */
const NUMBER_TYPES = new Set(["int", "integer", "float", "number", "double", "decimal", "bool", "boolean"]);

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

/** How many statements a store keeps prepared. A caller chooses filters and sorts, so there is no end to them. */
const MAX_STATEMENTS = 256;
/** How long a store waits for another process that is writing to the same file. */
const BUSY_TIMEOUT_MS = 5000;

interface TableColumn {
  readonly numeric: boolean;
  readonly notNull: boolean;
}

/** How a column is read back: the property it is, and what its text may stand for. */
interface ColumnReading {
  readonly property: string;
  readonly as: "json" | "boolean" | "text" | "float" | "int" | "undeclared";
}

/** What a store knows of its database, for as long as the database's schema stays the same. */
interface SchemaCache {
  readonly version: number;
  readonly tables: Map<string, ReadonlyMap<string, TableColumn>>;
  readonly readings: Map<string, Map<string, ColumnReading>>;
  readonly statements: Map<string, StatementSync>;
}

/** The types whose value is the text in the column. One that looks like JSON is still a text. */
const TEXT_TYPES = new Set(["string", "text", "email", "enum", "ref", "uuid", "date", "datetime", "instant", "time"]);

/** One gate for each database, because stores that share a connection share its transaction. */
const gates = new WeakMap<DatabaseSync, TransactionGate>();

function gateOf(db: DatabaseSync): TransactionGate {
  let gate = gates.get(db);
  if (!gate) gates.set(db, (gate = new TransactionGate()));
  return gate;
}

/** The type of a column built from a value rather than from the model. */
function columnType(value: unknown): string {
  if (typeof value === "number") return Number.isInteger(value) ? "INTEGER" : "REAL";
  return typeof value === "boolean" ? "INTEGER" : "TEXT";
}

/** What a table of shared work has to hold: who has a row, until when, and how often it failed (ADR-0059). */
const CLAIM_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["claimed_by", "TEXT"],
  ["claimed_until", "TEXT"],
  ["attempts", "INTEGER NOT NULL DEFAULT 0"],
  ["last_error", "TEXT"],
];

/** So many milliseconds from now, as text that sorts as the instant does. */
function after(milliseconds: number): string {
  return new Date(Date.now() + milliseconds).toISOString();
}

function outboxMessage(r: Record<string, unknown>): OutboxMessage {
  return {
    id: r.id as string,
    eventType: r.event_type as string,
    payload: documentIn(r.payload),
    aggregateId: (r.aggregate_id as string) ?? undefined,
    aggregateType: (r.aggregate_type as string) ?? undefined,
    tenantId: (r.tenant_id as string) ?? undefined,
    createdAt: r.created_at as string,
    dispatchedAt: (r.dispatched_at as string) ?? undefined,
    ...attemptsOf(r),
  };
}

function timerEntry(r: Record<string, unknown>): TimerEntry {
  return {
    id: r.id as string,
    target: r.target as string,
    payload: documentIn(r.payload) ?? undefined,
    triggerAt: r.trigger_at as string,
    dispatchedAt: (r.dispatched_at as string) ?? undefined,
    ...attemptsOf(r),
  };
}

function attemptsOf(r: Record<string, unknown>): { attempts?: number; lastError?: string } {
  return r.attempts ? { attempts: Number(r.attempts), lastError: (r.last_error as string) ?? undefined } : {};
}

/** The value a column of JSON holds. 0.2.0 stored a text without quotes, so one that is no JSON is the value itself. */
function documentIn(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export class SqliteStore implements StorePort {
  readonly db: DatabaseSync;
  readonly kir?: KIRDocument;
  private readonly gate: TransactionGate;
  private readonly commits: CommitHooks;
  /** Set on the store a transaction hands out. */
  private readonly scope?: TransactionScope;
  // Held in an object because the store a transaction hands out shares this one's fields.
  private readonly known: { schema?: SchemaCache } = {};
  private readonly schemaVersion: StatementSync;

  constructor(options: SqliteStoreOptions = {}) {
    this.kir = options.kir;
    this.db = options.database ?? new DatabaseSync(options.dbPath ?? ":memory:");
    this.gate = gateOf(this.db);
    this.commits = CommitHooks.of(this.db);
    this.db.exec("PRAGMA foreign_keys = ON;");
    if (!options.database) this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
    this.schemaVersion = this.db.prepare("PRAGMA schema_version");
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
    for (const table of ["_outbox", "_timers"]) {
      for (const [column, definition] of CLAIM_COLUMNS) this.addColumn(table, column, definition);
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS _outbox_pending ON _outbox (created_at) WHERE dispatched_at IS NULL;
      CREATE INDEX IF NOT EXISTS _timers_pending ON _timers (trigger_at) WHERE dispatched_at IS NULL;
    `);
  }

  /** Adds a column to a table that an earlier version made. Another process may be doing the same. */
  private addColumn(table: string, column: string, definition: string): void {
    if (this.hasColumn(table, column)) return;
    try {
      this.db.exec(`ALTER TABLE ${quoteIdentifier(table)} ADD COLUMN ${quoteIdentifier(column)} ${definition};`);
    } catch (err) {
      if (!this.hasColumn(table, column)) throw err;
    }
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
    return this.gate.enter(() => this.read<T>(entityName, id, options), this.scope);
  }

  private read<T>(
    entityName: string,
    id: string | number,
    options?: { tenantId?: string; includeSoftDeleted?: boolean }
  ): T | null {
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

    const row = this.statement(sql).get(...params) as Record<string, unknown> | undefined;

    if (!row) return null;
    return this.deserializeRow(entityName, row) as T;
  }

  async find<T = Record<string, unknown>>(
    entityName: string,
    filter?: QueryFilter,
    options?: QueryOptions
  ): Promise<QueryResult<T>> {
    return this.gate.enter(() => this.list<T>(entityName, filter, options), this.scope);
  }

  private list<T>(entityName: string, filter?: QueryFilter, options?: QueryOptions): QueryResult<T> {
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

    const { exact, clauses } = this.pushdown(entityName, options?.where, tableName, params);
    whereClauses.push(...clauses);
    const page = exact && options?.exactPage ? options.exactPage : options;

    const search = options?.search?.trim();
    if (search) {
      const entity = this.kir?.entities?.[entityName];
      const searchableFields = Object.entries(entity?.fields ?? {})
        .filter(([, field]) => ["string", "text", "enum", "ref"].includes(String((field as { type?: unknown }).type)))
        .map(([field]) => field)
        .filter((field) => !options?.unsearched?.includes(field));
      if (entity?.key && !searchableFields.includes(entity.key)) searchableFields.push(entity.key);
      if (searchableFields.length > 0) {
        // `LIKE` takes no notice of case by itself, for the letters `LOWER` knows.
        params.push(...searchableFields.map(() => `%${search}%`));
        whereClauses.push(`(${searchableFields.map((field) => `${quoteIdentifier(toSnakeCase(field))} LIKE ?`).join(" OR ")})`);
      }
    }

    const whereSql = whereClauses.length > 0 ? ` WHERE ${whereClauses.join(" AND ")}` : "";

    let querySql = `SELECT * FROM ${quoteIdentifier(tableName)}${whereSql}`;
    // Records that sort the same are in the order they were stored in, on every page.
    const orderClauses: string[] = [];

    if (options?.sort) {
      const columns = this.columnNames(tableName);
      for (const [k, dir] of Object.entries(options.sort)) {
        const direction = SORT_DIRECTIONS[String(dir).toLowerCase()];
        if (!direction) throw new RangeError("A sort direction must be asc or desc.");
        const column = this.readColumn(entityName, k, columns);
        if (column !== undefined) orderClauses.push(`${column} ${direction}`);
      }
    }
    querySql += ` ORDER BY ${[...orderClauses, "rowid"].join(", ")}`;

    const limit = page?.limit === undefined ? undefined : wholeNumber(page.limit, "limit");
    const offset = limit === undefined || page?.offset === undefined ? 0 : wholeNumber(page.offset, "offset");
    if (limit !== undefined) querySql += ` LIMIT ? OFFSET ?`;

    const rows = this.statement(querySql).all(...params, ...(limit === undefined ? [] : [limit, offset])) as Record<string, unknown>[];

    // A page that is not full is the last one, and says how many there are. Any other needs a count.
    let total = offset + rows.length;
    if (limit !== undefined && (rows.length >= limit || (rows.length === 0 && offset > 0))) {
      const counted = this.statement(`SELECT COUNT(*) as count FROM ${quoteIdentifier(tableName)}${whereSql}`).get(...params);
      total = (counted as { count: number } | undefined)?.count ?? 0;
    }

    const readings = this.readings(entityName);
    return {
      items: rows.map((row) => this.deserializeRow(entityName, row, readings) as T),
      total,
      limit: page?.limit,
      offset: page?.offset,
      ...(exact && options?.exactPage ? { exact } : {}),
    };
  }

  /**
   * The clauses for the part of a predicate SQLite answers as the engine does (ADR-0058), and
   * whether that is all of it. `like` and `between` are for callers of the store itself: the
   * engine has neither, so a predicate that holds one is never exact.
   */
  private pushdown(
    entityName: string,
    where: unknown,
    tableName: string,
    params: unknown[]
  ): { exact: boolean; clauses: string[] } {
    const columns = this.tableColumns(tableName);
    const fields = this.kir?.entities?.[entityName]?.fields ?? {};
    const columnOfField = (field: string) => quoteIdentifier(toSnakeCase(field));

    const clauses: string[] = [];
    const conjuncts = Array.isArray(where) && where[0] === "and" ? where.slice(1) : [where];
    for (const node of conjuncts) {
      if (!Array.isArray(node) || (node[0] !== "like" && node[0] !== "between")) continue;
      const [operator, left, value] = node as [string, unknown, unknown];
      const field = Array.isArray(left) && left[0] === "get" ? String(left[1]) : "";
      if (!Object.hasOwn(fields, field) || !columns?.has(toSnakeCase(field))) continue;
      if (operator === "like" && value !== null && value !== undefined && typeof value !== "object") {
        params.push(`%${String(value)}%`);
        clauses.push(`LOWER(CAST(${columnOfField(field)} AS TEXT)) LIKE LOWER(?)`);
      } else if (operator === "between" && Array.isArray(value) && value.length === 2) {
        params.push(...value.map((bound) => this.serializeValue(bound)));
        clauses.push(`${columnOfField(field)} BETWEEN ? AND ?`);
      }
    }

    // A table that was built from data can hold numbers in a text column, where they compare as text.
    const { predicate, exact }: PredicatePlan = planPredicate(this.kir?.entities?.[entityName], where, (field) => {
      const { type, target = "" } = fields[field]!;
      if (type === "ref" && this.kir?.entities[target]?.embedded) return false;
      return columns?.get(toSnakeCase(field))?.numeric === !TEXT_TYPES.has(type);
    });
    const sql = predicateSql(predicate, {
      column: columnOfField,
      parameter: (value) => {
        params.push(this.serializeValue(value));
        return "?";
      },
      neverNull: (field) => columns?.get(toSnakeCase(field))?.notNull ?? false,
    });
    if (sql !== undefined) clauses.push(sql);
    return { exact, clauses };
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
   * table.column`, with the tenant's column before it when values are unique within a tenant. When
   * that cannot be read the key is the best answer, since a second record with the same key is the
   * violation every table has.
   */
  private violatedProperty(entityName: string, err: unknown): string {
    const key = this.kir?.entities[entityName]?.key ?? "id";
    const named = /constraint failed: (.+)$/.exec(err instanceof Error ? err.message : "")?.[1]?.split(", ") ?? [];
    const column = named.at(-1)?.split(".").at(-1);
    if (!column || column === toSnakeCase(key)) return key;
    const fields = Object.keys(this.kir?.entities[entityName]?.fields ?? {});
    return fields.find((field) => toSnakeCase(field) === column) ?? column;
  }

  /**
   * Refuses a record that gives a field the model declares `unique` a value another record
   * of its tenant holds. A table that was built from data has no `UNIQUE` column to refuse it, so the store
   * asks; with nothing awaited between the question and the write, no other write in this
   * process can slip in. Missing and null values are absent; an empty string is a value. A soft deleted
   * record still counts, as its row does.
   */
  private assertUnique(
    entityName: string,
    values: Record<string, unknown>,
    record: { id?: string | number; tenant: unknown }
  ): void {
    const entity = this.kir?.entities[entityName];
    if (!entity) return;
    const tableName = toSnakeCase(entityName);
    const tenantCol = tenantColumn(this.kir);
    const others: Array<[string, SQLInputValue]> = [];
    if (record.id !== undefined) others.push([`${quoteIdentifier(this.getPkColumn(entityName))} != ?`, record.id]);
    if (tenantCol && this.hasColumn(tableName, tenantCol)) {
      others.push([`${quoteIdentifier(tenantCol)} IS ?`, this.serializeValue(record.tenant ?? null) as SQLInputValue]);
    }
    const among = others.map(([condition]) => ` AND ${condition}`).join("");
    for (const [field, def] of Object.entries(entity.fields ?? {})) {
      if (!def.unique || field === entity.key) continue;
      const value = values[field];
      if (value === undefined || value === null || typeof value === "object") continue;
      const col = toSnakeCase(field);
      if (!this.hasColumn(tableName, col)) continue;
      const bound = this.serializeValue(value) as SQLInputValue;
      const taken = this.statement(
        `SELECT 1 FROM ${quoteIdentifier(tableName)} WHERE ${quoteIdentifier(col)} = ?${among} LIMIT 1`
      ).get(bound, ...others.map(([, value]) => value));
      if (taken) throw new UniqueConstraintError(entityName, field);
    }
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
    const stmt = this.statement(sql);
    this.assertUnique(entityName, data, { tenant: this.tenantOf(data) });
    this.guardWrite("missing-target", entityName, id, () => stmt.run(...values));

    const created = this.read<T>(entityName, id, {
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
    return this.gate.enter(() => this.change<T>(entityName, id, patch, options), this.scope);
  }

  private change<T>(
    entityName: string,
    id: string | number,
    patch: Record<string, unknown>,
    options?: { tenantId?: string; actor?: { id?: string }; expectedVersion?: number }
  ): T {
    const tableName = toSnakeCase(entityName);
    const pkCol = this.getPkColumn(entityName);
    const tenantCol = this.getTenantColumn();

    const existing = this.read<Record<string, unknown>>(entityName, id, {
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

    // The store counts versions itself, unless the model has a `version` of another kind.
    const counted = this.tableColumns(tableName)?.get("version")?.numeric ?? false;
    // The columns this statement sets itself, whatever the caller sends for them.
    const assigned = new Set(counted ? ["version"] : []);
    if (this.hasColumn(tableName, "updated_at")) assigned.add("updated_at");
    if (options?.actor?.id && this.hasColumn(tableName, "updated_by")) assigned.add("updated_by");

    for (const [k, v] of Object.entries(changes)) {
      const colName = this.writeColumn(entityName, k);
      if (colName === pkCol || assigned.has(colName)) continue;
      sets.push(`${quoteIdentifier(colName)} = ?`);
      values.push(this.serializeField(entityName, k, v));
    }

    if (assigned.has("updated_at")) sets.push(`"updated_at" = datetime('now')`);
    if (options?.actor?.id && assigned.has("updated_by")) {
      sets.push(`"updated_by" = ?`);
      values.push(options.actor.id);
    }
    if (counted) sets.push(`"version" = COALESCE("version", 1) + 1`);

    let sql = `UPDATE ${quoteIdentifier(tableName)} SET ${sets.join(", ")} WHERE ${quoteIdentifier(pkCol)} = ?`;
    values.push(id);

    if (tenantCol && options?.tenantId && this.hasColumn(tableName, tenantCol)) {
      sql += ` AND ${quoteIdentifier(tenantCol)} = ?`;
      values.push(options.tenantId);
    }
    // Another process can write between the read above and this statement.
    if (counted && options?.expectedVersion !== undefined) {
      sql += ` AND COALESCE("version", 1) = ?`;
      values.push(options.expectedVersion);
    }

    const stmt = this.statement(sql);
    this.assertUnique(entityName, patch, { id, tenant: options?.tenantId ?? this.tenantOf({ ...existing, ...patch }) });
    const written = this.guardWrite("missing-target", entityName, id, () => stmt.run(...values));
    if (Number(written.changes) === 0 && options?.expectedVersion !== undefined) {
      throw new VersionConflictError(entityName, String(id), options.expectedVersion);
    }

    const updated = this.read<T>(entityName, id, {
      tenantId: options?.tenantId,
      includeSoftDeleted: true,
    });
    return updated!;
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
    const tableName = toSnakeCase(entityName);
    if (!this.tableExists(tableName)) return false;

    const pkCol = this.getPkColumn(entityName);
    const tenantCol = this.getTenantColumn();

    // Asked for in the statement itself, because another process can write before it.
    const counted = this.tableColumns(tableName)?.get("version")?.numeric ?? false;
    const expected = counted ? options?.expectedVersion : undefined;
    /** Whether a record was removed. One that is still there has another version than the caller decided on. */
    const outcome = (changes: number | bigint): boolean => {
      if (Number(changes) > 0) return true;
      if (expected === undefined) return false;
      const current = this.read<Record<string, unknown>>(entityName, id, { tenantId: options?.tenantId, includeSoftDeleted: true });
      if (!current) return false;
      throw new VersionConflictError(entityName, String(id), expected, (current.version as number | undefined) ?? 1);
    };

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
      if (expected !== undefined) {
        sql += ` AND COALESCE("version", 1) = ?`;
        params.push(expected);
      }

      return outcome(this.statement(sql).run(...params).changes);
    }

    let sql = `DELETE FROM ${quoteIdentifier(tableName)} WHERE ${quoteIdentifier(pkCol)} = ?`;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const params: any[] = [id];

    if (tenantCol && options?.tenantId && this.hasColumn(tableName, tenantCol)) {
      sql += ` AND ${quoteIdentifier(tenantCol)} = ?`;
      params.push(options.tenantId);
    }
    if (expected !== undefined) {
      sql += ` AND COALESCE("version", 1) = ?`;
      params.push(expected);
    }

    // Nothing removed is an answer of its own: no such record, or not this tenant's.
    const stmt = this.statement(sql);
    return outcome(this.guardWrite("in-use", entityName, id, () => stmt.run(...params)).changes);
  }

  async transaction<R>(fn: (txStore: StorePort) => Promise<R>): Promise<R> {
    return this.commits.transaction(() => this.gate.transaction(async (scope) => {
      const nested = scope.depth > 0;
      const savepoint = `nested_${scope.depth}`;
      // A transaction that reads before it writes would take the lock halfway, and SQLite does not let it
      // wait there: what it has read could change. It waits for the other writers here, before it reads.
      this.db.exec(nested ? `SAVEPOINT ${savepoint};` : "BEGIN IMMEDIATE;");
      try {
        const result = await fn(Object.create(this, { scope: { value: scope } }) as SqliteStore);
        this.db.exec(nested ? `RELEASE ${savepoint};` : "COMMIT;");
        return result;
      } catch (err) {
        // SQLite ends the transaction itself on some errors, such as a full disk.
        if (this.db.isTransaction) this.db.exec(nested ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint};` : "ROLLBACK;");
        // A schema that is rolled back gets its old version back, and the next change the same number.
        this.known.schema = undefined;
        throw err;
      }
    }, this.scope));
  }

  afterCommit(work: () => Promise<void>): Promise<void> {
    return this.commits.afterCommit(work);
  }

  // ---------------------------------------------------------------------------
  // Outbox Operations (ADR-0023 / PLAN.md §8.1)
  // ---------------------------------------------------------------------------

  async enqueueOutbox(message: OutboxMessage, claim?: WorkClaim): Promise<void> {
    await this.send(
      `INSERT INTO _outbox (id, event_type, payload, aggregate_id, aggregate_type, tenant_id, created_at, dispatched_at, claimed_by, claimed_until)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      message.id,
      message.eventType,
      JSON.stringify(message.payload ?? null),
      message.aggregateId ?? null,
      message.aggregateType ?? null,
      message.tenantId ?? null,
      message.createdAt ?? new Date().toISOString(),
      message.dispatchedAt ?? null,
      claim?.owner ?? null,
      claim ? after(claim.leaseMs) : null
    );
  }

  async fetchPendingOutbox(limit = 100): Promise<OutboxMessage[]> {
    const rows = await this.fetch(
      `SELECT * FROM _outbox WHERE dispatched_at IS NULL ORDER BY created_at ASC LIMIT ?`,
      limit
    );
    return rows.map(outboxMessage);
  }

  async claimOutbox(claim: WorkClaim, limit = 100): Promise<OutboxMessage[]> {
    return (await this.claim("_outbox", "created_at", claim, limit)).map(outboxMessage);
  }

  async releaseOutbox(id: string, owner: string, failure?: WorkFailure): Promise<void> {
    await this.release("_outbox", id, owner, failure);
  }

  async markOutboxDispatched(id: string): Promise<void> {
    await this.send(`UPDATE _outbox SET dispatched_at = datetime('now') WHERE id = ?`, id);
  }

  // ---------------------------------------------------------------------------
  // Timer Operations (ADR-0015 / PLAN.md §8.1)
  // ---------------------------------------------------------------------------

  async enqueueTimer(entry: TimerEntry): Promise<void> {
    const payload = entry.payload === undefined ? null : JSON.stringify(entry.payload);
    await this.send(
      `INSERT INTO _timers (id, target, payload, trigger_at, dispatched_at)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
      entry.id,
      entry.target,
      payload,
      entry.triggerAt,
      entry.dispatchedAt ?? null
    );
  }

  async fetchDueTimers(now?: string | Date, limit = 100): Promise<TimerEntry[]> {
    const rows = await this.fetch(
      `SELECT * FROM _timers WHERE dispatched_at IS NULL AND trigger_at <= ? ORDER BY trigger_at ASC LIMIT ?`,
      new Date(now ?? Date.now()).toISOString(),
      limit
    );
    return rows.map(timerEntry);
  }

  async claimDueTimers(claim: WorkClaim, now?: string | Date, limit = 100): Promise<TimerEntry[]> {
    const due = new Date(now ?? Date.now()).toISOString();
    return (await this.claim("_timers", "trigger_at", claim, limit, due)).map(timerEntry);
  }

  async releaseTimer(id: string, owner: string, failure?: WorkFailure): Promise<void> {
    await this.release("_timers", id, owner, failure);
  }

  async rescheduleTimer(id: string, triggerAt: string): Promise<void> {
    await this.send(
      `UPDATE _timers SET trigger_at = ?, claimed_by = NULL, claimed_until = NULL, attempts = 0, last_error = NULL
       WHERE id = ? AND dispatched_at IS NULL`,
      triggerAt,
      id
    );
  }

  async markTimerDispatched(id: string): Promise<void> {
    await this.send(`UPDATE _timers SET dispatched_at = datetime('now') WHERE id = ?`, id);
  }

  // ---------------------------------------------------------------------------
  // Internal Helpers
  // ---------------------------------------------------------------------------

  /**
   * Takes rows that nobody holds. SQLite runs one writing statement at a time, for all processes that
   * have the file open, so no two of them take the same row.
   */
  private async claim(
    table: "_outbox" | "_timers",
    order: "created_at" | "trigger_at",
    claim: WorkClaim,
    limit: number,
    due?: string
  ): Promise<Record<string, unknown>[]> {
    const rows = await this.fetch(
      `UPDATE ${table} SET claimed_by = ?, claimed_until = ? WHERE id IN (
         SELECT id FROM ${table}
         WHERE dispatched_at IS NULL AND (claimed_until IS NULL OR claimed_until <= ?)${due === undefined ? "" : ` AND ${order} <= ?`}
         ORDER BY ${order} ASC LIMIT ?
       ) RETURNING *`,
      claim.owner,
      after(claim.leaseMs),
      after(0),
      ...(due === undefined ? [] : [due]),
      limit
    );
    // `RETURNING` says nothing about an order.
    return rows.sort((a, b) => (String(a[order]) < String(b[order]) ? -1 : String(a[order]) > String(b[order]) ? 1 : 0));
  }

  /** Gives a row back to everyone, unless its lease ran out and another holds it by now. */
  private async release(table: "_outbox" | "_timers", id: string, owner: string, failure?: WorkFailure): Promise<void> {
    await this.send(
      `UPDATE ${table} SET claimed_by = NULL, claimed_until = ?, attempts = attempts + ?, last_error = COALESCE(?, last_error)
       WHERE id = ? AND claimed_by = ? AND dispatched_at IS NULL`,
      failure ? after(failure.retryInMs) : null,
      failure ? 1 : 0,
      failure?.error ?? null,
      id,
      owner
    );
  }

  private send(sql: string, ...params: SQLInputValue[]): Promise<unknown> {
    return this.gate.enter(() => this.statement(sql).run(...params), this.scope);
  }

  private fetch(sql: string, ...params: SQLInputValue[]): Promise<Record<string, unknown>[]> {
    return this.gate.enter(() => this.statement(sql).all(...params) as Record<string, unknown>[], this.scope);
  }

  /**
   * What is known of the schema, asked for again when the schema changed. SQLite counts the
   * changes, whoever makes them: this store, another one on the connection, or another process.
   */
  private schema(): SchemaCache {
    const { schema_version: version } = this.schemaVersion.get() as { schema_version: number };
    if (this.known.schema?.version !== version) {
      this.known.schema = { version, tables: new Map(), readings: new Map(), statements: new Map() };
    }
    return this.known.schema!;
  }

  /** A prepared statement, kept for the next call. The one that was not used for longest goes first. */
  private statement(sql: string): StatementSync {
    const { statements } = this.schema();
    const kept = statements.get(sql);
    if (kept) statements.delete(sql);
    else if (statements.size >= MAX_STATEMENTS) statements.delete(statements.keys().next().value!);
    const statement = kept ?? this.db.prepare(sql);
    statements.set(sql, statement);
    return statement;
  }

  /** The columns of a table, or undefined when there is no such table. */
  private tableColumns(tableName: string): ReadonlyMap<string, TableColumn> | undefined {
    const { tables } = this.schema();
    let columns = tables.get(tableName);
    if (!columns) {
      const rows = this.db.prepare(`PRAGMA table_info(${quoteIdentifier(tableName)})`).all() as {
        name: string;
        type: string;
        notnull: number;
      }[];
      columns = new Map(
        rows.map(({ name, type, notnull }) => [name, { numeric: /INT|REAL|FLOA|DOUB|NUMERIC/i.test(type), notNull: notnull === 1 }])
      );
      tables.set(tableName, columns);
    }
    return columns.size > 0 ? columns : undefined;
  }

  private tableExists(tableName: string): boolean {
    return this.tableColumns(tableName) !== undefined;
  }

  private hasColumn(tableName: string, colName: string): boolean {
    return this.tableColumns(tableName)?.has(colName) ?? false;
  }

  private columnNames(tableName: string): Set<string> {
    return new Set(this.tableColumns(tableName)?.keys());
  }

  /** How each column of an entity's table is read back, filled in as columns are met. */
  private readings(entityName: string): Map<string, ColumnReading> {
    const { readings } = this.schema();
    let known = readings.get(entityName);
    if (!known) {
      known = new Map();
      for (const [property, field] of Object.entries(this.kir?.entities[entityName]?.fields ?? {})) {
        const as = field.type === "list" ? "json"
          : field.type === "boolean" || field.type === "bool" ? "boolean"
          : TEXT_TYPES.has(field.type) ? "text"
          : field.type === "float" ? "float"
          : field.type === "int" || field.type === "integer" ? "int"
          : "undeclared";
        const column = toSnakeCase(property);
        if (!known.has(column)) known.set(column, { property, as });
      }
      // The tenant is read back under the name the engine's read filter looks for. Left as its
      // column, every record of a multitenant model was refused to the tenant that owns it.
      const tenantField = (tenantColumn(this.kir) ? this.kir?.multitenancy?.field : undefined) ?? "tenantId";
      const tenantCol = this.getTenantColumn();
      if (!known.has(tenantCol)) known.set(tenantCol, { property: tenantField, as: "undeclared" });
      readings.set(entityName, known);
    }
    return known;
  }

  /**
   * The quoted column a filter or a sort reads. A name that is no column of the table is refused,
   * unless the model declares it: a table built from data has no column for a property no record
   * has had yet, which is undefined here and means no record has a value there.
   */
  private readColumn(entityName: string, property: string, columns: ReadonlySet<string>): string | undefined {
    const column = columnOf(this.kir, entityName, property);
    if (column !== undefined && columns.has(column)) {
      // As text `10` is less than `9`, and `'7'` is not `7`.
      const type = this.kir?.entities[entityName]?.fields[property]?.type ?? "";
      const numberInText = NUMBER_TYPES.has(type) && this.tableColumns(toSnakeCase(entityName))?.get(column)?.numeric === false;
      return numberInText ? `CAST(NULLIF(${quoteIdentifier(column)}, '') AS REAL)` : quoteIdentifier(column);
    }
    if (column !== undefined && isDeclaredProperty(this.kir, entityName, property)) return undefined;
    throw new UnknownFieldError(entityName, property);
  }

  /** The column a write stores a property in. A name that cannot be a column is refused. */
  private writeColumn(entityName: string, property: string): string {
    const column = columnOf(this.kir, entityName, property);
    if (column === undefined) throw new UnknownFieldError(entityName, property);
    return column;
  }

  private tenantOf(values: Record<string, unknown>): unknown {
    const tenantCol = this.getTenantColumn();
    return Object.entries(values).find(([key]) => key === "tenantId" || toSnakeCase(key) === tenantCol)?.[1];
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

  private deserializeRow(
    entityName: string,
    row: Record<string, unknown>,
    readings = this.readings(entityName)
  ): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const [column, value] of Object.entries(row)) {
      const { property, as } = readings.get(column) ?? { property: column, as: "undeclared" };
      result[property] = readColumnValue(as, value);
    }
    return result;
  }
}

function readColumnValue(as: ColumnReading["as"], value: unknown): unknown {
  if (value === null || value === undefined) return null;
  // A column of a named scalar type was TEXT up to 0.8.1 (ADR-0066), and keeps numbers as text.
  if (as === "boolean") return typeof value === "string" && Number(value) === 0 ? false : Boolean(value);
  // The column of a `float` was TEXT until 0.2.0, and SQLite cannot change the type of a column.
  // A blank was kept there as it came.
  if ((as === "float" || as === "int") && typeof value === "string") {
    if (value.trim() === "") return null;
    return Number.isFinite(Number(value)) ? Number(value) : value;
  }
  // Nothing says what an undeclared column holds, so there the text itself has to.
  if (as === "json" || (as === "undeclared" && typeof value === "string" && /^[[{]/.test(value))) {
    try {
      return JSON.parse(value as string);
    } catch {
      return value;
    }
  }
  return value;
}
