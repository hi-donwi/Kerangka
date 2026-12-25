/**
 * Kerangka PostgreSQL Query Builder
 * Specification Version: 0.2
 * Status: Draft
 * License: Apache-2.0
 */

import { columnOf, holdsValue, KIRDocument, sqlColumnType, sqlIdentifier, tenantColumn, toSnakeCase } from "@kerangka/compiler";
import { calendarDate } from "./calendar-date.js";
import {
  OutboxMessage,
  planPredicate,
  predicateSql,
  QueryFilter,
  QueryOptions,
  TimerEntry,
  UnknownFieldError,
  type WorkClaim,
  type WorkFailure
} from "@kerangka/ports";

export interface ParameterizedQuery {
  sql: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  values: any[];
}

const SORT_DIRECTIONS: Readonly<Record<string, string>> = { asc: "ASC", desc: "DESC" };

const WHOLE_TYPES = new Set(["int", "integer"]);
const TEXT_TYPES = new Set(["string", "text", "email", "enum", "ref"]);

/** A page size or an offset. PostgreSQL would refuse anything else, with an error of its own. */
function wholeNumber(value: number, name: string): number {
  if (!Number.isSafeInteger(value)) throw new RangeError(`${name} must be a whole number.`);
  return value;
}

/** The largest number an `INTEGER` parameter holds. A larger one is refused, not compared. */
const MAX_INTEGER = 2147483647;

export class PostgresQueryBuilder {
  private readonly kir?: KIRDocument;

  constructor(kir?: KIRDocument) {
    this.kir = kir;
  }

  buildGet(
    entityName: string,
    id: string | number,
    options?: { tenantId?: string; includeSoftDeleted?: boolean }
  ): ParameterizedQuery {
    const tableName = sqlIdentifier(toSnakeCase(entityName));
    const pkCol = sqlIdentifier(this.getPkColumn(entityName));
    const tenantCol = this.getTenantColumn(entityName);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const values: any[] = [id];
    let paramIndex = 1;
    let sql = `SELECT * FROM ${tableName} WHERE ${pkCol} = $${paramIndex++}`;

    if (tenantCol && options?.tenantId) {
      values.push(options.tenantId);
      sql += ` AND ${tenantCol} = $${paramIndex++}`;
    }

    if (!options?.includeSoftDeleted) {
      sql += ` AND (deleted = FALSE OR deleted IS NULL)`;
    }

    return { sql, values };
  }

  buildFind(
    entityName: string,
    filter?: QueryFilter,
    options?: QueryOptions,
    /** The columns of a `float` that are still text, as 0.1.11 made them. */
    numbersInText: ReadonlySet<string> = new Set()
  ): { dataQuery: ParameterizedQuery; countQuery: ParameterizedQuery; exact: boolean } {
    const tableName = sqlIdentifier(toSnakeCase(entityName));
    const pkCol = sqlIdentifier(this.getPkColumn(entityName));
    const tenantCol = this.getTenantColumn(entityName);
    const entity = this.kir?.entities[entityName];
    // As text `10` is less than `9`. A blank was stored as it came, and is no number. The first cast
    // keeps the expression right for a column that has been changed since the store looked.
    const compared = (column: string) =>
      numbersInText.has(column) ? `NULLIF(${sqlIdentifier(column)}::text, '')::double precision` : sqlIdentifier(column);

    const whereClauses: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const values: any[] = [];
    let paramIndex = 1;

    if (tenantCol && options?.tenantId) {
      whereClauses.push(`${tenantCol} = $${paramIndex++}`);
      values.push(options.tenantId);
    }

    if (!options?.includeSoftDeleted) {
      whereClauses.push(`(deleted = FALSE OR deleted IS NULL)`);
    }

    if (filter) {
      for (const [k, v] of Object.entries(filter)) {
        whereClauses.push(`${compared(this.columnName(entityName, k))} = $${paramIndex++}`);
        values.push(v);
      }
    }

    // The part of `options.where` that PostgreSQL answers as the engine does. See ADR-0039 for
    // why nothing else may be asked for, and ADR-0058 for how that is decided.
    const { predicate, exact } = planPredicate(entity, options?.where, (field) => {
      const { type } = entity!.fields[field]!;
      return !TEXT_TYPES.has(type) || this.isText(entityName, field);
    });
    const pushed = predicateSql(predicate, {
      // Only equal bytes are equal in the "C" collation. A column can be given a looser one, which
      // could make `<>` drop a record the engine keeps. For the others it could only add one, and
      // naming a collation there would keep PostgreSQL from using the column's index.
      column: (field, operator) => {
        const strict = (operator === "<>" || operator === "not in") && TEXT_TYPES.has(entity!.fields[field]!.type);
        return `${compared(toSnakeCase(field))}${strict ? ' COLLATE "C"' : ""}`;
      },
      parameter: (value, field) => {
        values.push(value);
        const wide = WHOLE_TYPES.has(entity!.fields[field]!.type) && Math.abs(value as number) > MAX_INTEGER;
        return `$${paramIndex++}${wide ? "::numeric" : ""}`;
      },
      neverNull: (field) => entity?.fields[field]?.required === true,
    });
    if (pushed !== undefined) whereClauses.push(pushed);
    const page = exact && options?.exactPage ? options.exactPage : options;

    const search = options?.search?.trim();
    if (search) {
      const searchableFields = Object.entries(entity?.fields ?? {})
        .filter(([, field]) => ["string", "text", "enum", "ref"].includes(String((field as { type?: unknown }).type)))
        .map(([field]) => field)
        .filter((field) => !options?.unsearched?.includes(field));
      if (entity?.key && !searchableFields.includes(entity.key)) searchableFields.push(entity.key);
      if (searchableFields.length > 0) {
        whereClauses.push(`(${searchableFields.map((field) => `${sqlIdentifier(toSnakeCase(field))}${this.isText(entityName, field) ? "" : "::text"} ILIKE $${paramIndex}`).join(" OR ")})`);
        values.push(`%${search}%`);
        paramIndex += 1;
      }
    }

    const whereSql = whereClauses.length > 0 ? ` WHERE ${whereClauses.join(" AND ")}` : "";
    const countSql = `SELECT COUNT(*) as count FROM ${tableName}${whereSql}`;
    const countValues = [...values];

    let sql = `SELECT * FROM ${tableName}${whereSql}`;

    // Records that sort the same come in the order of their keys, on every page.
    const order = Object.entries(options?.sort ?? {}).map(([col, dir]) => {
      const direction = SORT_DIRECTIONS[String(dir).toLowerCase()];
      if (!direction) throw new RangeError("A sort direction must be asc or desc.");
      return { column: compared(this.columnName(entityName, col)), direction };
    });
    // The key is unique within a tenant, so a list of every tenant needs the tenant too.
    for (const column of tenantCol && !options?.tenantId ? [pkCol, tenantCol] : [pkCol]) {
      if (!order.some((by) => by.column === column)) order.push({ column, direction: "ASC" });
    }
    sql += ` ORDER BY ${order.map(({ column, direction }) => `${column} ${direction}`).join(", ")}`;

    if (page?.limit !== undefined) {
      sql += ` LIMIT $${paramIndex++}`;
      values.push(wholeNumber(page.limit, "limit"));
      if (page.offset !== undefined) {
        sql += ` OFFSET $${paramIndex++}`;
        values.push(wholeNumber(page.offset, "offset"));
      }
    }

    return {
      dataQuery: { sql, values },
      countQuery: { sql: countSql, values: countValues },
      exact: exact && options?.exactPage !== undefined,
    };
  }

  buildInsert(
    entityName: string,
    record: Record<string, unknown>,
    options?: { tenantId?: string; actor?: { id?: string } }
  ): ParameterizedQuery {
    const tableName = sqlIdentifier(toSnakeCase(entityName));
    const tenantCol = this.getTenantColumn(entityName);

    const data: Record<string, unknown> = { ...record };
    // A write made inside a tenant stays inside it, whatever the record says.
    if (tenantCol && options?.tenantId) {
      this.dropTenant(data);
      data.tenantId = options.tenantId;
    }

    if (options?.actor?.id) {
      data.createdBy = options.actor.id;
      data.updatedBy = options.actor.id;
    }

    const cols: string[] = [];
    const placeholders: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const values: any[] = [];
    let paramIndex = 1;

    for (const [k, v] of Object.entries(data)) {
      cols.push(this.column(entityName, k));
      placeholders.push(`$${paramIndex++}`);
      values.push(this.serializeValue(entityName, k, v));
    }

    const sql = `INSERT INTO ${tableName} (${cols.join(", ")}) VALUES (${placeholders.join(", ")}) RETURNING *`;
    return { sql, values };
  }

  buildUpdate(
    entityName: string,
    id: string | number,
    patch: Record<string, unknown>,
    options?: { tenantId?: string; actor?: { id?: string }; expectedVersion?: number }
  ): ParameterizedQuery {
    const tableName = sqlIdentifier(toSnakeCase(entityName));
    const pkCol = sqlIdentifier(this.getPkColumn(entityName));
    const tenantCol = this.getTenantColumn(entityName);

    const sets: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const values: any[] = [];
    let paramIndex = 1;

    // The columns this statement sets itself. A caller that sends a whole record back, as the
    // server does after merging a change into the stored one, holds them too, and PostgreSQL
    // refuses a statement that assigns one column twice.
    const assigned = new Set(["updated_at"]);
    if (options?.actor?.id) assigned.add("updated_by");
    const counted = this.countsVersions(entityName);
    if (counted) assigned.add("version");

    const changes: Record<string, unknown> = { ...patch };
    if (tenantCol && options?.tenantId) this.dropTenant(changes);

    for (const [k, v] of Object.entries(changes)) {
      const colName = this.column(entityName, k);
      if (colName === pkCol || assigned.has(colName)) continue;
      sets.push(`${colName} = $${paramIndex++}`);
      values.push(this.serializeValue(entityName, k, v));
    }

    sets.push(`updated_at = CURRENT_TIMESTAMP`);
    if (options?.actor?.id) {
      sets.push(`updated_by = $${paramIndex++}`);
      values.push(options.actor.id);
    }

    // Every change counts, whether or not this caller checks: the next one that does must see it.
    if (counted) sets.push(`version = version + 1`);

    const idParam = `$${paramIndex++}`;
    values.push(id);

    let sql = `UPDATE ${tableName} SET ${sets.join(", ")} WHERE ${pkCol} = ${idParam}`;

    if (tenantCol && options?.tenantId) {
      const tenantParam = `$${paramIndex++}`;
      values.push(options.tenantId);
      sql += ` AND ${tenantCol} = ${tenantParam}`;
    }

    if (counted && options?.expectedVersion !== undefined) {
      const versionParam = `$${paramIndex++}`;
      values.push(options.expectedVersion);
      sql += ` AND version = ${versionParam}`;
    }

    sql += ` RETURNING *`;
    return { sql, values };
  }

  buildDelete(
    entityName: string,
    id: string | number,
    options?: { tenantId?: string; soft?: boolean; actor?: { id?: string }; expectedVersion?: number }
  ): ParameterizedQuery {
    const tableName = sqlIdentifier(toSnakeCase(entityName));
    const pkCol = sqlIdentifier(this.getPkColumn(entityName));
    const tenantCol = this.getTenantColumn(entityName);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const values: any[] = [];
    let paramIndex = 1;
    const expected = this.countsVersions(entityName) ? options?.expectedVersion : undefined;

    if (options?.soft) {
      const sets = ["deleted = TRUE", "deleted_at = CURRENT_TIMESTAMP"];
      if (options.actor?.id) {
        sets.push(`updated_by = $${paramIndex++}`);
        values.push(options.actor.id);
      }
      const idParam = `$${paramIndex++}`;
      values.push(id);

      let sql = `UPDATE ${tableName} SET ${sets.join(", ")} WHERE ${pkCol} = ${idParam}`;
      if (tenantCol && options?.tenantId) {
        const tenantParam = `$${paramIndex++}`;
        values.push(options.tenantId);
        sql += ` AND ${tenantCol} = ${tenantParam}`;
      }
      if (expected !== undefined) sql += ` AND version = $${values.push(expected)}`;
      return { sql: `${sql} RETURNING ${pkCol}`, values };
    }

    values.push(id);
    let sql = `DELETE FROM ${tableName} WHERE ${pkCol} = $1`;

    if (tenantCol && options?.tenantId) {
      values.push(options.tenantId);
      sql += ` AND ${tenantCol} = $2`;
    }
    if (expected !== undefined) sql += ` AND version = $${values.push(expected)}`;

    return { sql: `${sql} RETURNING ${pkCol}`, values };
  }

  // ---------------------------------------------------------------------------
  // Outbox Queries (ADR-0023 / PLAN.md §8.1)
  // ---------------------------------------------------------------------------

  buildEnqueueOutbox(message: OutboxMessage, claim?: WorkClaim): ParameterizedQuery {
    const createdAt = message.createdAt ?? new Date().toISOString();
    const [columns, places] = claim ? [", claimed_by, claimed_until", `, $9, ${after("$10")}`] : ["", ""];
    return {
      sql: `INSERT INTO _outbox (id, event_type, payload, aggregate_id, aggregate_type, tenant_id, created_at, dispatched_at${columns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8${places})`,
      values: [
        message.id,
        message.eventType,
        JSON.stringify(message.payload ?? null),
        message.aggregateId ?? null,
        message.aggregateType ?? null,
        message.tenantId ?? null,
        createdAt,
        message.dispatchedAt ?? null,
        ...(claim ? [claim.owner, claim.leaseMs] : []),
      ],
    };
  }

  /**
   * Takes messages nobody holds. The row lock keeps two callers from the same row while the statement
   * runs, and `claimed_until` does after it. The database's clock decides, so the servers' need not agree.
   */
  buildClaimOutbox(claim: WorkClaim, limit = 100): ParameterizedQuery {
    return {
      sql: claimSql("_outbox", "created_at"),
      values: [claim.owner, claim.leaseMs, limit],
    };
  }

  buildReleaseOutbox(id: string, owner: string, failure?: WorkFailure): ParameterizedQuery {
    return releaseQuery("_outbox", id, owner, failure);
  }

  buildFetchPendingOutbox(limit = 100): ParameterizedQuery {
    return {
      sql: `SELECT * FROM _outbox WHERE dispatched_at IS NULL ORDER BY created_at ASC LIMIT $1`,
      values: [limit],
    };
  }

  buildMarkOutboxDispatched(id: string): ParameterizedQuery {
    return {
      sql: `UPDATE _outbox SET dispatched_at = CURRENT_TIMESTAMP WHERE id = $1`,
      values: [id],
    };
  }

  // ---------------------------------------------------------------------------
  // Timers Queries (ADR-0015 / PLAN.md §8.1)
  // ---------------------------------------------------------------------------

  buildEnqueueTimer(entry: TimerEntry): ParameterizedQuery {
    const payloadStr = entry.payload === undefined ? null : JSON.stringify(entry.payload);
    return {
      sql: `INSERT INTO _timers (id, target, payload, trigger_at, dispatched_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING`,
      values: [entry.id, entry.target, payloadStr, entry.triggerAt, entry.dispatchedAt ?? null],
    };
  }

  buildFetchDueTimers(now: string, limit = 100): ParameterizedQuery {
    return {
      sql: `SELECT * FROM _timers WHERE dispatched_at IS NULL AND trigger_at <= $1 ORDER BY trigger_at ASC LIMIT $2`,
      values: [now, limit],
    };
  }

  buildClaimDueTimers(claim: WorkClaim, now: string, limit = 100): ParameterizedQuery {
    return {
      sql: claimSql("_timers", "trigger_at", "AND trigger_at <= $4"),
      values: [claim.owner, claim.leaseMs, limit, now],
    };
  }

  buildReleaseTimer(id: string, owner: string, failure?: WorkFailure): ParameterizedQuery {
    return releaseQuery("_timers", id, owner, failure);
  }

  buildRescheduleTimer(id: string, triggerAt: string): ParameterizedQuery {
    return {
      sql: `UPDATE _timers SET trigger_at = $2, claimed_by = NULL, claimed_until = NULL, attempts = 0, last_error = NULL WHERE id = $1 AND dispatched_at IS NULL`,
      values: [id, triggerAt],
    };
  }

  buildMarkTimerDispatched(id: string): ParameterizedQuery {
    return {
      sql: `UPDATE _timers SET dispatched_at = CURRENT_TIMESTAMP WHERE id = $1`,
      values: [id],
    };
  }

  /** Whether a field is in a text column. A reference has the type of the key it holds; an embedded record is JSON. */
  private isText(entityName: string, field: string): boolean {
    const definition = this.kir?.entities[entityName]?.fields[field];
    if (!this.kir || !definition) return true;
    if (definition.type === "ref" && this.kir.entities[definition.target ?? ""]?.embedded) return false;
    if (holdsValue(this.kir, definition)) return false;
    return /^(TEXT|VARCHAR)/.test(sqlColumnType(this.kir, definition, "postgres"));
  }

  /** The store counts versions itself, unless the model has a `version` of another kind. */
  private countsVersions(entityName: string): boolean {
    const declared = this.kir?.entities[entityName]?.fields.version?.type;
    return declared === undefined || declared === "int" || declared === "integer";
  }

  private getPkColumn(entityName: string): string {
    const prop = this.kir?.entities[entityName]?.key ?? "id";
    return toSnakeCase(prop);
  }

  /**
   * The column that says whose record a row is. A model that declares no tenancy may still have a
   * field for it, and without a model the table has to: scoping by a column that is not there is an
   * error, and leaving the scope out would answer with every tenant's records.
   */
  private getTenantColumn(entityName: string): string | null {
    const declared = tenantColumn(this.kir);
    if (declared !== null) return sqlIdentifier(declared);
    const fields = this.kir?.entities[entityName]?.fields;
    return !this.kir || Object.keys(fields ?? {}).some((field) => toSnakeCase(field) === "tenant_id") ? "tenant_id" : null;
  }

  /**
   * The column a property is written as in a statement. A name that cannot be a column is refused
   * here; one that could be, and is not, is refused by the database (`42703`), which the store
   * reports the same way.
   */
  private column(entityName: string, property: string): string {
    return sqlIdentifier(this.columnName(entityName, property));
  }

  private columnName(entityName: string, property: string): string {
    const column = columnOf(this.kir, entityName, property);
    if (column === undefined) throw new UnknownFieldError(entityName, property);
    return column;
  }

  private dropTenant(values: Record<string, unknown>): void {
    const tenantCol = tenantColumn(this.kir) ?? "tenant_id";
    for (const key of Object.keys(values)) {
      if (key === "tenantId" || toSnakeCase(key) === tenantCol) delete values[key];
    }
  }

  private serializeValue(entityName: string, fieldProp: string, val: unknown): unknown {
    if (val === null || val === undefined) return null;
    const fieldDef = this.kir?.entities[entityName]?.fields[fieldProp];
    // A JSON document and a list go in as JSON text, a string included: a `jsonb` column
    // reads the text, so a bare `abc` would be refused.
    if (fieldDef?.type === "json" || fieldDef?.type === "list") return JSON.stringify(val);
    if (val instanceof Date) return fieldDef?.type === "date" ? calendarDate(val) : val.toISOString();
    if (typeof val === "object") return JSON.stringify(val);
    return val;
  }
}

/** So many milliseconds from now, by the clock of the database and not of the transaction. */
function after(milliseconds: string): string {
  return `clock_timestamp() + ${milliseconds}::double precision * INTERVAL '1 millisecond'`;
}

function claimSql(table: "_outbox" | "_timers", order: string, condition = ""): string {
  return `WITH free AS (
    SELECT id FROM ${table}
    WHERE dispatched_at IS NULL AND (claimed_until IS NULL OR claimed_until <= clock_timestamp()) ${condition}
    ORDER BY ${order} ASC LIMIT $3
    FOR UPDATE SKIP LOCKED
  )
  UPDATE ${table} SET claimed_by = $1, claimed_until = ${after("$2")}
  FROM free WHERE ${table}.id = free.id
  RETURNING ${table}.*`;
}

/** Gives work back to everyone, unless its lease ran out and another server holds it by now. */
function releaseQuery(table: "_outbox" | "_timers", id: string, owner: string, failure?: WorkFailure): ParameterizedQuery {
  const [sets, values] = failure
    ? [`claimed_until = ${after("$3")}, attempts = attempts + 1, last_error = $4`, [failure.retryInMs, failure.error]]
    : ["claimed_until = NULL", []];
  return {
    sql: `UPDATE ${table} SET claimed_by = NULL, ${sets} WHERE id = $1 AND claimed_by = $2 AND dispatched_at IS NULL`,
    values: [id, owner, ...values],
  };
}
