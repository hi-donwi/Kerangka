/**
 * Kerangka Hono HTTP Adapter
 * Specification Version: 0.3
 * Status: Draft
 * License: Apache-2.0
 */

import { Hono, Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  generateGraphQL,
  generateMcpTools,
  generateOpenAPI,
  normalizeBasePath,
  withinBasePath,
  generateUIDL,
  UIDLGenerator,
  KIRDocument,
  McpToolDefinition,
  McpToolTarget,
  mcpActionInput,
  mcpToolTargets,
  UIDLDocument,
  declaredStoreRules,
} from "@kerangka/compiler";
import { ActorContext, DecisionError, Effect, Engine, ExecutionResult, ValidationErrorItem } from "@kerangka/engine-ts";
import {
  ActorContextError,
  type ActorValidationCode,
  BusPort,
  ConnectorsPort,
  MemoryStore,
  RecordWrites,
  ReferenceConstraintError,
  StorePort,
  UniqueConstraintError,
  DecimalPrecisionError,
  UnknownFieldError,
  VersionConflictError,
  versionRead,
  SchedulerPort,
  StoreScheduler,
} from "@kerangka/ports";
import { createApiPage } from "./api-page.js";
import { createProblemDetails, ProblemDetails } from "./problem.js";
import {
  bothOf,
  listMatching,
  QueryEvaluationError,
} from "./query-eval.js";
import {
  beginIdempotent,
  completeIdempotent,
  computeRequestFingerprint,
  IdempotencyStore,
  MemoryIdempotencyStore,
  scopedIdempotencyKey,
} from "./idempotency.js";
import { buildNextCursor, parseSortParam } from "./cursor.js";
import { mergePatchWrite } from "./merge-patch.js";
import { RecordAccess } from "./record-access.js";
import { answerNamedQuery, listDenial } from "./named-query.js";
import {
  assertQueryFields,
  BadRequestError,
  DEFAULT_MAX_BODY_BYTES,
  pageCursor,
  pageNumber,
  parseWhere,
  payloadTooLarge,
  typedFilter,
  typedWhere,
} from "./query-params.js";

/**
 * Whom a screen is projected for: the actor's roles, which filter its navigation (ADR-0052), and
 * what `permissions` of the fields say to this actor (ADR-0076).
 */
export interface ScreenViewer {
  roles: readonly string[];
  /** Fields that the screen leaves out. */
  hidden?: readonly string[];
  /** Fields that a form shows and does not let change. */
  locked?: readonly string[];
  /** Fields that a list is not sorted by. */
  unsorted?: readonly string[];
}

export interface ScreensProjectorLike {
  views(): Array<{ id: string; kind: "list" | "form" | "dashboard"; entity?: string; route: string }>;
  view(id: string): { id: string; kind: "list" | "form" | "dashboard"; entity?: string; route: string } | undefined;
  list(viewId: string, viewer?: ScreenViewer): unknown;
  form(viewId: string, record?: { id: string; data: Record<string, unknown>; version?: number }, viewer?: ScreenViewer): unknown;
  kpis(viewId: string): Array<{ kpi?: string; count?: string; sum?: string; avg?: string; where?: string }>;
  dashboard(viewId: string, results: Array<{ value: number } | { withheld: true } | { error: string }>, viewer?: ScreenViewer): unknown;
  /** Where a viewer lands: its first visible navigation entry (ADR-0052). Optional for older projectors. */
  landing?(viewer: ScreenViewer): { view: string; route: string } | undefined;
}

/** A request with no actor sees only the navigation entries shown to every role. */
const viewerOf = (actor: ActorContext | undefined): ScreenViewer => ({
  roles: Array.isArray(actor?.roles) ? actor.roles : [],
});

export interface KerangkaHonoOptions {
  store?: StorePort;
  engine?: Engine;
  bus?: BusPort;
  connectors?: ConnectorsPort;
  scheduler?: SchedulerPort;
  idempotencyStore?: IdempotencyStore;
  serverUrl?: string;
  /**
   * The security schemes `/openapi.json` names, for a host that authenticates callers itself in
   * `resolveContext`. The default is the actor headers.
   */
  securitySchemes?: Record<string, Record<string, unknown>>;
  /**
   * A path prefix, such as `/v1`, for an app that is the whole server: it answers only under it,
   * and `/health` and `/livez` at the root as well (ADR-0074). An app mounted with
   * `parent.route("/v1", app)` leaves it out, or names the same path.
   */
  basePath?: string;
  cors?: boolean;
  /** Serve the API reference page of `/openapi.json` at `/docs` (ADR-0071). Default: true. */
  apiPage?: boolean;
  screens?: ScreensProjectorLike;
  /** Resolve a verified principal for each request. A null result never falls back to headers. */
  resolveContext?: (request: Request) => Promise<ActorContext | null>;
  /** The largest request body read, in bytes. Default: 1 MiB. */
  maxBodyBytes?: number;
  /** Trust self-asserted context headers/query scope. Development or trusted proxies only. */
  trustContextHeaders?: boolean;
}

type KerangkaHonoEnv = { Variables: { actor: ActorContext } };

const ACTOR_ERROR_RESPONSES: Readonly<Record<ActorValidationCode, { status: 403 | 422; detail: string }>> = {
  TENANT_REQUIRED: { status: 403, detail: "A verified tenant is required for this model." },
  PERMISSION_DENIED: { status: 403, detail: "Actor is not permitted on this surface." },
  VALIDATION_FAILED: { status: 422, detail: "Actor context is invalid." },
};

/** `canOperate` asks for the record when only a condition on it could grant (PLAN.md §5.1). */
const NEEDS_RECORD = "PERMISSION_NEEDS_RECORD";

/** What the routes of an entity answer, `rest` being the path after the entity. */
function allowedMethods(rest: string[]): string[] | undefined {
  if (rest.length === 0) return ["GET", "POST"];
  if (rest.length === 1) return ["GET", "PUT", "PATCH", "DELETE"];
  if (rest.length === 2 && rest[0] === "queries") return ["GET"];
  if (rest.length === 3 && (rest[1] === "actions" || rest[1] === "transitions")) return ["POST"];
  return undefined;
}

/** Asked of the process, so they also answer outside a `basePath`. */
const PROBES: readonly string[] = ["/health", "/livez"];

export function createKerangkaHonoApp(kir: KIRDocument, options: KerangkaHonoOptions = {}): Hono<KerangkaHonoEnv> {
  const basePath = normalizeBasePath(options.basePath);
  // `getPath` takes the prefix off for the router and leaves the routes without it, so mounting
  // the app with `parent.route` does not write it twice.
  const plain = new Hono().getPath;
  const app = new Hono<KerangkaHonoEnv>(
    basePath ? { getPath: (request) => withinBasePath(basePath, plain(request)) ?? plain(request) } : {}
  );

  // An unhandled fault answers with the same Problem Details shape as every other error here,
  // and says nothing about what went wrong. Both halves matter: this adapter promises RFC 9457
  // on every response, and the message of an internal throw is a connection string, a path, or a
  // fragment of SQL. `QueryEvaluationError` exists so a bad *query* can still be named as one —
  // without it, the query handler's own `catch` had to answer 422 for everything, which is how a
  // dangling import ended up described to the client as a malformed request.
  app.onError((err, c) => answerFault(c, err));

  function answerFault(c: Context, err: unknown): Response {
    if (err instanceof BadRequestError) {
      return sendProblem(c, err.status, err.code, err.message);
    }
    if (err instanceof UnknownFieldError) {
      return sendProblem(c, 400, err.code, err.message);
    }
    if (err instanceof VersionConflictError) {
      return sendProblem(c, 409, err.code, err.message);
    }
    if (err instanceof DecimalPrecisionError) {
      return sendProblem(c, 422, err.code, err.message, [{ field: err.field, code: err.code, message: err.message }]);
    }
    if (err instanceof DecisionError) {
      return sendProblem(c, 422, err.code, err.message);
    }
    // A store that enforces references refuses a write that points at nothing, and a delete of a
    // record others point to. Both are the caller's request, not an internal fault, and the
    // message names only the entity and the record.
    if (err instanceof UniqueConstraintError) {
      return sendProblem(c, 409, "NOT_UNIQUE", err.message, [
        { field: err.field, code: "NOT_UNIQUE", message: err.message },
      ]);
    }
    if (err instanceof ReferenceConstraintError) {
      return err.kind === "in-use"
        ? sendProblem(c, 409, "REFERENCE_IN_USE", err.message)
        : sendProblem(c, 422, "REFERENCE_NOT_FOUND", err.message);
    }
    const detail =
      err instanceof QueryEvaluationError ? err.message : "The request could not be completed.";
    // The caller is not told more, so the operator is.
    console.error(`[ERROR] ${c.req.method} ${c.req.path}:`, err);
    return sendProblem(c, 500, "INTERNAL_ERROR", detail);
  }

  const store = options.store ?? new MemoryStore(undefined, declaredStoreRules(kir));
  const engine = options.engine ?? new Engine(kir);
  const access = new RecordAccess(kir, engine);
  const bus = options.bus;
  const connectors = options.connectors;
  const scheduler = options.scheduler ?? new StoreScheduler(store);
  const idempotencyStore = options.idempotencyStore ?? new MemoryIdempotencyStore();
  const given = options.serverUrl?.replace(/\/+$/, "");
  const serverUrl = !basePath ? (options.serverUrl ?? "http://localhost:3000")
    : given === undefined ? basePath : given.endsWith(basePath) ? given : `${given}${basePath}`;

  const openApiSpec = generateOpenAPI(kir, { serverUrl, host: "hono", securitySchemes: options.securitySchemes });
  const graphqlSchema = generateGraphQL(kir);
  const mcpTools: McpToolDefinition[] = generateMcpTools(kir);
  const toolTargets = mcpToolTargets(kir);
  const uidlDocs: Record<string, UIDLDocument> = generateUIDL(kir);

  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const limitBody = bodyLimit({
    maxSize: maxBodyBytes,
    onError: (c) => {
      const refusal = payloadTooLarge(maxBodyBytes);
      return sendProblem(c, refusal.status, refusal.code, refusal.message);
    },
  });

  // What is outside the prefix is turned away here; the router has no say in it.
  if (basePath) {
    app.use("*", async (c, next) => {
      const { pathname } = new URL(c.req.url);
      if (withinBasePath(basePath, pathname) !== undefined || PROBES.includes(pathname)) return await next();
      return c.text("404 Not Found", 404);
    });
  }

  // ---------------------------------------------------------------------------
  // CORS & Global Headers
  // ---------------------------------------------------------------------------
  if (options.cors !== false) {
    app.use("*", async (c, next) => {
      c.header("Access-Control-Allow-Origin", "*");
      c.header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
      c.header(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization, Idempotency-Key, X-Tenant-Id, X-Actor-Id, X-Actor-Roles, X-Expected-Version, If-Match"
      );
      if (c.req.method === "OPTIONS") {
        return c.body(null, 204);
      }
      return await next();
    });
  }

  app.use("*", async (c, next) => {
    const path = c.req.path;
    const isMcpTools = path === "/api/mcp/tools" || path.endsWith("/api/mcp/tools");
    const isApi = (path.startsWith("/api/") || path.includes("/api/")) && !isMcpTools;
    const isScreens = path === "/screens" || path.startsWith("/screens/") || path.includes("/screens");
    const dataRequest = isApi || isScreens;
    if (!dataRequest) return await next();

    let actor: ActorContext | null | undefined;
    if (options.resolveContext) {
      try {
        actor = await options.resolveContext(c.req.raw);
      } catch (err) {
        if (err instanceof ActorContextError) {
          const mapped = ACTOR_ERROR_RESPONSES[err.code] ?? { status: 403 as const, detail: "Actor context rejected." };
          return sendProblem(c, mapped.status, err.code, mapped.detail);
        }
        return sendProblem(c, 500, "INTERNAL_ERROR", "The request could not be completed.");
      }
    } else if (options.trustContextHeaders === true) {
      const id = c.req.header("X-Actor-Id");
      const roles = c.req.header("X-Actor-Roles");
      const tenantId = c.req.header("X-Tenant-Id") || c.req.query("tenantId") || undefined;
      if (id || roles || tenantId) {
        actor = { id, roles: roles?.split(",").map((role) => role.trim()).filter(Boolean) ?? [], tenantId };
      }
    }
    // An explicit anonymous actor also prevents legacy engine overloads from treating body.roles as identity.
    c.set("actor", actor ? { ...actor, roles: [...(actor.roles ?? [])] } : { roles: [] });
    const tenantId = getTenantId(c);
    if (kir.multitenancy && (typeof tenantId !== "string" || !tenantId.trim())) {
      return sendProblem(c, 403, "TENANT_REQUIRED", "A verified tenant is required for this model.");
    }
    return await next();
  });

  app.use("*", limitBody);

  // ---------------------------------------------------------------------------
  // Helper functions
  // ---------------------------------------------------------------------------

  function sendProblem(
    c: Context,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    status: any,
    code: string,
    detail?: string,
    errors?: unknown[]
  ): Response {
    const problem: ProblemDetails = createProblemDetails({
      status,
      code,
      detail,
      instance: status === 403 ? undefined : basePath ? new URL(c.req.url).pathname : c.req.path,
      errors,
    });
    return c.json(problem, status, {
      "Content-Type": "application/problem+json; charset=utf-8",
    });
  }

  function getTenantId(c: Context<KerangkaHonoEnv>): string | undefined {
    return getActorContext(c)?.tenantId;
  }

  function getActorContext(c: Context<KerangkaHonoEnv>): ActorContext {
    return c.get("actor") ?? { roles: [] };
  }

  function scopeRecord(
    c: Context<KerangkaHonoEnv>,
    entityName: string,
    record: Record<string, unknown>
  ): Record<string, unknown> | Response {
    const tenantId = getTenantId(c);
    if (!tenantId) return record;
    const field = engine.tenantField(entityName);
    if (record[field] !== undefined && record[field] !== tenantId) {
      return sendProblem(c, 403, "PERMISSION_DENIED", "A record cannot change its tenant scope.");
    }
    return { ...record, [field]: tenantId };
  }

  /**
   * Refuses a write to a tenant's records that names no tenant, as a read already is. Without one
   * the store has nothing to narrow by, so the write would reach every tenant's records.
   */
  function refuseUnscopedWrite(c: Context<KerangkaHonoEnv>, entityName: string): Response | null {
    if (getTenantId(c) || !engine.isTenantScoped(entityName)) return null;
    return sendProblem(c, 403, "TENANT_REQUIRED", `'${entityName}' is tenant-scoped and the request established no tenant.`);
  }

  /** Refuses a write that this caller may not make, whatever the record is. */
  function refuseWrite(
    c: Context<KerangkaHonoEnv>,
    entityName: string,
    operation: "create" | "update" | "delete"
  ): Response | null {
    const unscoped = refuseUnscopedWrite(c, entityName);
    if (unscoped) return unscoped;
    const can = engine.canOperate(entityName, operation, getActorContext(c));
    if (can.allowed || can.code === NEEDS_RECORD) return null;
    return sendProblem(c, 403, can.code ?? "PERMISSION_DENIED", can.reason);
  }

  /** Whom a write is made for, as the store records it, in the tenant of the request. */
  function writtenBy(c: Context<KerangkaHonoEnv>): { tenantId?: string; actor?: { id: string } } {
    const actor = getActorContext(c);
    return { tenantId: getTenantId(c), actor: actor?.id ? { id: actor.id } : undefined };
  }

  /** Answers a write that the model does not allow this caller, or not now, or not with these values. */
  function sendRefusal(
    c: Context<KerangkaHonoEnv>,
    refusal: { code?: string; reason?: string; errors?: ValidationErrorItem[] }
  ): Response {
    const { code = "GUARD_FAILED", reason, errors } = refusal;
    const status = code === "PERMISSION_DENIED" || code === "TENANT_REQUIRED" ? 403 : code === "GUARD_UNSUPPORTED" ? 501 : 422;
    return sendProblem(c, status, code, reason, errors?.length ? errors : undefined);
  }

  /** Stores what a run changed, with the records its `create` statements made, as one commit (ADR-0064). */
  async function storeRun<R>(
    c: Context<KerangkaHonoEnv>,
    effects: Effect[] | undefined,
    write: (tx: StorePort) => Promise<R>
  ): Promise<R | Response> {
    const made = engine.createdRecords(effects, getTenantId(c));
    if (!made.ok) return sendRefusal(c, made);
    if (made.records.length === 0) return write(store);
    return store.transaction(async (tx) => {
      const written = await write(tx);
      for (const { entity, record } of made.records) {
        const { key = "id" } = kir.entities[entity]!;
        await tx.create(entity, { ...record, [key]: record[key] || uuidKey(entity) }, writtenBy(c));
      }
      return written;
    });
  }

  /**
   * What of a create or an update the caller may write, with the tenant of the request on it, or
   * the refusal to answer (ADR-0056).
   */
  function acceptWrite(
    c: Context<KerangkaHonoEnv>,
    entityName: string,
    body: Record<string, unknown>,
    existing?: Record<string, unknown>
  ): Record<string, unknown> | Response {
    const decision = engine.acceptWrite(entityName, body, {
      existing,
      tenantId: getTenantId(c),
      actor: getActorContext(c),
    });
    return decision.ok ? scopeRecord(c, entityName, decision.values) : sendRefusal(c, decision);
  }

  async function idempotencyKey(c: Context<KerangkaHonoEnv>): Promise<string | undefined> {
    const key = c.req.header("Idempotency-Key");
    return key ? scopedIdempotencyKey(kir.app, getActorContext(c), key) : undefined;
  }

  function resolveEntityName(entityParam: string): string | null {
    return (
      Object.keys(kir.entities || {}).find(
        (k) => k.toLowerCase() === entityParam.toLowerCase()
      ) ?? null
    );
  }

  /**
   * The request body as an object. An empty body is an empty object, so a create with no body still
   * answers 422 with the fields it lacks. A body that is not JSON, or JSON that is not an object,
   * answers 400 (`INVALID_JSON`, `INVALID_BODY`); it used to read as `{}`, so a broken request
   * looked like a rule of the model failing, and an action ran as if it had been sent no input.
   */
  async function readJsonBody(c: Context): Promise<Record<string, unknown>> {
    const raw = await c.req.text();
    if (!raw.trim()) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new BadRequestError("The request body is not valid JSON.", "INVALID_JSON");
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new BadRequestError("The request body must be a JSON object.", "INVALID_BODY");
    }
    return parsed as Record<string, unknown>;
  }

  /**
   * Idempotency gate for mutating endpoints (PLAN.md §8.4: `Idempotency-Key` support).
   * Replays the original response (with its original status) for identical retries,
   * rejects key reuse with a different payload, and rejects concurrent duplicates.
   */
  async function beginIdempotentRequest(
    c: Context<KerangkaHonoEnv>,
    method: string
  ): Promise<Response | null> {
    const key = await idempotencyKey(c);
    if (!key) return null;

    const fingerprint = await computeRequestFingerprint(method, c.req.path, await readJsonBody(c));
    const outcome = await beginIdempotent(idempotencyStore, key, fingerprint);
    switch (outcome.kind) {
      case "replay": {
        c.header("X-Cache-Lookup", "HIT");
        c.header("X-Idempotent-Replayed", "true");
        return c.json(outcome.res.body, outcome.res.status as 200, outcome.res.headers);
      }
      case "conflict":
        return sendProblem(
          c,
          422,
          "IDEMPOTENCY_CONFLICT",
          "Idempotency-Key was already used with a different request payload"
        );
      case "in-flight":
        return sendProblem(
          c,
          409,
          "IDEMPOTENCY_IN_PROGRESS",
          "A request with this Idempotency-Key is still being processed; retry after it completes"
        );
      default:
        return null;
    }
  }

  async function completeIdempotentRequest(
    c: Context<KerangkaHonoEnv>,
    status: number,
    body: unknown
  ): Promise<void> {
    const key = await idempotencyKey(c);
    if (key) await completeIdempotent(idempotencyStore, key, status, body);
  }

  async function failIdempotentRequest(c: Context<KerangkaHonoEnv>): Promise<void> {
    const key = await idempotencyKey(c);
    if (key && idempotencyStore.fail) await idempotencyStore.fail(key);
  }

  /** Runs a mutation once for each `Idempotency-Key`. One that was refused or failed can be sent again. */
  async function onceForKey(
    c: Context<KerangkaHonoEnv>,
    method: string,
    run: () => Promise<{ status: 200 | 201; body: Record<string, unknown> } | Response>
  ): Promise<Response> {
    const gated = await beginIdempotentRequest(c, method);
    if (gated) return gated;
    try {
      const outcome = await run();
      if (outcome instanceof Response) {
        await failIdempotentRequest(c);
        return outcome;
      }
      await completeIdempotentRequest(c, outcome.status, outcome.body);
      return c.json(outcome.body, outcome.status);
    } catch (err: unknown) {
      await failIdempotentRequest(c);
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // Metadata & System Endpoints
  // ---------------------------------------------------------------------------

  for (const probe of PROBES) app.get(probe, (c) => c.json({ status: "ok" }));

  app.get("/openapi.json", (c) => c.json(openApiSpec));

  if (options.apiPage !== false) {
    const apiPage = createApiPage(openApiSpec);
    app.get("/docs", (c) => {
      const { html, contentSecurityPolicy } = apiPage();
      c.header("Content-Security-Policy", contentSecurityPolicy);
      c.header("X-Content-Type-Options", "nosniff");
      c.header("Referrer-Policy", "no-referrer");
      return c.html(html);
    });
  }

  app.get("/schema.graphql", (c) => {
    return c.text(graphqlSchema, 200, {
      "Content-Type": "text/plain; charset=utf-8",
    });
  });

  app.get("/api/mcp/tools", (c) => c.json({ tools: mcpTools }));

  app.post("/api/mcp/call", async (c) => {
    const { name, arguments: given } = await readJsonBody(c);
    if (!name || typeof name !== "string") {
      return sendProblem(c, 400, "INPUT_INVALID", "Missing 'name' in MCP call payload");
    }
    if (name.includes(".")) return evaluateOperation(c, name, (given ?? {}) as Record<string, unknown>);

    let outcome: string | Response;
    try {
      const target = toolTargets.get(name);
      outcome = target
        ? await callTool(c, target, objectOf({ arguments: given }, "arguments"))
        : sendProblem(c, 404, "NOT_FOUND", `Tool '${name}' is not recognized.`);
    } catch (err: unknown) {
      outcome = answerFault(c, err);
    }
    if (typeof outcome === "string") return c.json({ content: [{ type: "text", text: outcome }] });

    // A tool reports a refusal in its result, where an assistant reads it, and not as an HTTP status.
    const { code, detail, errors = [] } = (await outcome.json()) as ProblemDetails;
    const reasons = new Set([detail, ...(errors as ValidationErrorItem[]).map((e) => e.message)]);
    return c.json({ isError: true, content: [{ type: "text", text: `Error: ${code}: ${[...reasons].join("; ")}` }] });
  });

  /**
   * `Entity.operation`, which is no tool that is listed: runs an action on the record that the call
   * itself carries, and answers what it would make of it. Nothing is read and nothing is stored.
   */
  function evaluateOperation(c: Context<KerangkaHonoEnv>, name: string, args: Record<string, unknown>): Response {
    const [entityNameParam, opName] = name.split(".");
    const entityName = entityNameParam ? resolveEntityName(entityNameParam) : null;
    if (!entityName || !opName) {
      return sendProblem(c, 404, "NOT_FOUND", `Tool '${name}' not recognized`);
    }
    const record = scopeRecord(c, entityName, (args.record as Record<string, unknown>) ?? {});
    if (record instanceof Response) return record;
    const result = engine.run(entityName, opName, record, args, getActorContext(c));
    if (result.record) {
      const scoped = scopeRecord(c, entityName, result.record);
      if (scoped instanceof Response) return scoped;
      result.record = engine.encodeRecord(entityName, scoped);
    }
    return c.json(result);
  }

  /** An argument that a tool describes as an object. Absent is an empty one. */
  function objectOf(args: Record<string, unknown>, name: string): Record<string, unknown> {
    const value = args[name] ?? {};
    if (typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
    throw new BadRequestError(`'${name}' must be an object.`, "INPUT_INVALID");
  }

  /**
   * Does what a listed tool says, by the rules of the route for the same thing: the text of its
   * result, or the refusal that the route would send. Who calls is the caller of the request
   * (ADR-0047), so no argument names an actor, a role or a tenant.
   */
  async function callTool(
    c: Context<KerangkaHonoEnv>,
    target: McpToolTarget,
    args: Record<string, unknown>
  ): Promise<string | Response> {
    const { entityName } = target;
    const text = (value: unknown) => JSON.stringify(value, null, 2);

    if (target.operation === "list") {
      const scope = listScope(c, entityName);
      if (scope instanceof Response) return scope;
      const filter = objectOf(args, "filter");
      const sort = parseSortParam(String(args.sort ?? ""));
      const actor = getActorContext(c);
      assertQueryFields(engine, entityName, filter, sort, actor);
      const { items } = await listMatching(store, kir, entityName, {
        where: scope.where,
        actor,
        filter: typedFilter(kir, entityName, filter),
        sort,
        tenantId: getTenantId(c),
        limit: pageNumber(args.limit, "limit", 50),
        offset: pageNumber(args.offset, "offset", 0),
      });
      return text(items.map((item) => access.shown(entityName, actor, item)));
    }

    if (target.operation === "create") {
      // The tool asks for no key, also where the model requires one.
      const { key = "id" } = kir.entities[entityName]!;
      const named = { ...args, [key]: args[key] || madeKey(entityName) };
      const created = refuseWrite(c, entityName, "create") ?? (await createRecord(c, entityName, named));
      if (created instanceof Response) return created;
      return `Created ${entityName} with ID '${created[key] ?? created.id}':\n${text(created)}`;
    }

    const { id: given, ...beside } = args;
    const id = String(given ?? "");
    if (!id) throw new BadRequestError(`The tool needs the 'id' of the ${entityName}.`, "INPUT_INVALID");

    if (target.operation === "get") {
      const record = await readRecord(c, entityName, id);
      return record instanceof Response ? record : text(record);
    }
    if (target.operation === "update") {
      const updated =
        refuseWrite(c, entityName, "update") ?? (await updateRecord(c, entityName, id, objectOf(args, "patch")));
      return updated instanceof Response ? updated : `Updated ${entityName} '${id}':\n${text(updated)}`;
    }
    if (target.operation === "delete") {
      const refused = refuseWrite(c, entityName, "delete") ?? (await deleteRecord(c, entityName, id));
      return refused ?? `Deleted ${entityName} '${id}'.`;
    }

    const { operation, actionName } = target;
    const input = operation === "action" ? mcpActionInput(kir, target, beside) : {};
    const change =
      refuseUnscopedWrite(c, entityName) ?? (await changeRecord(c, entityName, id, operation, actionName, input));
    if (change instanceof Response) return change;
    if (operation === "action" && engine.deletesRecord(entityName, actionName)) return `Deleted ${entityName} '${id}'.`;
    const what = operation === "action" ? "Action" : "Transition";
    return `${what} '${actionName}' executed successfully on ${entityName} ${id}.\nNew State:\n${text(change.record)}`;
  }

  async function readableRecords(
    entityName: string,
    actor: ActorContext | undefined,
    tenantId: string | undefined
  ): Promise<Record<string, unknown>[] | undefined> {
    const decision = engine.canOperate(entityName, "read", actor);
    if (!decision.allowed && decision.code !== "PERMISSION_NEEDS_RECORD") return undefined;
    if (!engine.authorizeRead(entityName, actor).allowed) return undefined;
    const found = await store.find(entityName, undefined, { tenantId });
    return (found.items as Record<string, unknown>[]).filter((record) => access.mayRead(entityName, actor, record).allowed);
  }

  async function computeDashboardScreen(
    screensProj: ScreensProjectorLike,
    viewId: string,
    actor: ActorContext | undefined,
    tenantId: string | undefined
  ) {
    const readable = new Map<string, Record<string, unknown>[] | undefined>();
    const results: Array<{ value: number } | { withheld: true } | { error: string }> = [];
    for (const kpi of screensProj.kpis(viewId)) {
      const source = engine.kpiSource(kpi);
      if (!source) {
        results.push({ error: `KPI '${kpi.kpi ?? ""}' names no count, sum, or avg of a numeric field` });
        continue;
      }
      if (!readable.has(source.entity)) readable.set(source.entity, await readableRecords(source.entity, actor, tenantId));
      const records = readable.get(source.entity);
      // An aggregate of a field tells what the field holds, as a filter by it does.
      if (!records || (source.field && !engine.canUseField(source.entity, source.field, "read", actor).allowed)) {
        results.push({ withheld: true });
        continue;
      }
      const outcome = engine.kpiValue(kpi, records, actor);
      results.push(outcome.ok ? { value: outcome.value } : { error: outcome.reason });
    }
    return screensProj.dashboard(viewId, results, viewerOf(actor));
  }

  const screens = options.screens;

  if (screens) {
    // Every screen, and where this actor lands (ADR-0052): `null` when it sees no entry.
    app.get("/screens", (c) => {
      const landing = screens.landing?.(viewerOf(getActorContext(c)));
      return c.json({ screens: screens.views(), landing: landing ?? null });
    });

    app.get("/screens/:viewId", async (c) => {
      const viewId = c.req.param("viewId");
      const view = screens.view(viewId);
      if (!view) {
        return sendProblem(c, 404, "SCREEN_NOT_FOUND", `No screen '${viewId}'.`);
      }
      const actor = getActorContext(c);
      const tenantId = getTenantId(c);
      if (view.kind === "dashboard") {
        return c.json(await computeDashboardScreen(screens, viewId, actor, tenantId));
      }
      if (view.kind === "list") {
        if (!view.entity) return c.json(screens.list(viewId, viewerOf(actor)));
        const canRead = engine.canOperate(view.entity, "read", actor);
        if (!canRead.allowed) {
          return sendProblem(c, 403, canRead.code ?? "PERMISSION_DENIED", listDenial(canRead));
        }
        return c.json(screens.list(viewId, { ...viewerOf(actor), ...access.listFields(view.entity, actor) }));
      }
      if (view.entity) {
        const decision = engine.canOperate(view.entity, "create", actor);
        if (!decision.allowed && decision.code !== "PERMISSION_NEEDS_RECORD") {
          return sendProblem(c, 403, decision.code ?? "PERMISSION_DENIED", decision.reason);
        }
      }
      const limits = view.entity ? access.formFields(view.entity, actor) : {};
      return c.json(screens.form(viewId, undefined, { ...viewerOf(actor), ...limits }));
    });

    app.get("/screens/:viewId/:id", async (c) => {
      const viewId = c.req.param("viewId");
      const id = c.req.param("id");
      const view = screens.view(viewId);
      if (!view || view.kind !== "form") {
        return sendProblem(c, 404, "SCREEN_NOT_FOUND", `No form screen '${viewId}'.`);
      }
      const actor = getActorContext(c);
      const tenantId = getTenantId(c);
      const record = await store.get<Record<string, unknown>>(view.entity!, id, { tenantId });
      if (!record) {
        return sendProblem(c, 404, "NOT_FOUND", `${view.entity} with id '${id}' not found.`);
      }
      const readCheck = access.mayRead(view.entity!, actor, record);
      if (!readCheck.allowed) return sendProblem(c, 403, readCheck.code, readCheck.reason);
      const version = typeof record.version === "number" ? record.version : 1;
      const data = access.shown(view.entity!, actor, record);
      return c.json(screens.form(viewId, { id, data, version }, { ...viewerOf(actor), ...access.formFields(view.entity!, actor, record) }));
    });
  }

  app.get("/uidl", (c) => c.json({ documents: Object.keys(uidlDocs) }));

  app.get("/uidl/:docId", (c) => {
    const docId = c.req.param("docId");
    const doc = uidlDocs[docId];
    if (!doc) {
      if (screens) {
        const view = screens.view(docId);
        if (view?.kind === "dashboard") {
          // Beside the document that was asked for, under whatever prefix that was asked under.
          const asked = new URL(c.req.url).pathname;
          return c.redirect(`${asked.slice(0, asked.lastIndexOf("/uidl/"))}/screens/${encodeURIComponent(docId)}`, 307);
        }
      }
      const refused = UIDLGenerator.refusedDashboards(kir).find((item) => item.viewId === docId);
      if (refused) {
        return sendProblem(c, 404, refused.code, refused.message);
      }
      return sendProblem(c, 404, "NOT_FOUND", `UIDL document '${docId}' not found`);
    }
    return c.json(doc);
  });


  // ---------------------------------------------------------------------------
  // REST Collection Endpoints: /api/:entity
  // ---------------------------------------------------------------------------

  /** The read filter that a list for this caller is held to, or the refusal to list. */
  function listScope(c: Context<KerangkaHonoEnv>, entityName: string): { where?: unknown } | Response {
    const actor = getActorContext(c);
    const canRead = engine.canOperate(entityName, "read", actor);
    if (!canRead.allowed) {
      return sendProblem(c, 403, canRead.code ?? "PERMISSION_DENIED", listDenial(canRead));
    }
    const readScope = engine.authorizeRead(entityName, actor);
    if (!readScope.allowed) {
      return sendProblem(c, 403, readScope.code ?? "PERMISSION_DENIED", readScope.reason);
    }
    return { where: readScope.where };
  }

  app.get("/api/:entity", async (c) => {
    const entityParam = c.req.param("entity");
    const entityName = resolveEntityName(entityParam);
    if (!entityName) {
      return sendProblem(c, 404, "UNKNOWN_ENTITY", `Entity '${entityParam}' does not exist`);
    }

    const actor = getActorContext(c);
    const tenantId = getTenantId(c);

    const readScope = listScope(c, entityName);
    if (readScope instanceof Response) return readScope;

    const limit = pageNumber(c.req.query("limit"), "limit", 50);
    const sort = parseSortParam(c.req.query("sort"));
    const search = c.req.query("search")?.trim() || undefined;
    const requestedWhere = typedWhere(kir, engine, entityName, parseWhere(c.req.query("where")), actor);
    const combinedWhere = bothOf(readScope.where, requestedWhere);
    const cursor = pageCursor(c.req.query("cursor"));

    // A cursor carries the offset and echoes the sort contract it was minted under.
    const offset = pageNumber(cursor ? cursor.offset : c.req.query("offset"), "offset", 0);
    const effectiveSort = cursor?.sort ?? sort;

    const queryParams = c.req.query();
    const filter: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(queryParams)) {
      if (["limit", "offset", "sort", "cursor", "tenantId", "where", "search"].includes(k)) continue;
      filter[k] = v;
    }
    // A cursor is opaque to an honest client and plain JSON to any other, so its sort is checked too.
    assertQueryFields(engine, entityName, filter, effectiveSort, actor);

    const { items: records, total } = await listMatching(store, kir, entityName, {
      where: combinedWhere,
      actor,
      filter: typedFilter(kir, entityName, filter),
      sort: effectiveSort,
      search,
      unsearched: engine.hiddenFields(entityName, actor),
      tenantId,
      limit,
      offset,
    });

    c.header("X-Total-Count", String(total));

    const items = records.map((record) => access.shown(entityName, actor, record));
    const links = buildNextCursor({
      items,
      limit,
      total,
      offset,
      sort: effectiveSort,
      makeUrl: (cursorValue: string) => cursorValue,
    });

    return c.json({
      items,
      total,
      limit,
      offset,
      // Opaque cursor token; clients pass it back as ?cursor= on the next request.
      ...(links.next ? { nextCursor: links.next } : {}),
    });
  });

  app.post("/api/:entity", async (c) => {
    const entityParam = c.req.param("entity");
    const entityName = resolveEntityName(entityParam);
    if (!entityName) {
      return sendProblem(c, 404, "UNKNOWN_ENTITY", `Entity '${entityParam}' does not exist`);
    }
    const refused = refuseWrite(c, entityName, "create");
    if (refused) return refused;
    return onceForKey(c, "POST", async () => {
      const created = await createRecord(c, entityName, await readJsonBody(c));
      return created instanceof Response ? created : { status: 201, body: created };
    });
  });

  function madeKey(entityName: string): string | undefined {
    return engine.madeKey(entityName, crypto.randomUUID());
  }

  /** The store makes a key of a kind of its own, which is no value of a key that must be a UUID. */
  function uuidKey(entityName: string): string | undefined {
    const { key = "id", fields } = kir.entities[entityName]!;
    return fields[key]?.type === "uuid" ? madeKey(entityName) : undefined;
  }

  /** Stores a new record, with what its `create` action makes, and sends what that promised. */
  async function createRecord(
    c: Context<KerangkaHonoEnv>,
    entityName: string,
    body: Record<string, unknown>
  ): Promise<Record<string, unknown> | Response> {
    const tenantId = getTenantId(c);
    // Statements of a `create` action may read the key; otherwise the store makes it.
    const newKey = kir.entities[entityName]?.actions?.create ? madeKey(entityName) : uuidKey(entityName);
    const made = engine.newRecord(entityName, body, { actor: getActorContext(c), tenantId, newKey });
    if (!made.ok) return sendRefusal(c, made);
    const created = await storeRun(c, made.effects, (tx) =>
      tx.create<Record<string, unknown>>(entityName, made.record, writtenBy(c))
    );
    if (created instanceof Response) return created;
    await dispatchEvents(made.events as EngineEvent[], tenantId);
    await dispatchEffects(made.effects as EngineEffect[], String(created.id), tenantId);
    return access.changed(entityName, getActorContext(c), created);
  }

  // ---------------------------------------------------------------------------
  // Named Query Endpoint: /api/:entity/queries/:queryName
  // PLAN.md §8.4: named queries with filtering, sorting, and cursor pagination.
  // Registered before /:entity/:id so "queries" is never treated as an id.
  // ---------------------------------------------------------------------------

  app.get("/api/:entity/queries/:queryName", async (c) => {
    const entityParam = c.req.param("entity");
    const entityName = resolveEntityName(entityParam);
    if (!entityName) {
      return sendProblem(c, 404, "UNKNOWN_ENTITY", `Entity '${entityParam}' does not exist`);
    }
    const answer = await answerNamedQuery({
      kir,
      engine,
      store,
      entityName,
      queryName: c.req.param("queryName"),
      params: c.req.query(),
      actor: getActorContext(c),
      tenantId: getTenantId(c),
    });
    return answer.ok ? c.json(answer.body) : sendProblem(c, answer.status, answer.code, answer.detail);
  });

  // ---------------------------------------------------------------------------
  // REST Item Endpoints: /api/:entity/:id
  // ---------------------------------------------------------------------------

  app.get("/api/:entity/:id", async (c) => {
    const entityParam = c.req.param("entity");
    const id = c.req.param("id");
    const entityName = resolveEntityName(entityParam);
    if (!entityName) {
      return sendProblem(c, 404, "UNKNOWN_ENTITY", `Entity '${entityParam}' does not exist`);
    }
    const record = await readRecord(c, entityName, id);
    return record instanceof Response ? record : c.json(record);
  });

  /** The record, if this caller may read it. */
  async function readRecord(
    c: Context<KerangkaHonoEnv>,
    entityName: string,
    id: string
  ): Promise<Record<string, unknown> | Response> {
    const actor = getActorContext(c);

    // 1. Permission check; a conditional grant is decided once the record is loaded
    const canRead = engine.canOperate(entityName, "read", actor);
    if (!canRead.allowed && canRead.code !== NEEDS_RECORD) {
      return sendProblem(c, 403, canRead.code ?? "PERMISSION_DENIED", canRead.reason);
    }

    // 2. Authorize read
    const readScope = engine.authorizeRead(entityName, actor);
    if (!readScope.allowed) {
      return sendProblem(c, 403, readScope.code ?? "PERMISSION_DENIED", readScope.reason);
    }

    // 3. Never load another tenant's row just to decide whether to refuse it.
    const item = await store.get<Record<string, unknown>>(entityName, id, { tenantId: getTenantId(c) });
    if (!item) {
      return sendProblem(c, 404, "NOT_FOUND", `${entityName} with id '${id}' not found`);
    }

    // 4. Its conditions and the read filter are about the record (ADR-0040 §4)
    const decided = access.mayRead(entityName, actor, item);
    if (!decided.allowed) return sendProblem(c, 403, decided.code, decided.reason);
    return access.shown(entityName, actor, item);
  }

  app.on(["PUT", "PATCH"], "/api/:entity/:id", async (c) => {
    const entityParam = c.req.param("entity");
    const id = c.req.param("id");
    const method = c.req.method;
    const entityName = resolveEntityName(entityParam);
    if (!entityName) {
      return sendProblem(c, 404, "UNKNOWN_ENTITY", `Entity '${entityParam}' does not exist`);
    }
    const refused = refuseWrite(c, entityName, "update");
    if (refused) return refused;
    return onceForKey(c, method, async () => {
      const body = await readJsonBody(c);
      // Optimistic Concurrency version parsing
      const rawExpectedVersion = c.req.header("If-Match") || c.req.header("X-Expected-Version");
      const parsedVersion = rawExpectedVersion ? parseInt(rawExpectedVersion.replace(/"/g, ""), 10) : NaN;
      // A PATCH is a PUT of what it makes of the stored record (ADR-0070).
      const sent = method === "PATCH" ? (existing: Record<string, unknown>) => mergePatchWrite(existing, body) : body;
      const updated = await updateRecord(c, entityName, id, sent, Number.isNaN(parsedVersion) ? undefined : parsedVersion);
      return updated instanceof Response ? updated : { status: 200, body: updated };
    });
  });

  /**
   * Stores what `write` changes on the record as it is, or as it was at `expectedVersion`. A function
   * is given the stored record, once the caller may update it.
   */
  async function updateRecord(
    c: Context<KerangkaHonoEnv>,
    entityName: string,
    id: string,
    write: Record<string, unknown> | ((existing: Record<string, unknown>) => Record<string, unknown>),
    expectedVersion?: number
  ): Promise<Record<string, unknown> | Response> {
    const tenantId = getTenantId(c);
    const actor = getActorContext(c);
    return writes.run(entityName, id, tenantId, async () => {
      const existing = await store.get<Record<string, unknown>>(entityName, id, { tenantId });
      if (!existing) return sendProblem(c, 404, "NOT_FOUND", `${entityName} with id '${id}' not found`);

      // A conditional update grant is decided against the record as it stands, before the
      // change: "billing may update drafts" must not let billing update a sent invoice.
      const decided = engine.canOperate(entityName, "update", actor, existing);
      if (!decided.allowed) return sendProblem(c, 403, decided.code ?? "PERMISSION_DENIED", decided.reason);

      const sent = typeof write === "function" ? write(existing) : write;
      const change = engine.canChange(entityName, "update", existing, sent, actor);
      if (!change.allowed) return sendRefusal(c, change);

      const body = acceptWrite(c, entityName, sent, existing);
      if (body instanceof Response) return body;

      const merged = { ...existing, ...body };
      const { record: changed, errors } = engine.checked(entityName, merged);
      if (errors.length > 0) return sendProblem(c, 422, "INPUT_INVALID", "Updated record fails validation", errors);

      const computed = scopeRecord(c, entityName, changed);
      if (computed instanceof Response) return computed;

      try {
        const updated = await store.update<Record<string, unknown>>(entityName, id, computed, {
          ...writtenBy(c),
          expectedVersion: expectedVersion ?? versionRead(existing),
        });
        return access.changed(entityName, actor, updated);
      } catch (err: unknown) {
        // The version the caller named is not the record's, and reading it again changes nothing.
        if (err instanceof VersionConflictError && expectedVersion !== undefined) {
          return sendProblem(c, 409, "VERSION_CONFLICT", err.message);
        }
        throw err;
      }
    });
  }

  app.delete("/api/:entity/:id", async (c) => {
    const entityParam = c.req.param("entity");
    const id = c.req.param("id");
    const entityName = resolveEntityName(entityParam);
    if (!entityName) {
      return sendProblem(c, 404, "UNKNOWN_ENTITY", `Entity '${entityParam}' does not exist`);
    }
    const refused =
      refuseWrite(c, entityName, "delete") ?? (await deleteRecord(c, entityName, id, c.req.query("soft") === "true"));
    return refused ?? c.body(null, 204);
  });

  /** Deletes the record, or answers why not. */
  async function deleteRecord(
    c: Context<KerangkaHonoEnv>,
    entityName: string,
    id: string,
    soft = false
  ): Promise<Response | null> {
    const tenantId = getTenantId(c);
    const actor = getActorContext(c);
    const missing = () => sendProblem(c, 404, "NOT_FOUND", `${entityName} with id '${id}' not found`);

    const conditional = engine.canOperate(entityName, "delete", actor).code === NEEDS_RECORD;
    return writes.run(entityName, id, tenantId, async () => {
      let expectedVersion: number | undefined;
      if (conditional || kir.entities[entityName]?.actions?.delete) {
        const existing = await store.get<Record<string, unknown>>(entityName, id, { tenantId });
        if (!existing) return missing();
        const decided = engine.canOperate(entityName, "delete", actor, existing);
        if (!decided.allowed) return sendProblem(c, 403, decided.code ?? "PERMISSION_DENIED", decided.reason);
        const change = engine.canChange(entityName, "delete", existing, {}, actor);
        if (!change.allowed) return sendRefusal(c, change);
        expectedVersion = versionRead(existing);
      }

      const deleted = await store.delete(entityName, id, { ...writtenBy(c), soft, expectedVersion });
      return deleted ? null : missing();
    });
  }

  // ---------------------------------------------------------------------------
  // Shared action/transition response pipeline
  // ---------------------------------------------------------------------------

  /** One change at a time for each record, decided on the record as it is then. */
  const writes = new RecordWrites();

  interface EngineEffect {
    type: string;
    extension?: string;
    input?: unknown;
    recipient?: string;
    template?: string;
    params?: Record<string, unknown>;
    action?: string;
    at?: string;
    payload?: Record<string, unknown>;
    target?: string;
    [key: string]: unknown;
  }

  interface EngineEvent {
    type: string;
    data: unknown;
    id: string;
    source: string;
    time?: string;
  }

  async function dispatchEffects(
    effects: EngineEffect[] | undefined,
    id: string,
    tenantId: string | undefined
  ): Promise<void> {
    if (!effects || effects.length === 0) return;
    for (const effect of effects) {
      if (effect.type === "call" && connectors) {
        const extension = effect.extension ?? "";
        const extDef = kir.extensions?.[extension] as Record<string, unknown> | undefined;
        const targetConnector: string = (extDef?.connector as string) || extension;
        const canHandle = typeof connectors.has === "function" ? connectors.has(targetConnector) : true;
        if (canHandle) {
          try {
            await connectors.call({
              connector: targetConnector,
              operation: (extDef?.operation as string) || "call",
              payload: {
                ...(extDef || {}),
                input: effect.input,
                ...(typeof effect.input === "object" ? effect.input : {}),
              },
              tenantId,
            });
          } catch {
            // Ignore or log unhandled external connector calls
          }
        }
      } else if (effect.type === "notify" && connectors) {
        const canEmail = typeof connectors.has === "function" ? connectors.has("email") : true;
        if (canEmail) {
          await connectors.call({
            connector: "email",
            operation: "send",
            payload: {
              to: effect.recipient ?? "",
              template: effect.template ?? "",
              params: effect.params,
            },
            tenantId,
          });
        }
      } else if (effect.type === "timer") {
        try {
          await scheduler.scheduleAt(effect.action ?? "", effect.at ?? "", effect.payload ?? {}, {
            target: effect.target || id,
            action: effect.action ?? "",
            tenantId,
          });
        } catch {
          // Ignore
        }
      } else if (effect.type === "cancel-timer") {
        try {
          if (scheduler.cancelByTarget) {
            await scheduler.cancelByTarget(effect.target || id, effect.action ?? "", tenantId);
          }
        } catch {
          // Ignore
        }
      }
    }
  }

  async function dispatchEvents(
    events: EngineEvent[] | undefined,
    tenantId: string | undefined
  ): Promise<void> {
    if (!bus || !events || events.length === 0) return;
    for (const ev of events) {
      await bus.publish(ev.type, ev.data, {
        id: ev.id,
        source: ev.source,
        tenantId,
        timestamp: ev.time,
      });
    }
  }

  /**
   * Runs an action or a transition on the record as it is, stores what it makes of it, and sends
   * what it promised. Returns what the answer to this caller holds of it.
   */
  async function changeRecord(
    c: Context<KerangkaHonoEnv>,
    entityName: string,
    id: string,
    kind: "action" | "transition",
    name: string,
    input: Record<string, unknown>
  ): Promise<Pick<ExecutionResult, "trace"> & { record: Record<string, unknown>; events?: unknown } | Response> {
    const tenantId = getTenantId(c);
    const actor = getActorContext(c);

    const change = await writes.run(entityName, id, tenantId, async () => {
      const existing = await store.get<Record<string, unknown>>(entityName, id, { tenantId });
      if (!existing) return sendProblem(c, 404, "NOT_FOUND", `${entityName} with id '${id}' not found`);

      const deletes = kind === "action" && engine.deletesRecord(entityName, name);

      // Permission and guard check
      const can = engine.can(entityName, name, existing, input, actor);
      if (!can.allowed) {
        const status =
          can.code === "PERMISSION_DENIED" || can.code === "FORBIDDEN"
            ? 403
            : can.code === "INVALID_STATE_TRANSITION" && kind === "transition"
            ? 409
            : can.code === "GUARD_UNSUPPORTED"
            ? 501
            : 422;
        return sendProblem(c, status, can.code ?? "GUARD_FAILED", can.reason);
      }

      const result =
        kind === "action"
          ? engine.run(entityName, name, existing, input, actor)
          : engine.transition(entityName, existing, name, actor);
      if (!result.ok) {
        const status = result.error === "INVALID_STATE_TRANSITION" && kind === "transition" ? 409 : 422;
        const code = result.error ?? (kind === "action" ? "ACTION_FAILED" : "TRANSITION_FAILED");
        return sendProblem(c, status, code, result.message ?? result.error);
      }
      if (!result.record) return { result, record: existing };

      // Persist mutation
      const scoped = scopeRecord(c, entityName, result.record);
      if (scoped instanceof Response) return scoped;
      const options = { ...writtenBy(c), expectedVersion: versionRead(existing) };
      const record = await storeRun(c, result.effects, async (tx) => {
        if (!deletes) return tx.update<Record<string, unknown>>(entityName, id, scoped, options);
        await tx.delete(entityName, id, options);
        return existing;
      });
      return record instanceof Response ? record : { result, record };
    });
    if (change instanceof Response) return change;

    await dispatchEvents(change.result.events as EngineEvent[] | undefined, tenantId);
    await dispatchEffects(change.result.effects as EngineEffect[] | undefined, id, tenantId);
    const { record, result } = change;
    return {
      record: access.changed(entityName, actor, record),
      trace: result.trace,
      events: access.emitted(entityName, actor, record, result.events),
    };
  }

  /** Answers a request for an action or a transition, once for each `Idempotency-Key`. */
  function answerChange(
    c: Context<KerangkaHonoEnv>,
    entityName: string,
    id: string,
    kind: "action" | "transition",
    name: string
  ): Promise<Response> {
    return onceForKey(c, "POST", async () => {
      const input = kind === "action" ? await readJsonBody(c) : {};
      const change = await changeRecord(c, entityName, id, kind, name, input);
      if (change instanceof Response) return change;
      return { status: 200, body: { ok: true, ...change } };
    });
  }

  // ---------------------------------------------------------------------------
  // Action Endpoints: /api/:entity/:id/actions/:actionName
  // ---------------------------------------------------------------------------

  app.post("/api/:entity/:id/actions/:actionName", async (c) => {
    const entityParam = c.req.param("entity");
    const actionName = c.req.param("actionName");

    const entityName = resolveEntityName(entityParam);
    if (!entityName) {
      return sendProblem(c, 404, "UNKNOWN_ENTITY", `Entity '${entityParam}' does not exist`);
    }
    const unscoped = refuseUnscopedWrite(c, entityName);
    if (unscoped) return unscoped;

    if (!kir.entities[entityName]?.actions?.[actionName]) {
      return sendProblem(c, 404, "UNKNOWN_ACTION", `Action '${actionName}' not defined on entity '${entityName}'`);
    }
    return answerChange(c, entityName, c.req.param("id"), "action", actionName);
  });

  // ---------------------------------------------------------------------------
  // Workflow Transition Endpoints: /api/:entity/:id/transitions/:transitionName
  // ---------------------------------------------------------------------------

  app.post("/api/:entity/:id/transitions/:transitionName", async (c) => {
    const entityParam = c.req.param("entity");
    const transitionName = c.req.param("transitionName");

    const entityName = resolveEntityName(entityParam);
    if (!entityName) {
      return sendProblem(c, 404, "UNKNOWN_ENTITY", `Entity '${entityParam}' does not exist`);
    }
    const unscoped = refuseUnscopedWrite(c, entityName);
    if (unscoped) return unscoped;

    if (!kir.entities[entityName]?.workflow?.transitions?.[transitionName]) {
      return sendProblem(
        c,
        404,
        "UNKNOWN_TRANSITION",
        `Transition '${transitionName}' not defined on entity '${entityName}'`
      );
    }
    return answerChange(c, entityName, c.req.param("id"), "transition", transitionName);
  });

  // An entity path answers 405 to a method it has no route for. Said where nothing else matched, so
  // that a route a host adds to this app still comes first.
  app.notFound((c) => {
    const [, root, entityParam = "", ...rest] = c.req.path.split("/");
    const allowed = root === "api" && resolveEntityName(entityParam) ? allowedMethods(rest) : undefined;
    if (!allowed || allowed.includes(c.req.method)) return c.text("404 Not Found", 404);
    c.header("Allow", allowed.join(", "));
    return sendProblem(c, 405, "METHOD_NOT_ALLOWED", `${c.req.path} answers ${allowed.join(", ")}, not ${c.req.method}.`);
  });

  const rawRequest = app.request.bind(app);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app.request = (input: any, init?: any, ...rest: any[]) => {
    if (init && typeof init === "object" && !("headers" in init)) {
      const headers: Record<string, string> = {};
      const newInit: any = { ...init };
      for (const [k, v] of Object.entries(init)) {
        if (
          typeof v === "string" &&
          (k.startsWith("X-") ||
            k.startsWith("x-") ||
            k.toLowerCase() === "content-type" ||
            k.toLowerCase() === "authorization")
        ) {
          headers[k] = v;
        }
      }
      if (Object.keys(headers).length > 0) {
        newInit.headers = headers;
        return rawRequest(input, newInit, ...rest);
      }
    }
    return rawRequest(input, init, ...rest);
  };

  return app;
}
