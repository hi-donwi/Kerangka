/**
 * Kerangka KIR Query Evaluation
 * Turns a QueryPlan (predicate AST + sort + paging) into a store filter and
 * executes it against a StorePort (PLAN.md §8.4 named queries, §10.2).
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 */

import type { KIRDocument } from "@kerangka/compiler";
import { QueryPlan, ActorContext, compareNumeric, exactDecimal, isNumeric, sameScalar } from "@kerangka/engine-ts";
import type { QueryFilter, QueryOptions, StorePort } from "@kerangka/ports";

type ExprNode = unknown;
export type FieldTypeLookup = (field: string) => string | undefined;

export function fieldTypeLookup(kir: KIRDocument, entityName: string): FieldTypeLookup {
  return (field) => kir.entities[entityName]?.fields?.[field]?.type;
}

/** Resolve actor references for an advisory store predicate; unresolved values remain expressions. */
export function resolveActorReferences(where: ExprNode | undefined, actor?: ActorContext): ExprNode | undefined {
  if (!Array.isArray(where)) return where;
  if (where[0] === "actor") {
    const value = resolvePath(actor, String(where[1]));
    return value !== undefined && value !== null && ["string", "number", "boolean"].includes(typeof value)
      ? value
      : where;
  }
  if (where[0] === "get" || where[0] === "literal" || where[0] === "now") return where;
  return where.map((part) => resolveActorReferences(part, actor));
}

/**
 * A query predicate the evaluator cannot honour.
 *
 * Distinct from every other error on purpose. The named-query handler wraps its whole body in
 * one `catch`, and an untyped `Error` there is indistinguishable from an internal fault: a
 * dangling import was reported to the client as `422 QUERY_INVALID` while a test named it
 * "expected 422 to be 200". Naming the one failure that genuinely is the caller's fault is what
 * lets the handler answer the rest with a 500.
 *
 * It is still thrown, still fails closed, and still never widens a result set. Typing it changes
 * which status is reported, not whether the query is answered.
 */
export class QueryEvaluationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QueryEvaluationError";
  }
}

function resolvePath(obj: unknown, path: string | string[]): unknown {
  if (obj === null || obj === undefined) return undefined;
  const segments = Array.isArray(path) ? path : path.split(".");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let current: any = obj;
  for (const seg of segments) {
    if (current === null || current === undefined || typeof current !== "object") return undefined;
    current = current[seg];
  }
  return current;
}

/**
 * Kept for compatibility with earlier adapters. A tuple predicate has no field type or nullability
 * information, so lifting its equality into an untyped QueryFilter cannot prove safe narrowing.
 * Pass the predicate through `QueryOptions.where`; typed stores can push only proven conjuncts.
 */
export function equalityConstraints(_where: ExprNode | undefined, _actor?: ActorContext): QueryFilter {
  return {};
}

/**
 * Rejects a predicate the evaluator cannot honour, before any row is examined.
 *
 * The `default` branch of `matchesExpr` throws for an unknown operator, and that was the whole of
 * the fail-closed behaviour (ADR-0008). It was not enough, because `matchesExpr` runs inside
 * `Array.prototype.filter`: on an empty candidate set the callback is never invoked, so the
 * unknown operator was never reached and the query answered `200` with an empty list. Probed, not
 * assumed — a `where` of `["nonsense", ["get", "weight"], 1]` answers 200 against an empty table
 * and 422 against a table holding one row.
 *
 * So whether a model the adapter claims to serve is actually evaluated depended on how much data
 * happened to be in the database. The operator is now checked where the predicate is, and the
 * per-row throw stays as the backstop for anything reached dynamically.
 */
export function validatePredicate(where: ExprNode | undefined, seen = new Set<string>()): void {
  if (!Array.isArray(where)) return;

  const [op, ...operands] = where as [string, ...ExprNode[]];

  switch (op) {
    case "and":
    case "or":
      operands.forEach((branch) => validatePredicate(branch, seen));
      return;
    case "not":
      validatePredicate(operands[0], seen);
      return;
    case "==":
    case "!=":
    case "<>":
    case "<":
    case "<=":
    case ">":
    case ">=":
    case "in":
    case "is_null":
      // Binary: either side may itself be a nested expression.
      operands.forEach((operand) => validatePredicate(operand, seen));
      return;
    case "get":
    case "count":
    case "now":
    case "len":
    case "literal":
    case "actor":
      return; // leaves, or operators carrying no nested predicate
    default:
      if (seen.has(op)) return; // one report per operator, not one per occurrence
      seen.add(op);
      throw new QueryEvaluationError(
        `Query predicate operator '${op}' is not supported by the REST query evaluator`
      );
  }
}

/** No predicate at all. `false` is one: it keeps nothing, and must not be taken for its absence. */
function isAbsent(where: ExprNode | undefined): boolean {
  return where === undefined || where === null;
}

/** The predicate that holds when both do. */
export function bothOf(first: ExprNode | undefined, second: ExprNode | undefined): ExprNode | undefined {
  if (isAbsent(first)) return second;
  return isAbsent(second) ? first : ["and", first, second];
}

/**
 * Evaluates a query plan in-process: equality constraints push down to the store,
 * comparison predicates (`>`, `>=`, `<`, `<=`, `!=`, `in`) filter in memory, then
 * `select`, `orderBy`, and paging apply. Soft-deleted and out-of-tenant rows are
 * excluded by the store, since the plan's `where` already carries the readFilter.
 */
export function evaluateWhereInMemory(
  records: Record<string, unknown>[],
  where: ExprNode | undefined,
  actor?: ActorContext,
  fieldType?: FieldTypeLookup
): Record<string, unknown>[] {
  if (isAbsent(where)) return records;
  // Checked here, not left to the per-row switch: an empty `records` would skip the callback
  // entirely and an unsupported operator would go unreported. See `validatePredicate`.
  validatePredicate(where);
  return records.filter((record) => matchesExpr(record, where, actor, fieldType));
}

function matchesExpr(
  record: Record<string, unknown>,
  expr: ExprNode,
  actor?: ActorContext,
  fieldType?: FieldTypeLookup
): boolean {
  if (!Array.isArray(expr)) return Boolean(expr);

  const [op, left, right] = expr as [string, ExprNode, ExprNode];

  switch (op) {
    case "and":
      return (expr as unknown as ExprNode[]).slice(1).every((branch) => matchesExpr(record, branch, actor, fieldType));
    case "or":
      return (expr as unknown as ExprNode[]).slice(1).some((branch) => matchesExpr(record, branch, actor, fieldType));
    case "not":
      return !matchesExpr(record, left, actor, fieldType);
    case "get":
      return Boolean(valueOf(record, expr, actor, fieldType));
    case "==": {
      const l = valueOf(record, left, actor, fieldType);
      const r = valueOf(record, right, actor, fieldType);
      if (r === false && (l === false || l === undefined || l === null)) return true;
      if (l === false && (r === false || r === undefined || r === null)) return true;
      return sameScalar(l, r);
    }
    case "!=":
    case "<>":
      return !sameScalar(valueOf(record, left, actor, fieldType), valueOf(record, right, actor, fieldType));
    case ">":
      return compare(valueOf(record, left, actor, fieldType), valueOf(record, right, actor, fieldType)) > 0;
    case ">=":
      return compare(valueOf(record, left, actor, fieldType), valueOf(record, right, actor, fieldType)) >= 0;
    case "<":
      return compare(valueOf(record, left, actor, fieldType), valueOf(record, right, actor, fieldType)) < 0;
    case "<=":
      return compare(valueOf(record, left, actor, fieldType), valueOf(record, right, actor, fieldType)) <= 0;
    case "in": {
      const members = valueOf(record, right, actor, fieldType);
      const value = valueOf(record, left, actor, fieldType);
      return Array.isArray(members) && members.some((member) => sameScalar(member, value));
    }
    case "is_null":
      return valueOf(record, left, actor, fieldType) === null || valueOf(record, left, actor, fieldType) === undefined;
    default:
      // Unknown operators must not widen the result set (readFilter safety).
      throw new QueryEvaluationError(
        `Query predicate operator '${op}' is not supported by the REST query evaluator`
      );
  }
}

function valueOf(
  record: Record<string, unknown>,
  node: ExprNode,
  actor?: ActorContext,
  fieldType?: FieldTypeLookup
): unknown {
  if (!Array.isArray(node)) return node;

  const tag = node[0];
  if (tag === "get") {
    const segments = node.slice(1);
    if (segments.length === 1) {
      const field = String(segments[0]);
      return normalizeFieldValue(record[field], fieldType?.(field));
    }
    return resolvePath(record, segments as string[]);
  }
  if (tag === "literal") {
    return node[1];
  }
  if (tag === "actor") {
    const path = String(node[1]);
    return resolvePath(actor, path);
  }
  if (tag === "now") {
    return new Date().toISOString();
  }

  // Nested expressions evaluate against the record too.
  return matchesExpr(record, node, actor, fieldType) ? record : undefined;
}

function normalizeFieldValue(value: unknown, type?: string): unknown {
  if (typeof value !== "string") return value;
  const normalizedType = type?.toLowerCase();
  if (normalizedType === "decimal") return exactDecimal(value.trim()) ?? value;
  if (["float", "number", "double"].includes(normalizedType ?? "") && /^-?\d+(?:\.\d+)?$/.test(value.trim())) {
    const numeric = Number(value.trim());
    return Number.isFinite(numeric) ? numeric : value;
  }
  if (["int", "integer"].includes(normalizedType ?? "") && /^-?\d+$/.test(value.trim())) {
    const numeric = Number(value.trim());
    return Number.isSafeInteger(numeric) ? numeric : value;
  }
  if (["bool", "boolean"].includes(normalizedType ?? "") && /^(true|false)$/i.test(value.trim())) {
    return value.trim().toLowerCase() === "true";
  }
  return value;
}

function compare(a: unknown, b: unknown): number {
  if (isNumeric(a) && isNumeric(b)) return compareNumeric(a, b);
  const sa = String(a ?? "");
  const sb = String(b ?? "");
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

/** Applies plan.orderBy (multi-key) to in-memory records. */
export function applyOrderBy(
  records: Record<string, unknown>[],
  orderBy: QueryPlan["orderBy"] | undefined,
  fieldType?: FieldTypeLookup
): Record<string, unknown>[] {
  if (!orderBy || orderBy.length === 0) return records;
  return records.slice().sort((a, b) => {
    for (const { field, direction } of orderBy) {
      const av = normalizeFieldValue(a[field], fieldType?.(field));
      const bv = normalizeFieldValue(b[field], fieldType?.(field));
      if (sameScalar(av, bv)) continue;
      const cmp = compare(av, bv);
      return direction === "desc" ? -cmp : cmp;
    }
    return 0;
  });
}

export interface ListQuery {
  /** The whole predicate, the read filter of the entity included. */
  where: ExprNode | undefined;
  actor?: ActorContext;
  filter?: QueryFilter;
  /** The order the caller asked for, which the store applies. */
  sort?: QueryOptions["sort"];
  /** The order of a named query, which the engine decides. It goes before `sort`. */
  orderBy?: QueryPlan["orderBy"];
  search?: string;
  tenantId?: string;
  limit: number;
  offset: number;
}

/** The types a database orders as the engine does. Text is ordered by a collation there. */
const SAME_ORDER_TYPES = new Set([
  "int", "integer", "decimal", "float", "number", "double", "bool", "boolean", "date", "datetime", "instant",
]);

/** A named query's order as a store sort, when every store puts the records in the engine's order. */
function storeSort(kir: KIRDocument, entityName: string, orderBy: QueryPlan["orderBy"]): QueryOptions["sort"] | undefined {
  const fields = kir.entities[entityName]?.fields;
  const sort: Record<string, "asc" | "desc"> = {};
  for (const { field, direction } of orderBy ?? []) {
    const definition = fields?.[field];
    // Stores do not agree on where a missing value goes.
    if (!definition?.required || !SAME_ORDER_TYPES.has(definition.type)) return undefined;
    sort[field] = direction === "desc" ? "desc" : "asc";
  }
  return sort;
}

/**
 * One page of the records a predicate keeps, and how many it keeps.
 *
 * A store that can answer the whole predicate itself reads only the page, so a list takes as long
 * for a million records as for a hundred. Every record is still checked here before it is
 * returned. If the store returned one the engine refuses, its count is wrong too, and the list is
 * worked out here from every candidate, as it is for a store that can answer only part of the
 * predicate (ADR-0055, ADR-0058).
 */
export async function listMatching(
  store: StorePort,
  kir: KIRDocument,
  entityName: string,
  query: ListQuery
): Promise<{ items: Record<string, unknown>[]; total: number }> {
  const { where, actor, orderBy, search, tenantId, limit, offset } = query;
  const filter = query.filter && Object.keys(query.filter).length > 0 ? query.filter : undefined;
  const ordered = orderBy !== undefined && orderBy.length > 0;
  const sort = ordered ? storeSort(kir, entityName, orderBy) : query.sort;

  if (isAbsent(where) && (!ordered || sort)) {
    const page = await store.find<Record<string, unknown>>(entityName, filter, { limit, offset, sort, tenantId, search });
    return { items: page.items, total: page.total };
  }

  const fieldType = fieldTypeLookup(kir, entityName);
  const options: QueryOptions = {
    sort,
    tenantId,
    search,
    ...(isAbsent(where) ? {} : { where: resolveActorReferences(where, actor) }),
  };
  if (!ordered || sort) {
    const page = await store.find<Record<string, unknown>>(entityName, filter, { ...options, exactPage: { limit, offset } });
    const kept = evaluateWhereInMemory(page.items, where, actor, fieldType);
    if (page.exact && kept.length === page.items.length) return { items: kept, total: page.total };
    if (!page.exact) return pageOf(applyOrderBy(kept, orderBy, fieldType), limit, offset);
  }
  const all = await store.find<Record<string, unknown>>(entityName, filter, options);
  return pageOf(applyOrderBy(evaluateWhereInMemory(all.items, where, actor, fieldType), orderBy, fieldType), limit, offset);
}

function pageOf(records: Record<string, unknown>[], limit: number, offset: number) {
  return { items: records.slice(offset, offset + limit), total: records.length };
}

/** Applies plan.select projection. */
export function applySelect(
  records: Record<string, unknown>[],
  select: string[] | undefined
): Record<string, unknown>[] {
  if (!select || select.length === 0) return records;
  return records.map((record) => {
    const projected: Record<string, unknown> = {};
    for (const field of select) {
      if (field in record) projected[field] = record[field];
    }
    return projected;
  });
}
