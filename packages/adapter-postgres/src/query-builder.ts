/**
 * Kerangka PostgreSQL Query Builder
 * Specification Version: 0.2
 * Status: Draft
 * License: Apache-2.0
 */

import { columnOf, KIRDocument, sqlIdentifier, tenantColumn, toSnakeCase } from "@kerangka/compiler";
import { calendarDate } from "./calendar-date.js";
import {
  OutboxMessage,
  QueryFilter,
  QueryOptions,
  QueryPredicate,
  TimerEntry,
  UnknownFieldError
} from "@kerangka/ports";

export interface ParameterizedQuery {
  sql: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  values: any[];
}

/**
 * Pushdown uses per-type and per-operator gates. The adapter must return a superset of the
 * engine's answer, so each emitted SQL comparison has to use the same value domain as the
 * evaluator. A decimal column is compared as the `numeric` it is, because the engine compares
 * decimals exactly (ADR-0057): the driver sends a number as the decimal it prints as. Text equality uses C collation so only exact strings compare equal.
 */
const MAX_EXPANDED_MEMBERS = 1000;

const COMPARISON_OPERATORS: Readonly<Record<string, string>> = {
  "<": "<",
  "<=": "<=",
  ">": ">",
  ">=": ">=",
  "==": "=",
  "!=": "<>",
  "<>": "<>"
};

const NUMERIC_TYPES = new Set(["int", "integer", "decimal", "float", "number", "double"]);
const BOOLEAN_TYPES = new Set(["bool", "boolean"]);
const EXACT_TEXT_TYPES = new Set(["string", "text"]);
const EQUALITY_OPERATORS = new Set(["!=", "<>", "in"]);
const EXPRESSION_TAGS = new Set(["get", "actor", "literal", "now", "and", "or", "not", "==", "!=", "<>", "<", "<=", ">", ">=", "in", "is_null"]);

function unwrappedLiteral(value: unknown): { literal: boolean; value: unknown } {
  if (Array.isArray(value)) {
    if (value.length === 2 && value[0] === "literal") return { literal: true, value: value[1] };
    return { literal: false, value: undefined };
  }
  return { literal: true, value };
}

function literalList(value: unknown): unknown[] | undefined {
  if (!Array.isArray(value)) return undefined;
  if (value.length === 2 && value[0] === "literal" && Array.isArray(value[1])) return value[1] as unknown[];
  if (value.length > 0 && typeof value[0] === "string" && EXPRESSION_TAGS.has(value[0])) return undefined;
  return value;
}

function comparableValueMatches(type: string, operator: string, value: unknown): boolean {
  if (NUMERIC_TYPES.has(type)) {
    if (typeof value !== "number" || !Number.isFinite(value)) return false;
    return (type !== "int" && type !== "integer") || Number.isSafeInteger(value);
  }
  if (BOOLEAN_TYPES.has(type)) return typeof value === "boolean";
  return (EQUALITY_OPERATORS.has(operator) || operator === "==")
    && EXACT_TEXT_TYPES.has(type)
    && typeof value === "string";
}

const SORT_DIRECTIONS: Readonly<Record<string, string>> = { asc: "ASC", desc: "DESC" };

/** A page size or an offset. PostgreSQL would refuse anything else, with an error of its own. */
function wholeNumber(value: number, name: string): number {
  if (!Number.isSafeInteger(value)) throw new RangeError(`${name} must be a whole number.`);
  return value;
}

function sqlColumn(field: string, type: string, operator: string): string {
  const column = sqlIdentifier(toSnakeCase(field));
  if (EXACT_TEXT_TYPES.has(type) && (EQUALITY_OPERATORS.has(operator) || operator === "==")) {
    return `${column} COLLATE "C"`;
  }
  return column;
}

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
    const tenantCol = this.getTenantColumn();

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
    options?: QueryOptions
  ): { dataQuery: ParameterizedQuery; countQuery: ParameterizedQuery } {
    const tableName = sqlIdentifier(toSnakeCase(entityName));
    const pkCol = sqlIdentifier(this.getPkColumn(entityName));
    const tenantCol = this.getTenantColumn();
    const entity = this.kir?.entities[entityName];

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
        whereClauses.push(`${this.column(entityName, k)} = $${paramIndex++}`);
        values.push(v);
      }
    }

    // The comparisons from `options.where`, which `filter` cannot carry. See ADR-0039 and
    // ADR-0041 for what may push, and why everything else must not.
    for (const clause of this.pushableComparisons(entityName, options?.where, () => `$${paramIndex++}`)) {
      whereClauses.push(clause.text);
      values.push(...clause.values);
    }

    const search = options?.search?.trim();
    if (search) {
      const searchableFields = Object.entries(entity?.fields ?? {})
        .filter(([, field]) => ["string", "text", "enum", "ref"].includes(String((field as { type?: unknown }).type)))
        .map(([field]) => sqlIdentifier(toSnakeCase(field)));
      if (entity?.key && !searchableFields.includes(pkCol)) searchableFields.push(pkCol);
      if (searchableFields.length > 0) {
        whereClauses.push(`(${searchableFields.map((field) => `${field} ILIKE $${paramIndex}`).join(" OR ")})`);
        values.push(`%${search}%`);
        paramIndex += 1;
      }
    }

    const whereSql = whereClauses.length > 0 ? ` WHERE ${whereClauses.join(" AND ")}` : "";
    const countSql = `SELECT COUNT(*) as count FROM ${tableName}${whereSql}`;
    const countValues = [...values];

    let sql = `SELECT * FROM ${tableName}${whereSql}`;

    if (options?.sort) {
      const orderClauses = Object.entries(options.sort).map(([col, dir]) => {
        const direction = SORT_DIRECTIONS[String(dir).toLowerCase()];
        if (!direction) throw new RangeError("A sort direction must be asc or desc.");
        return `${this.column(entityName, col)} ${direction}`;
      });
      if (orderClauses.length > 0) sql += ` ORDER BY ${orderClauses.join(", ")}`;
    }

    if (options?.limit !== undefined) {
      sql += ` LIMIT $${paramIndex++}`;
      values.push(wholeNumber(options.limit, "limit"));
      if (options.offset !== undefined) {
        sql += ` OFFSET $${paramIndex++}`;
        values.push(wholeNumber(options.offset, "offset"));
      }
    }

    return {
      dataQuery: { sql, values },
      countQuery: { sql: countSql, values: countValues },
    };
  }

  buildInsert(
    entityName: string,
    record: Record<string, unknown>,
    options?: { tenantId?: string; actor?: { id?: string } }
  ): ParameterizedQuery {
    const tableName = sqlIdentifier(toSnakeCase(entityName));
    const tenantCol = this.getTenantColumn();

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
    const tenantCol = this.getTenantColumn();

    const sets: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const values: any[] = [];
    let paramIndex = 1;

    // The columns this statement sets itself. A caller that sends a whole record back, as the
    // server does after merging a change into the stored one, holds them too, and PostgreSQL
    // refuses a statement that assigns one column twice.
    const assigned = new Set(["updated_at"]);
    if (options?.actor?.id) assigned.add("updated_by");
    if (options?.expectedVersion !== undefined) assigned.add("version");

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

    if (options?.expectedVersion !== undefined) {
      sets.push(`version = version + 1`);
    }

    const idParam = `$${paramIndex++}`;
    values.push(id);

    let sql = `UPDATE ${tableName} SET ${sets.join(", ")} WHERE ${pkCol} = ${idParam}`;

    if (tenantCol && options?.tenantId) {
      const tenantParam = `$${paramIndex++}`;
      values.push(options.tenantId);
      sql += ` AND ${tenantCol} = ${tenantParam}`;
    }

    if (options?.expectedVersion !== undefined) {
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
    options?: { tenantId?: string; soft?: boolean; actor?: { id?: string } }
  ): ParameterizedQuery {
    const tableName = sqlIdentifier(toSnakeCase(entityName));
    const pkCol = sqlIdentifier(this.getPkColumn(entityName));
    const tenantCol = this.getTenantColumn();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const values: any[] = [];
    let paramIndex = 1;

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
      return { sql: `${sql} RETURNING ${pkCol}`, values };
    }

    values.push(id);
    let sql = `DELETE FROM ${tableName} WHERE ${pkCol} = $1`;

    if (tenantCol && options?.tenantId) {
      values.push(options.tenantId);
      sql += ` AND ${tenantCol} = $2`;
    }

    return { sql: `${sql} RETURNING ${pkCol}`, values };
  }

  // ---------------------------------------------------------------------------
  // Outbox Queries (ADR-0023 / PLAN.md §8.1)
  // ---------------------------------------------------------------------------

  buildEnqueueOutbox(message: OutboxMessage): ParameterizedQuery {
    const createdAt = message.createdAt ?? new Date().toISOString();
    const payloadStr = typeof message.payload === "string" ? message.payload : JSON.stringify(message.payload);
    return {
      sql: `INSERT INTO _outbox (id, event_type, payload, aggregate_id, aggregate_type, tenant_id, created_at, dispatched_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      values: [
        message.id,
        message.eventType,
        payloadStr,
        message.aggregateId ?? null,
        message.aggregateType ?? null,
        message.tenantId ?? null,
        createdAt,
        message.dispatchedAt ?? null,
      ],
    };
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
    const payloadStr = entry.payload
      ? typeof entry.payload === "string"
        ? entry.payload
        : JSON.stringify(entry.payload)
      : null;
    return {
      sql: `INSERT INTO _timers (id, target, payload, trigger_at, dispatched_at) VALUES ($1, $2, $3, $4, $5)`,
      values: [entry.id, entry.target, payloadStr, entry.triggerAt, entry.dispatchedAt ?? null],
    };
  }

  buildFetchDueTimers(now: string, limit = 100): ParameterizedQuery {
    return {
      sql: `SELECT * FROM _timers WHERE dispatched_at IS NULL AND trigger_at <= $1 ORDER BY trigger_at ASC LIMIT $2`,
      values: [now, limit],
    };
  }

  buildMarkTimerDispatched(id: string): ParameterizedQuery {
    return {
      sql: `UPDATE _timers SET dispatched_at = CURRENT_TIMESTAMP WHERE id = $1`,
      values: [id],
    };
  }

  // ---------------------------------------------------------------------------
  // Internal Helpers
  // ---------------------------------------------------------------------------

  /**
   * The conjuncts of `where` that may become SQL comparisons, and nothing else.
   *
   * `or` is a disjunction, so neither of its operands is a necessary condition and neither may
   * be pushed. A supported equality stays in the AST until this typed gate checks the KIR field
   * and its literal; it is never lifted into an untyped QueryFilter. Anything whose right side
   * is itself an expression is skipped, because the value is not known here — and so is a NULL
   * or missing right side, which can differ from SQL's three-valued logic (ADR-0041).
   *
   * Returns a superset-only contribution by construction: a conjunct is either provably implied
   * by the predicate or it is not emitted at all. `nextParam` allocates `$n` placeholders so
   * numbering stays in order alongside ordinary QueryFilter constraints.
   */
  private pushableComparisons(
    entityName: string,
    where: QueryPredicate,
    nextParam: () => string
  ): Array<{ text: string; values: unknown[] }> {
    const clauses: Array<{ text: string; values: unknown[] }> = [];
    if (!Array.isArray(where)) return clauses;

    const [op, left, right] = where as [string, ...unknown[]];
    if (op === "and") {
      for (const branch of where.slice(1)) {
        clauses.push(...this.pushableComparisons(entityName, branch, nextParam));
      }
      return clauses;
    }

    const operator = COMPARISON_OPERATORS[op];
    if (operator) {
      if (!Array.isArray(left) || left[0] !== "get" || typeof left[1] !== "string" || left.length !== 2) return clauses;
      const literal = unwrappedLiteral(right);
      if (!literal.literal || literal.value === null || literal.value === undefined) return clauses;

      const field = left[1];
      const definition = this.kir?.entities[entityName]?.fields?.[field];
      if (!definition?.required || !comparableValueMatches(definition.type, op, literal.value)) return clauses;

      clauses.push({
        text: `${sqlColumn(field, definition.type, op)} ${operator} ${nextParam()}`,
        values: [literal.value]
      });
      return clauses;
    }

    if (op === "in") clauses.push(...this.pushableMembership(entityName, left, right, nextParam));
    return clauses;
  }

  /** Push a literal membership list only when the database and typed evaluator agree per value. */
  private pushableMembership(
    entityName: string,
    left: unknown,
    right: unknown,
    nextParam: () => string
  ): Array<{ text: string; values: unknown[] }> {
    const clauses: Array<{ text: string; values: unknown[] }> = [];
    if (!Array.isArray(left) || left[0] !== "get" || typeof left[1] !== "string" || left.length !== 2) return clauses;
    const values = literalList(right);
    if (!values || values.length > MAX_EXPANDED_MEMBERS) return clauses;

    const field = left[1];
    const definition = this.kir?.entities[entityName]?.fields?.[field];
    if (!definition?.required) return clauses;
    if (values.length === 0) {
      clauses.push({ text: "FALSE", values: [] });
      return clauses;
    }
    if (!values.every((value) => comparableValueMatches(definition.type, "in", value))) return clauses;

    const placeholders = values.map(() => nextParam()).join(", ");
    clauses.push({ text: `${sqlColumn(field, definition.type, "in")} IN (${placeholders})`, values: [...values] });
    return clauses;
  }

  private getPkColumn(entityName: string): string {
    const prop = this.kir?.entities[entityName]?.key ?? "id";
    return toSnakeCase(prop);
  }

  private getTenantColumn(): string | null {
    const column = tenantColumn(this.kir);
    return column === null ? null : sqlIdentifier(column);
  }

  /**
   * The column a property is written as in a statement. A name that cannot be a column is refused
   * here; one that could be, and is not, is refused by the database (`42703`), which the store
   * reports the same way.
   */
  private column(entityName: string, property: string): string {
    const column = columnOf(this.kir, entityName, property);
    if (column === undefined) throw new UnknownFieldError(entityName, property);
    return sqlIdentifier(column);
  }

  private dropTenant(values: Record<string, unknown>): void {
    const tenantCol = tenantColumn(this.kir);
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
