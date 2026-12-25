/**
 * The answer to `GET /api/{entity}/queries/{queryName}`, shared by the Hono adapter and the Node
 * server so that both say the same of the same request (PLAN.md §8.6).
 * License: Apache-2.0
 */

import type { KIRDocument } from "@kerangka/compiler";
import type { ActorContext, Engine } from "@kerangka/engine-ts";
import type { StorePort } from "@kerangka/ports";
import { buildNextCursor, parseSortParam } from "./cursor.js";
import { applySelect, listMatching, QueryEvaluationError } from "./query-eval.js";
import { assertReadableFields, assertSort, pageCursor, pageNumber } from "./query-params.js";

/**
 * The compiler writes the conditions of `read` into the read filter, which a list applies (ADR-0072).
 * One is left when a list cannot evaluate it. Filtering the page after the fact would make totals
 * and pages lie, so the list is refused.
 */
export function listDenial(result: { code?: string; reason?: string }): string | undefined {
  if (result.code !== "PERMISSION_NEEDS_RECORD") return result.reason;
  return `${result.reason ?? "This read is conditional"}, and a list cannot evaluate the condition. \`kerangka verify\` says why`;
}

export interface NamedQueryRequest {
  kir: KIRDocument;
  engine: Engine;
  store: StorePort;
  entityName: string;
  queryName: string;
  /** The parameters of the request's URL, the first value of each. */
  params: Record<string, string>;
  actor?: ActorContext;
  tenantId?: string;
}

export type NamedQueryAnswer =
  | {
      ok: true;
      body: {
        query: string;
        items: Record<string, unknown>[];
        total: number;
        limit: number;
        offset: number;
        nextCursor?: string;
      };
    }
  | { ok: false; status: 403 | 404 | 422; code: string; detail?: string };

/** Runs a named query for a caller, or says why not. A bad filter or sort throws `BadRequestError`. */
export async function answerNamedQuery(request: NamedQueryRequest): Promise<NamedQueryAnswer> {
  const { kir, engine, store, entityName, queryName, params, actor, tenantId } = request;

  // The query must be declared for this entity: there is no fallback to an entity of that name.
  if (kir.queries?.[queryName]?.from !== entityName) {
    return { ok: false, status: 404, code: "NOT_FOUND", detail: `Query '${queryName}' is not defined for entity '${entityName}'` };
  }

  const canRead = engine.canOperate(entityName, "read", actor);
  if (!canRead.allowed) {
    return { ok: false, status: 403, code: canRead.code ?? "PERMISSION_DENIED", detail: listDenial(canRead) };
  }
  // Asked before the plan, which would only say that the read is denied and not why.
  const scope = engine.authorizeRead(entityName, actor);
  if (!scope.allowed) {
    return { ok: false, status: 403, code: scope.code ?? "PERMISSION_DENIED", detail: scope.reason };
  }

  try {
    const given = Object.fromEntries(
      Object.entries(params).filter(([name]) => !["limit", "offset", "sort", "cursor", "tenantId"].includes(name))
    );
    const plan = engine.queryPlan(queryName, given, actor);

    // The caller's limit, offset and cursor go before the defaults of the plan.
    const { maxLimit = Math.max(100, plan.limit ?? 0) } = kir.queries[queryName] as { maxLimit?: number };
    const limit = Math.min(pageNumber(params.limit, "limit", plan.limit ?? 20), maxLimit);
    const cursor = pageCursor(params.cursor);
    const offset = pageNumber(cursor ? cursor.offset : params.offset, "offset", plan.offset ?? 0);
    const asked = cursor?.sort ?? parseSortParam(params.sort);
    const sort = asked ?? (plan.orderBy?.length ? Object.fromEntries(plan.orderBy.map((o) => [o.field, o.direction])) : undefined);

    // The order of the query's definition goes before the one a caller asks for, and may use a field
    // that the caller may not read: the model's author decided what it tells.
    assertSort(engine, entityName, sort);
    if (!plan.orderBy?.length) assertReadableFields(engine, entityName, Object.keys(sort ?? {}), actor);
    const page = await listMatching(store, kir, entityName, {
      where: plan.where,
      actor,
      sort,
      orderBy: plan.orderBy,
      tenantId,
      limit,
      offset,
    });
    const visible = page.items.map((record) => engine.visibleRecord(entityName, record, actor));
    const records = applySelect(visible, plan.select);
    const links = buildNextCursor({ items: records, limit, total: page.total, offset, sort, makeUrl: (value) => value });

    return {
      ok: true,
      body: {
        query: queryName,
        items: records.map((record) => engine.encodeRecord(entityName, record)),
        total: page.total,
        limit,
        offset,
        // Opaque cursor token; clients pass it back as ?cursor= on the next request.
        ...(links.next ? { nextCursor: links.next } : {}),
      },
    };
  } catch (err: unknown) {
    // Only a predicate the evaluator refused is the caller's fault. Any other fault is internal,
    // and its message may hold a connection string, a path, or a fragment of SQL.
    if (err instanceof QueryEvaluationError) return { ok: false, status: 422, code: "QUERY_INVALID", detail: err.message };
    throw err;
  }
}
