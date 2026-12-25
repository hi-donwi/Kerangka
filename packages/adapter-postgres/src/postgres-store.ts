/**
 * Kerangka PostgreSQL Store Adapter
 * Specification Version: 0.2
 * Status: Draft
 * License: Apache-2.0
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { generateDDL, KIRDocument, sqlColumnType, sqlIdentifier, tenantColumn, toSnakeCase } from "@kerangka/compiler";
import {
  CommitHooks,
  OutboxMessage,
  QueryFilter,
  QueryOptions,
  QueryResult,
  ReferenceConstraintError,
  type ReferenceConstraintKind,
  StorePort,
  TimerEntry,
  TransactionGate,
  type TransactionScope,
  UniqueConstraintError,
  UnknownFieldError,
  VersionConflictError,
  type WorkClaim,
  type WorkFailure,
} from "@kerangka/ports";
import { calendarDate } from "./calendar-date.js";
import { PostgresQueryBuilder } from "./query-builder.js";

/**
 * The answer to a statement. `pg` gives `fields`, which tell a `TEXT` column from a `JSONB` one, so an
 * executor of the caller's own should pass them on. Without them a `json` field in a `TEXT` column,
 * as 0.1.11 made it, is taken for a text.
 */
export interface PostgresResult<R = Record<string, unknown>> {
  rows: R[];
  fields?: ReadonlyArray<{ name: string; dataTypeID: number }>;
}

/**
 * What the store sends its statements through: a `pg` `Pool`, a `pg` `Client`, or an object of the
 * caller's own.
 *
 * A transaction needs one connection for all of its statements. The store takes one out of a `Pool`
 * by itself. An executor of the caller's own that has more than one connection behind it must offer
 * `transaction`; one that offers only `query` is taken to be a single connection.
 */
export interface PostgresExecutor {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  query<R = any>(sql: string, params?: any[]): Promise<PostgresResult<R>>;

  /**
   * Runs `fn` on one connection inside a transaction, committed when it resolves and rolled back
   * when it rejects.
   */
  transaction?<R>(fn: (tx: PostgresExecutor) => Promise<R>): Promise<R>;
}

/** The part of a `pg` `Pool` the store uses. A `Client` has a `connect` too, and nothing to count. */
interface PostgresPool extends PostgresExecutor {
  connect(): Promise<PostgresExecutor & { release(destroy?: boolean): void }>;
  readonly totalCount: number;
}

function isPool(executor: PostgresExecutor): executor is PostgresPool {
  const pool = executor as Partial<PostgresPool>;
  return typeof pool.connect === "function" && typeof pool.totalCount === "number";
}

/** One connection, and the gate that keeps its open transaction to itself. */
interface Connection {
  readonly executor: PostgresExecutor;
  readonly gate: TransactionGate;
  readonly scope?: TransactionScope;
}

/** An instant as the ports give it. The driver reads a timestamp as a `Date`. */
function instant(value: unknown): string | undefined {
  return value instanceof Date ? value.toISOString() : ((value ?? undefined) as string | undefined);
}

/** One gate for each connection, because stores that share a connection share its transaction. */
const gates = new WeakMap<PostgresExecutor, TransactionGate>();

function gateOf(executor: PostgresExecutor): TransactionGate {
  let gate = gates.get(executor);
  if (!gate) gates.set(executor, (gate = new TransactionGate()));
  return gate;
}

/** The SQLSTATE PostgreSQL reports for a foreign key violation (`foreign_key_violation`). */
const PG_FOREIGN_KEY_VIOLATION = "23503";
/** The SQLSTATE PostgreSQL reports for a primary key or `UNIQUE` violation (`unique_violation`). */
const PG_UNIQUE_VIOLATION = "23505";
/** The type `text` in `pg_type`. */
const PG_TEXT = 25;
/** The SQLSTATE PostgreSQL reports for a column the table does not have (`undefined_column`). */
const PG_UNDEFINED_COLUMN = "42703";
/** What PostgreSQL reports for a value the type of its column cannot hold: `abc` for a UUID or a number, 30 February. */
const PG_UNHOLDABLE = new Set(["22P02", "22003", "22007", "22008"]);

/** Servers that start together create the tables together, and PostgreSQL fails one of two that create the same one. */
const LOCK_TABLES = "SELECT pg_advisory_xact_lock(hashtext('kerangka tables'));";

/** What a table of shared work has to hold: who has a row, until when, and how often it failed (ADR-0059). */
const CLAIM_COLUMNS = [
  "claimed_by VARCHAR(255)",
  "claimed_until TIMESTAMPTZ",
  "attempts INTEGER NOT NULL DEFAULT 0",
  "last_error TEXT",
];

/** Finds the tables of shared work that have those columns. */
const CLAIM_TABLES = `SELECT attrelid FROM pg_attribute
  WHERE attrelid IN (to_regclass('_outbox'), to_regclass('_timers')) AND attname = 'claimed_until' AND NOT attisdropped`;

/** Whether a statement failed because it asked for a value no record can have. */
function asksForNothing(err: unknown): boolean {
  return PG_UNHOLDABLE.has((err as { code?: string } | null)?.code ?? "");
}

/** An `UnknownFieldError` for a statement that named a column the table does not have. */
function unknownField(entityName: string, err: unknown): UnknownFieldError | undefined {
  if ((err as { code?: string } | null)?.code !== PG_UNDEFINED_COLUMN) return undefined;
  const named = /^column "?([^"\s]+)"?/.exec(err instanceof Error ? err.message : "")?.[1];
  return new UnknownFieldError(entityName, named);
}

export interface PostgresStoreOptions {
  executor: PostgresExecutor;
  kir?: KIRDocument;
}

export class PostgresStore implements StorePort {
  readonly executor: PostgresExecutor;
  readonly kir?: KIRDocument;
  readonly builder: PostgresQueryBuilder;
  /** The connection of the transaction the caller is in, for a store that has more than one. */
  private readonly current = new AsyncLocalStorage<Connection>();
  private readonly commits: CommitHooks;
  /** Set on the store a transaction hands out. */
  private readonly pinned?: Connection;
  private readonly properties = new Map<string, Map<string, string>>();
  private readonly textNumbers = new Map<string, ReadonlySet<string>>();
  // Held in an object because the store a transaction hands out shares this one's fields.
  private readonly claims = { ready: false };

  constructor(options: PostgresStoreOptions) {
    this.executor = options.executor;
    const ownTransactions = isPool(options.executor) || options.executor.transaction !== undefined;
    this.commits = ownTransactions ? new CommitHooks() : CommitHooks.of(options.executor);
    this.kir = options.kir;
    this.builder = new PostgresQueryBuilder(options.kir);
  }

  /**
   * Creates the tables of the model, in a schema of their own when one is named.
   *
   * The statements of the store name no schema, so the connection has to look there. That is set here for
   * a single connection. The connections of a pool have to be opened with it, and it is refused when they
   * are not: the tables would be found by one connection, and by none of the others.
   */
  async initSchema(options?: { schema?: string }): Promise<void> {
    if (!this.kir) {
      throw new Error("Cannot initialize schema: No KIR document was provided to PostgresStore");
    }
    const { schema } = options ?? {};
    if (schema && isPool(this.executor)) {
      const { rows } = await this.executor.query<{ search_path?: string }>("SHOW search_path");
      const first = rows[0]?.search_path?.split(",")[0]?.trim().replace(/^"(.*)"$/, "$1").replace(/""/g, '"');
      if (first !== schema) {
        throw new Error(
          `The connections of this pool do not use the schema '${schema}'. Open them with it, as in new Pool({ options: "-c search_path=${schema}" }).`
        );
      }
    }
    const ddl = generateDDL(this.kir, { dialect: "postgres", schema });
    await this.send(`${LOCK_TABLES}\n${ddl}`);
    await this.initInternalTables();
  }

  /**
   * Creates the outbox and the timer table, and adds what a table made by an earlier version lacks.
   *
   * Tables that are up to date are not altered: even an `ALTER TABLE` that adds nothing waits for
   * every transaction on the table, and holds up all that come after it.
   */
  async initInternalTables(): Promise<void> {
    const claims = CLAIM_COLUMNS.map((column) => `ADD COLUMN IF NOT EXISTS ${column}`).join(", ");
    const sql = `
      ${LOCK_TABLES}
      CREATE TABLE IF NOT EXISTS _outbox (
        id VARCHAR(255) PRIMARY KEY,
        event_type VARCHAR(255) NOT NULL,
        payload JSONB NOT NULL,
        aggregate_id VARCHAR(255),
        aggregate_type VARCHAR(255),
        tenant_id VARCHAR(255),
        created_at TIMESTAMPTZ NOT NULL,
        dispatched_at TIMESTAMPTZ
      );
      CREATE TABLE IF NOT EXISTS _timers (
        id VARCHAR(255) PRIMARY KEY,
        target VARCHAR(255) NOT NULL,
        payload JSONB,
        trigger_at TIMESTAMPTZ NOT NULL,
        dispatched_at TIMESTAMPTZ
      );
      DO $$ BEGIN
        IF (SELECT count(*) FROM (${CLAIM_TABLES}) AS upgraded) < 2 THEN
          ALTER TABLE _outbox ${claims};
          ALTER TABLE _timers ${claims};
          CREATE INDEX IF NOT EXISTS _outbox_pending ON _outbox (created_at) WHERE dispatched_at IS NULL;
          CREATE INDEX IF NOT EXISTS _timers_pending ON _timers (trigger_at) WHERE dispatched_at IS NULL;
        END IF;
      END $$;
    `;
    await this.send(sql);
  }

  /**
   * Makes sure that the tables can hold a claim. A database of 0.2.0 has them without the columns, and
   * nothing says that `initInternalTables` runs again after an upgrade.
   */
  private async ensureClaims(): Promise<void> {
    if (this.claims.ready) return;
    const { rows } = await this.send(CLAIM_TABLES);
    if (rows.length < 2) await this.initInternalTables();
    // What a transaction added goes again if it is rolled back, so it is not remembered from there.
    if (!this.connection()) this.claims.ready = true;
  }

  async get<T = Record<string, unknown>>(
    entityName: string,
    id: string | number,
    options?: { tenantId?: string; includeSoftDeleted?: boolean }
  ): Promise<T | null> {
    const q = this.builder.buildGet(entityName, id, options);
    const res = await this.send<Record<string, unknown>>(q.sql, q.values).catch((err: unknown) => {
      if (asksForNothing(err)) return undefined;
      throw err;
    });
    const row = res?.rows[0];
    if (!row) return null;
    return this.deserializeRow(entityName, row, res.fields) as T;
  }

  async find<T = Record<string, unknown>>(
    entityName: string,
    filter?: QueryFilter,
    options?: QueryOptions
  ): Promise<QueryResult<T>> {
    const compares = filter !== undefined || options?.where !== undefined || options?.sort !== undefined;
    const numbersInText = compares ? await this.numbersInText(entityName) : undefined;
    const { dataQuery, countQuery, exact } = this.builder.buildFind(entityName, filter, options, numbersInText);
    const page = exact ? options?.exactPage : options;
    const { limit, offset } = page ?? {};

    // Without a limit the rows are all there is. With one, only the database knows the rest.
    const answer = await Promise.all([
      this.send<Record<string, unknown>>(dataQuery.sql, dataQuery.values),
      limit === undefined ? undefined : this.send<{ count: string | number }>(countQuery.sql, countQuery.values),
    ]).catch((err: unknown) => {
      if (filter && asksForNothing(err)) return undefined;
      throw unknownField(entityName, err) ?? err;
    });
    if (!answer) return { items: [], total: 0, limit, offset, ...(exact ? { exact } : {}) };
    const [dataRes, countRes] = answer;

    const properties = this.propertiesByColumn(entityName);
    return {
      items: dataRes.rows.map((row) => this.deserializeRow(entityName, row, dataRes.fields, properties) as T),
      total: countRes ? parseInt(String(countRes.rows[0]?.count ?? "0"), 10) : dataRes.rows.length,
      limit,
      offset,
      ...(exact ? { exact } : {}),
    };
  }

  /**
   * Runs a write, turning a foreign key violation into a `ReferenceConstraintError`. A violation
   * on an insert or an update is a reference to a record that is not there; one on a delete is a
   * record that is still referenced. Every other error goes through unchanged.
   */
  private async guardWrite<R>(
    kind: ReferenceConstraintKind,
    entityName: string,
    recordId: string | number | undefined,
    run: () => Promise<R>
  ): Promise<R> {
    try {
      return await run();
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code === PG_FOREIGN_KEY_VIOLATION) {
        throw new ReferenceConstraintError(kind, entityName, recordId === undefined ? undefined : String(recordId));
      }
      if (code === PG_UNIQUE_VIOLATION) {
        throw new UniqueConstraintError(entityName, this.violatedProperty(entityName, err));
      }
      if (asksForNothing(err) && this.isAboutReference(entityName, err)) {
        throw new ReferenceConstraintError("missing-target", entityName, recordId === undefined ? undefined : String(recordId));
      }
      throw unknownField(entityName, err) ?? err;
    }
  }

  /** Whether the value PostgreSQL refused can only be a reference: every other field of its type is checked before. */
  private isAboutReference(entityName: string, err: unknown): boolean {
    const type = /for type ([a-z]+)/.exec(err instanceof Error ? err.message : "")?.[1]?.toUpperCase();
    return Object.values(this.kir?.entities[entityName]?.fields ?? {}).some(
      (field) => field.type === "ref" && type !== undefined && sqlColumnType(this.kir!, field, "postgres") === type
    );
  }

  /**
   * The property a unique violation is about. PostgreSQL names the column in the error's detail,
   * `Key (email)=(a@b.c) already exists.`, with the tenant's column before it when values are unique
   * within a tenant. When that cannot be read the key is the best answer.
   */
  private violatedProperty(entityName: string, err: unknown): string {
    const key = this.kir?.entities[entityName]?.key ?? "id";
    const detail = (err as { detail?: unknown } | null)?.detail;
    const column = typeof detail === "string" ? /^Key \(([^)=]+?)\)=/.exec(detail)?.[1]?.split(", ").at(-1)?.replace(/"/g, "") : undefined;
    if (!column || column === toSnakeCase(key)) return key;
    const fields = Object.keys(this.kir?.entities[entityName]?.fields ?? {});
    return fields.find((field) => toSnakeCase(field) === column) ?? column;
  }

  async create<T = Record<string, unknown>>(
    entityName: string,
    record: Record<string, unknown>,
    options?: { tenantId?: string; actor?: { id?: string } }
  ): Promise<T> {
    const key = this.kir?.entities[entityName]?.key ?? "id";
    const absent = [key, toSnakeCase(key), "id"].every((name) => record[name] === undefined || record[name] === null);
    if (absent) record = { ...record, [key]: randomUUID() };
    const q = this.builder.buildInsert(entityName, record, options);
    const res = await this.guardWrite("missing-target", entityName, record.id as string | number | undefined, () =>
      this.send<Record<string, unknown>>(q.sql, q.values)
    );
    const row = res.rows[0];
    return this.deserializeRow(entityName, row!, res.fields) as T;
  }

  async update<T = Record<string, unknown>>(
    entityName: string,
    id: string | number,
    patch: Record<string, unknown>,
    options?: { tenantId?: string; actor?: { id?: string }; expectedVersion?: number }
  ): Promise<T> {
    const q = this.builder.buildUpdate(entityName, id, patch, options);
    const res = await this.guardWrite("missing-target", entityName, id, () =>
      this.send<Record<string, unknown>>(q.sql, q.values)
    );
    const row = res.rows[0];

    if (!row) {
      await this.assertNoConflict(entityName, id, options);
      throw new Error(`Record ${entityName} with id ${id} not found`);
    }

    return this.deserializeRow(entityName, row!, res.fields) as T;
  }

  async delete(
    entityName: string,
    id: string | number,
    options?: { tenantId?: string; soft?: boolean; actor?: { id?: string }; expectedVersion?: number }
  ): Promise<boolean> {
    const q = this.builder.buildDelete(entityName, id, options);
    // Nothing returned is an answer of its own: no such record, or not this tenant's.
    const removed = await this.guardWrite("in-use", entityName, id, () =>
      this.send(q.sql, q.values).catch((err: unknown) => {
        if (asksForNothing(err)) return undefined;
        throw err;
      })
    );
    if (removed !== undefined && removed.rows.length > 0) return true;
    if (removed !== undefined) await this.assertNoConflict(entityName, id, options);
    return false;
  }

  /** After a write that found no record: one that is there has another version than the caller read. */
  private async assertNoConflict(
    entityName: string,
    id: string | number,
    options?: { tenantId?: string; expectedVersion?: number }
  ): Promise<void> {
    if (options?.expectedVersion === undefined) return;
    const { tenantId, expectedVersion } = options;
    const current = await this.get<Record<string, unknown>>(entityName, id, { tenantId, includeSoftDeleted: true });
    if (!current) return;
    throw new VersionConflictError(entityName, String(id), expectedVersion, (current.version as number | undefined) ?? 1);
  }

  async transaction<R>(fn: (txStore: StorePort) => Promise<R>): Promise<R> {
    return this.commits.transaction(() => this.transact(fn));
  }

  afterCommit(work: () => Promise<void>): Promise<void> {
    return this.commits.afterCommit(work);
  }

  private async transact<R>(fn: (txStore: StorePort) => Promise<R>): Promise<R> {
    const open = this.connection();
    if (open) return this.within(open, fn);
    const { executor } = this;

    if (executor.transaction) {
      return executor.transaction((tx) => this.within({ executor: tx, gate: new TransactionGate() }, fn, true));
    }
    if (!isPool(executor)) return this.within({ executor, gate: gateOf(executor) }, fn);

    const client = await executor.connect();
    let broken = true;
    try {
      const result = await this.within({ executor: client, gate: new TransactionGate() }, fn, false, () => { broken = false; });
      broken = false;
      return result;
    } finally {
      // A connection whose rollback failed may still be in the transaction, so no one gets it next.
      client.release(broken);
    }
  }

  /**
   * Runs `fn` as a transaction on one connection, or as a savepoint when one is open there.
   *
   * @param begun The executor begins, commits and rolls back the transaction itself.
   * @param undone Called when a rollback went through.
   */
  private within<R>(
    { executor, gate, scope: outer }: Connection,
    fn: (txStore: StorePort) => Promise<R>,
    begun = false,
    undone: () => void = () => undefined
  ): Promise<R> {
    return gate.transaction(async (scope) => {
      const connection: Connection = { executor, gate, scope };
      const tx = Object.create(this, { pinned: { value: connection } }) as PostgresStore;
      const savepoint = scope.depth > 0 ? `nested_${scope.depth}` : undefined;
      const work = () => this.current.run(connection, () => fn(tx));
      if (begun && !savepoint) return work();

      await executor.query(savepoint ? `SAVEPOINT ${savepoint}` : "BEGIN");
      try {
        const result = await work();
        const ended = await executor.query(savepoint ? `RELEASE SAVEPOINT ${savepoint}` : "COMMIT");
        // A statement that failed ends a transaction for PostgreSQL even when `fn` caught the
        // error. It answers the COMMIT with a rollback, and without a word about it.
        if ((ended as { command?: string } | undefined)?.command === "ROLLBACK") {
          throw new Error("The transaction was rolled back: a statement in it had failed.");
        }
        return result;
      } catch (err) {
        try {
          await executor.query(savepoint ? `ROLLBACK TO SAVEPOINT ${savepoint}` : "ROLLBACK");
          undone();
        } catch {
          // The error that ended the transaction says more than the one from cleaning up after it.
        }
        throw err;
      }
    }, outer);
  }

  /** The connection of the open transaction the caller is in, if it is in one. */
  private connection(): Connection | undefined {
    if (this.pinned) return this.pinned;
    const current = this.current.getStore();
    return current?.scope?.over ? undefined : current;
  }

  /** Sends one statement, on the transaction's connection when the caller is in one. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private send<R = Record<string, unknown>>(sql: string, values?: any[]): Promise<PostgresResult<R>> {
    const { executor } = this;
    const at = this.connection();
    if (at) return at.gate.enter(() => at.executor.query<R>(sql, values), at.scope);
    // Statements outside a transaction wait for one only where they share its connection.
    return executor.transaction || isPool(executor)
      ? executor.query<R>(sql, values)
      : gateOf(executor).enter(() => executor.query<R>(sql, values));
  }

  // ---------------------------------------------------------------------------
  // Outbox Operations (ADR-0023 / PLAN.md §8.1)
  // ---------------------------------------------------------------------------

  async enqueueOutbox(message: OutboxMessage, claim?: WorkClaim): Promise<void> {
    if (claim) await this.ensureClaims();
    const q = this.builder.buildEnqueueOutbox(message, claim);
    await this.send(q.sql, q.values);
  }

  async fetchPendingOutbox(limit = 100): Promise<OutboxMessage[]> {
    const q = this.builder.buildFetchPendingOutbox(limit);
    const res = await this.send<Record<string, unknown>>(q.sql, q.values);
    return rowsOf(res).map(outboxMessage);
  }

  async claimOutbox(claim: WorkClaim, limit = 100): Promise<OutboxMessage[]> {
    await this.ensureClaims();
    const q = this.builder.buildClaimOutbox(claim, limit);
    const res = await this.send<Record<string, unknown>>(q.sql, q.values);
    return rowsOf(res).map(outboxMessage).sort((a, b) => order(a.createdAt, b.createdAt));
  }

  async releaseOutbox(id: string, owner: string, failure?: WorkFailure): Promise<void> {
    const q = this.builder.buildReleaseOutbox(id, owner, failure);
    await this.send(q.sql, q.values);
  }

  async markOutboxDispatched(id: string): Promise<void> {
    const q = this.builder.buildMarkOutboxDispatched(id);
    await this.send(q.sql, q.values);
  }

  // ---------------------------------------------------------------------------
  // Timer Operations (ADR-0015 / PLAN.md §8.1)
  // ---------------------------------------------------------------------------

  async enqueueTimer(entry: TimerEntry): Promise<void> {
    const q = this.builder.buildEnqueueTimer(entry);
    await this.send(q.sql, q.values);
  }

  async fetchDueTimers(now?: string | Date, limit = 100): Promise<TimerEntry[]> {
    const q = this.builder.buildFetchDueTimers(new Date(now ?? Date.now()).toISOString(), limit);
    const res = await this.send<Record<string, unknown>>(q.sql, q.values);
    return rowsOf(res).map(timerEntry);
  }

  async claimDueTimers(claim: WorkClaim, now?: string | Date, limit = 100): Promise<TimerEntry[]> {
    await this.ensureClaims();
    const q = this.builder.buildClaimDueTimers(claim, new Date(now ?? Date.now()).toISOString(), limit);
    const res = await this.send<Record<string, unknown>>(q.sql, q.values);
    return rowsOf(res).map(timerEntry).sort((a, b) => order(a.triggerAt, b.triggerAt));
  }

  async releaseTimer(id: string, owner: string, failure?: WorkFailure): Promise<void> {
    const q = this.builder.buildReleaseTimer(id, owner, failure);
    await this.send(q.sql, q.values);
  }

  async rescheduleTimer(id: string, triggerAt: string): Promise<void> {
    await this.ensureClaims();
    const q = this.builder.buildRescheduleTimer(id, triggerAt);
    await this.send(q.sql, q.values);
  }

  async markTimerDispatched(id: string): Promise<void> {
    const q = this.builder.buildMarkTimerDispatched(id);
    await this.send(q.sql, q.values);
  }

  /** Whether a field holds a record of its own, which its column keeps as JSON text. */
  private isEmbedded(field: { type: string; target?: string } | undefined): boolean {
    const type = field?.type === "ref" ? field.target : field?.type;
    if (type === undefined) return false;
    return this.kir?.entities[type]?.embedded === true || this.kir?.types?.[type] !== undefined;
  }

  /**
   * The columns of a `float` that are text, in a table that 0.1.11 made. Compared as text they gave
   * a range that left out records, so the store looks once before it compares one.
   */
  private async numbersInText(entityName: string): Promise<ReadonlySet<string>> {
    const known = this.textNumbers.get(entityName);
    if (known) return known;
    // So is one of a field that had a named scalar type up to 0.8.1 (ADR-0066).
    const floats = Object.entries(this.kir?.entities[entityName]?.fields ?? {})
      .filter(([, field]) => ["float", "int", "integer"].includes(field.type))
      .map(([property]) => toSnakeCase(property));
    // A table that cannot be looked at is left to the statement that follows, which says why.
    const looked = floats.length > 0
      ? await this.send(`SELECT * FROM ${sqlIdentifier(toSnakeCase(entityName))} LIMIT 0`).catch(() => undefined)
      : { fields: undefined };
    if (!looked) return new Set();
    const { fields } = looked;
    const found = new Set(floats.filter((column) => isTextColumn(fields, column)));
    this.textNumbers.set(entityName, found);
    return found;
  }

  /** The property each column is read back as. The tenant's is what the engine's read filter looks for. */
  private propertiesByColumn(entityName: string): ReadonlyMap<string, string> {
    let known = this.properties.get(entityName);
    if (!known) {
      known = new Map();
      for (const property of Object.keys(this.kir?.entities[entityName]?.fields ?? {})) {
        if (!known.has(toSnakeCase(property))) known.set(toSnakeCase(property), property);
      }
      const tenantField = (tenantColumn(this.kir) ? this.kir?.multitenancy?.field : undefined) ?? "tenantId";
      if (!known.has(toSnakeCase(tenantField))) known.set(toSnakeCase(tenantField), tenantField);
      this.properties.set(entityName, known);
    }
    return known;
  }

  private deserializeRow(
    entityName: string,
    row: Record<string, unknown>,
    columns: PostgresResult["fields"],
    properties = this.propertiesByColumn(entityName)
  ): Record<string, unknown> {
    const fields = this.kir?.entities[entityName]?.fields;
    const result: Record<string, unknown> = {};
    for (const [column, value] of Object.entries(row)) {
      const property = properties.get(column) ?? column;
      const field = fields?.[property];
      if (typeof value !== "string") result[property] = decodeColumn(field?.type, value);
      else if (this.isEmbedded(field)) result[property] = JSON.parse(value);
      else if (field?.type === "json" && isTextColumn(columns, column)) result[property] = documentIn(value);
      else result[property] = decodeColumn(field?.type, value);
    }
    return result;
  }
}

/**
 * The rows of a table of shared work, with the payload as the value it is. `pg` has read the JSON
 * already, and a text it gives is a text. Only an executor without `fields` may hand out the JSON itself.
 */
function rowsOf({ rows, fields }: PostgresResult<Record<string, unknown>>): Record<string, unknown>[] {
  if (fields) return rows;
  return rows.map((row) => (typeof row.payload === "string" ? { ...row, payload: documentIn(row.payload) } : row));
}

function outboxMessage(r: Record<string, unknown>): OutboxMessage {
  return {
    id: r.id as string,
    eventType: (r.event_type ?? r.eventType) as string,
    payload: r.payload,
    aggregateId: (r.aggregate_id ?? r.aggregateId ?? undefined) as string | undefined,
    aggregateType: (r.aggregate_type ?? r.aggregateType ?? undefined) as string | undefined,
    tenantId: (r.tenant_id ?? r.tenantId ?? undefined) as string | undefined,
    createdAt: instant(r.created_at ?? r.createdAt),
    dispatchedAt: instant(r.dispatched_at ?? r.dispatchedAt),
    ...attemptsOf(r),
  };
}

function timerEntry(r: Record<string, unknown>): TimerEntry {
  return {
    id: r.id as string,
    target: r.target as string,
    payload: r.payload ?? undefined,
    triggerAt: instant(r.trigger_at ?? r.triggerAt) as string,
    dispatchedAt: instant(r.dispatched_at ?? r.dispatchedAt),
    ...attemptsOf(r),
  };
}

function attemptsOf(r: Record<string, unknown>): { attempts?: number; lastError?: string } {
  return r.attempts ? { attempts: Number(r.attempts), lastError: (r.last_error ?? undefined) as string | undefined } : {};
}

/** `RETURNING` says nothing about an order. Two texts of an instant in UTC sort as the instants do. */
function order(a = "", b = ""): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isTextColumn(columns: PostgresResult["fields"], name: string): boolean {
  return columns?.some((column) => column.name === name && column.dataTypeID === PG_TEXT) === true;
}

/**
 * The document in a `TEXT` column, which is what a `json` field had until 0.2.0. Handed out as its
 * text, it would be written as a text, with one more layer of quotes at every save. A text was kept
 * without quotes then, so one that is no JSON is the value itself.
 */
function documentIn(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * A column value as the other stores hand it out. The `pg` driver turns a `date` into a `Date` at
 * local midnight, which reads as the day before once it is written as UTC, and every update that
 * sent the record back moved the field a day. Timestamps become the text they serialize to. A
 * `float` in a table made before the column was `double precision` comes back as text, where a blank
 * was kept as it came.
 */
function decodeColumn(type: string | undefined, value: unknown): unknown {
  if (value instanceof Date) return type === "date" ? calendarDate(value) : value.toISOString();
  // A column of a named scalar type was TEXT up to 0.8.1 (ADR-0066).
  if ((type === "float" || type === "int" || type === "integer") && typeof value === "string") {
    if (value.trim() === "") return null;
    if (Number.isFinite(Number(value))) return Number(value);
  }
  if (type === "boolean" && (value === "true" || value === "false")) return value === "true";
  return value;
}
