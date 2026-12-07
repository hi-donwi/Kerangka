/**
 * Kerangka PostgreSQL Query Builder
 * Specification Version: 0.2
 * Status: Draft
 * License: Apache-2.0
 */

import { KIRDocument, toSnakeCase } from "@kerangka/compiler";
import { calendarDate } from "./calendar-date.js";
import {
  OutboxMessage,
  QueryFilter,
  QueryOptions,
  QueryPredicate,
  TimerEntry
} from "@kerangka/ports";

export interface ParameterizedQuery {
  sql: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  values: any[];
}

/**
 * The comparisons that may be pushed into SQL, and the field types they are safe on.
 *
 * An allowlist, and a short one on purpose. The rule from ADR-0039 is that a pushed predicate
 * must be *implied by* the engine's evaluation of it, because a store that is stricter than the
 * engine returns fewer rows than the model promises and nothing reports the difference. Every
 * type here was checked against what each side actually hands the comparison:
 *
 * - `int`/`integer` -> `INTEGER`. `pg` returns `int4` as a JS number, and the engine's `compare`
 *   takes its `typeof a === "number"` branch, so both sides subtract. The two agree.
 *
 * Everything else is excluded, each for its own reason, and each of them would fail the rule:
 *
 * - `decimal` -> `NUMERIC`, which `pg` returns as a **string**. `compare` then falls through to
 *   `String(a) < String(b)`, so `"100.00" < "20.00"` is true as strings and false as decimals.
 * - `float` is the same class of hazard as `decimal` in general, and is excluded with it rather
 *   than argued about: the coercion depends on the driver's type parser, not on the model.
 * - `string`/`text`/`enum`/`ref` -> `VARCHAR`. The engine compares lexicographically by code unit;
 *   PostgreSQL compares by the column collation, which is not required to agree.
 * - `date`/`datetime` -> `DATE`/`TIMESTAMPTZ`. `pg` returns a JS `Date`, and `compare` stringifies
 *   it, so the engine would compare `"Thu Jan 01 2026 ..."` against a stored ISO string.
 * - `bool`/`boolean` -> `BOOLEAN`. PostgreSQL orders `false < true`; the engine happens to agree
 *   via `"false" < "true"`, which is a coincidence of spelling and not a reason to rely on it.
 *
 * A type that is neither listed nor excluded defaults to not-pushed, which is the safe direction.
 *
 * ADR-0041 admits two more operators onto this allowlist, each under its own gate implemented in
 * `pushableComparisons`: `!=`/`<>`, whose NULL disagreement disappears on a NOT NULL column and
 * whose value must be a number, and a literal-list `in`, whose membership both sides evaluate
 * the same way once the column cannot be NULL.
 */
const PUSHABLE_COMPARISON_TYPES: ReadonlySet<string> = new Set(["int", "integer"]);

/** The bound past which a literal `in` list is not expanded. A driver parameter limit, not a
 *  semantic one: past it the clause is not pushed, and unpushed is a superset. */
const MAX_EXPANDED_MEMBERS = 1000;

/** The comparisons mapped to their SQL spelling. `!=` and `<>` both spell `<>` in SQL. `in` is
 *  a list rather than a value and is handled separately (ADR-0041). */
const COMPARISON_OPERATORS: Readonly<Record<string, string>> = {
  "<": "<",
  "<=": "<=",
  ">": ">",
  ">=": ">=",
  "!=": "<>",
  "<>": "<>"
};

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
    const tableName = toSnakeCase(entityName);
    const pkCol = this.getPkColumn(entityName);
    const tenantCol = this.getTenantColumn();
    const entity = this.kir?.entities[entityName];

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const values: any[] = [id];
    let paramIndex = 1;
    let sql = `SELECT * FROM ${tableName} WHERE ${pkCol} = $${paramIndex++}`;

    if (tenantCol && options?.tenantId) {
      values.push(options.tenantId);
      sql += ` AND ${tenantCol} = $${paramIndex++}`;
    }

    if (!options?.includeSoftDeleted && entity?.fields && "deleted" in entity.fields) {
      sql += ` AND (deleted = FALSE OR deleted IS NULL)`;
    }

    return { sql, values };
  }

  buildFind(
    entityName: string,
    filter?: QueryFilter,
    options?: QueryOptions
  ): { dataQuery: ParameterizedQuery; countQuery: ParameterizedQuery } {
    const tableName = toSnakeCase(entityName);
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

    if (!options?.includeSoftDeleted && entity?.fields && "deleted" in entity.fields) {
      whereClauses.push(`(deleted = FALSE OR deleted IS NULL)`);
    }

    if (filter) {
      for (const [k, v] of Object.entries(filter)) {
        whereClauses.push(`${toSnakeCase(k)} = $${paramIndex++}`);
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
        .map(([field]) => toSnakeCase(field));
      if (entity?.key && !searchableFields.includes(toSnakeCase(entity.key))) searchableFields.push(toSnakeCase(entity.key));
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
      const orderClauses = Object.entries(options.sort).map(
        ([col, dir]) => `${toSnakeCase(col)} ${(dir as string).toUpperCase()}`
      );
      sql += ` ORDER BY ${orderClauses.join(", ")}`;
    }

    if (options?.limit !== undefined) {
      sql += ` LIMIT $${paramIndex++}`;
      values.push(options.limit);
      if (options.offset !== undefined) {
        sql += ` OFFSET $${paramIndex++}`;
        values.push(options.offset);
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
    const tableName = toSnakeCase(entityName);
    const tenantCol = this.getTenantColumn();

    const data: Record<string, unknown> = { ...record };
    if (tenantCol && options?.tenantId && !data[tenantCol] && !data.tenantId) {
      data[tenantCol] = options.tenantId;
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
      const colName = toSnakeCase(k);
      cols.push(colName);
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
    const tableName = toSnakeCase(entityName);
    const pkCol = this.getPkColumn(entityName);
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

    for (const [k, v] of Object.entries(patch)) {
      const colName = toSnakeCase(k);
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
    const tableName = toSnakeCase(entityName);
    const pkCol = this.getPkColumn(entityName);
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
      return { sql, values };
    }

    values.push(id);
    let sql = `DELETE FROM ${tableName} WHERE ${pkCol} = $1`;

    if (tenantCol && options?.tenantId) {
      values.push(options.tenantId);
      sql += ` AND ${tenantCol} = $2`;
    }

    return { sql, values };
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
   * be pushed. `==` is skipped because `QueryFilter` already carries it and pushing it again
   * would bind the same value twice. Anything whose right side is itself an expression is
   * skipped, because the value is not known here — and so is a NULL or missing right side,
   * which is a value that is not a value: the engine answers through `compare`'s string
   * fall-through and keeps the row, while `col > NULL` and `col <> NULL` answer NULL and drop
   * every row (ADR-0041).
   *
   * Returns a superset-only contribution by construction: a conjunct is either provably implied
   * by the predicate or it is not emitted at all. `nextParam` allocates `$n` placeholders so
   * the numbering stays in order alongside the equality filter.
   */
  private pushableComparisons(
    entityName: string,
    where: QueryPredicate,
    nextParam: () => string
  ): Array<{ text: string; values: unknown[] }> {
    const clauses: Array<{ text: string; values: unknown[] }> = [];
    // A literal, a function call, anything unrecognised: no constraint, so nothing is emitted.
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
      // Left must be a plain field read: `["get", field]`, nothing nested behind it.
      if (!Array.isArray(left) || left[0] !== "get" || typeof left[1] !== "string") return clauses;
      // A right side that is an AST is an expression, not a value this builder can bind.
      if (Array.isArray(right) || right === null || right === undefined) return clauses;

      const field = left[1];
      const definition = this.kir?.entities[entityName]?.fields?.[field];

      // `required` is the nullability signal, and it is not an assumption: `ddl/generator.ts`
      // emits NOT NULL for it. Without it, `compare` treats an absent value as "" and keeps the
      // row, while `WHERE col > $1` drops it — the store would be the stricter of the two.
      if (!definition?.required) return clauses;
      if (!PUSHABLE_COMPARISON_TYPES.has(definition.type)) return clauses;

      // `!=` compares strictly in the engine — `5 !== "5"` keeps every row — while SQL casts
      // and drops the fives. A non-number value would make the store the stricter of the two,
      // so only a number may bind (ADR-0041). The orderings keep their looser gate: their
      // engine answer falls through to the same lexicographic compare, which is the agreement
      // ADR-0039 recorded.
      if (op === "!=" && typeof right !== "number") return clauses;

      clauses.push({ text: `${toSnakeCase(field)} ${operator} ${nextParam()}`, values: [right] });
      return clauses;
    }

    if (op === "in") {
      clauses.push(...this.pushableMembership(entityName, left, right, nextParam));
    }

    return clauses;
  }

  /**
   * A literal-list `in` becomes `col IN ($n, ...)`; everything else about `in` stays in memory.
   *
   * ADR-0041: membership over one NOT NULL column of an allowlisted type is one predicate that
   * `list.includes` and SQL `IN` evaluate the same way, so the pushed clause is implied, not
   * stricter — the disjunction ADR-0039 refused was an `or` whose operands need not hold, not a
   * membership test whose whole predicate must. The gates:
   *
   * - a literal array of numbers only: `pg` casts elements to the column type, and a cast the
   *   engine does not perform turns a row-level false into a query-level error; a NULL element
   *   is never true in SQL while `includes` would match an undefined field;
   * - an empty list becomes `FALSE`: `[].includes(v)` is false for every v, and `IN ()` is not
   *   SQL;
   * - past MAX_EXPANDED_MEMBERS the clause is not pushed — a driver parameter limit, not a
   *   semantic one, and unpushed is a superset.
   */
  private pushableMembership(
    entityName: string,
    left: unknown,
    right: unknown,
    nextParam: () => string
  ): Array<{ text: string; values: unknown[] }> {
    const clauses: Array<{ text: string; values: unknown[] }> = [];
    if (!Array.isArray(left) || left[0] !== "get" || typeof left[1] !== "string") return clauses;
    if (!Array.isArray(right)) return clauses;

    if (right.length > MAX_EXPANDED_MEMBERS) return clauses;
    if (!right.every((element) => typeof element === "number")) return clauses;

    const field = left[1];
    const definition = this.kir?.entities[entityName]?.fields?.[field];
    if (!definition?.required) return clauses;
    if (!PUSHABLE_COMPARISON_TYPES.has(definition.type)) return clauses;

    if (right.length === 0) {
      clauses.push({ text: "FALSE", values: [] });
      return clauses;
    }

    const placeholders = right.map(() => nextParam()).join(", ");
    clauses.push({ text: `${toSnakeCase(field)} IN (${placeholders})`, values: [...right] });
    return clauses;
  }

  private getPkColumn(entityName: string): string {
    const prop = this.kir?.entities[entityName]?.key ?? "id";
    return toSnakeCase(prop);
  }

  private getTenantColumn(): string | null {
    if (this.kir?.multitenancy?.strategy === "discriminator") {
      return toSnakeCase(this.kir.multitenancy.field ?? "tenantId");
    }
    return null;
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
