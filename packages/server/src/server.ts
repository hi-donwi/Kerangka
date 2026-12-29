/**
 * Kerangka Zero-Config Development & API Server
 * Specification Version: 0.2
 * Status: Draft
 * License: Apache-2.0
 */

import { randomUUID } from "node:crypto";
import * as http from "node:http";
import { URL } from "node:url";
import {
  KIRDocument,
  generateOpenAPI,
  generateGraphQL,
  generateMcpTools,
  generateUIDL,
  McpToolDefinition,
  McpToolTarget,
  mcpActionInput,
  mcpToolTargets,
  UIDLDocument,
  declaredStoreRules,
  normalizeBasePath,
  withinBasePath,
} from "@kerangka/compiler";
import {
  StorePort,
  MemoryStore,
  RecordWrites,
  ReferenceConstraintError,
  UniqueConstraintError,
  DecimalPrecisionError,
  UnknownFieldError,
  VersionConflictError,
  versionRead,
  ConnectorsPort,
  DefaultConnectors,
  SchedulerPort,
  StoreScheduler,
  ScheduledJob,
} from "@kerangka/ports";
import { CloudEvent, DecisionError, Effect, Engine, type ActorContext, type ExecutionResult, type NewRecordDecision } from "@kerangka/engine-ts";
import {
  answerNamedQuery,
  assertQueryFields,
  parseWhere,
  typedFilter,
  typedWhere,
  parseSortParam,
  BadRequestError,
  beginIdempotent,
  bothOf,
  completeIdempotent,
  computeRequestFingerprint,
  DEFAULT_MAX_BODY_BYTES,
  listDenial,
  listMatching,
  MemoryIdempotencyStore,
  mergePatchWrite,
  pageNumber,
  payloadTooLarge,
  RecordAccess,
  scopedIdempotencyKey,
  type IdempotencyStore,
  createApiPage,
} from "@kerangka/adapter-hono";
import { RecipeProjector, type KpiResult, type Viewer } from "@kerangka/uidl-projector";
import { APP_CONTENT_SECURITY_POLICY, DEFAULT_APP_DIR, readAppAsset, readAppPage } from "./app-page.js";
import { describePlayground, renderPlayground } from "./playground.js";
import { ModelPolicies } from "./model-policies.js";
import { ModelSchedules } from "./model-schedules.js";
import { SchedulerRunner } from "./scheduler-runner.js";
import { SessionStoreLike } from "./session-store.js";
import type { HostEffectEntry, OutboxEntry } from "./session-store.js";
import {
  matchRoute,
  unavailableFor,
  OPERATIONAL_ROUTES,
  withOperationalRoutes,
  type OperationalRoute,
  type OperationalContext
} from "./operational-openapi.js";

export interface ServerOptions {
  /** Default: 3000. With 0 the system picks a free one, which `port` of the server says once it has started. */
  port?: number;
  host?: string;
  store?: StorePort;
  connectors?: ConnectorsPort;
  /**
   * A sidecar session to record effects this deployment could not deliver into.
   *
   * Separate from `store` on purpose. `StorePort` persists aggregates — it is the database
   * adapter boundary of ADR-0017 and knows nothing about an outbox, a queue, or a host. The
   * sidecar already has that machinery in `SessionStoreLike`, including `ack`/`nack` and a
   * durable implementation, so the HTTP path borrows it rather than growing a second one.
   *
   * Without it the server still works and still reports `effectsFailed` in the response; the
   * failures are simply not queued, so a restart loses them.
   */
  session?: SessionStoreLike;
  scheduler?: SchedulerPort;
  /**
   * Run what is due: the timers of the model, its `schedules` and what its `policies` set off. Off by
   * default, for a host that does so elsewhere. Several servers on one store share the work (ADR-0059).
   */
  enableSchedulerRunner?: boolean;
  /**
   * Have the `policies` of the model react to the events of this server. Each reaction is a job for
   * the scheduler. Default: `enableSchedulerRunner`. Set it to `true` on a server that leaves the
   * jobs to another one with the same store, and to `false` where the host reacts to the events itself.
   */
  enablePolicies?: boolean;
  runnerPollIntervalMs?: number;
  quiet?: boolean;
  /**
   * Where the answers to requests with an `Idempotency-Key` are kept, so a retry is given the
   * same one. Default: this process's memory. Several servers behind one address share a store.
   */
  idempotencyStore?: IdempotencyStore;
  /** The largest request body read, in bytes. Default: 1 MiB. */
  maxBodyBytes?: number;
  /**
   * The actor a request acts as when it carries none (`X-Actor-*` headers, MCP `roles`).
   *
   * For a local playground only: `kerangka dev` sets it so the page can drive guarded actions
   * without a login. A deployed server leaves it unset, and a request with no actor holds no
   * role. It used to be implicit — every anonymous action ran as `admin` and `billing`, or as
   * whatever roles its body named.
   */
  devActor?: ActorContext;
  /**
   * Serve the built app page at `/app`: the model's screens, rendered and working. Off by
   * default. `kerangka dev` turns it on. The page signs no one in, so it suits a server that
   * has a `devActor`.
   */
  appPage?: boolean;
  /** Serve the API reference page of `/openapi.json` at `/docs` (ADR-0071). Default: true. */
  apiPage?: boolean;
  /** Where the built app page is read from. Default: the copy shipped with this package. */
  appPageDir?: string;
  /**
   * A path prefix, such as `/v1`, that everything is served under. A request outside of it is
   * answered 404 (ADR-0074). Default: none.
   */
  basePath?: string;
  /**
   * What the playground page tells a reader to type to open Studio, e.g.
   * `npx kerangka studio model.kerangka.json`. `kerangka dev` sets it because it knows the file;
   * a host that embeds the server without one gets a generic command with a placeholder.
   */
  studioCommand?: string;
  /**
   * Set when Studio was started next to this server (`kerangka dev --studio`). The page then
   * says where it listens instead of how to start it. `address` must not carry the launch
   * token: the page is served over HTTP, and the token belongs to the terminal only.
   */
  studioHost?: { address: string; writable: boolean };
}

/**
 * An effect a run asked for and the host could not deliver.
 *
 * `index` lines the failure up with the run's effect list, so a caller holding a trace can
 * say which effect it was. It is the effect's position, not a durable id: the sidecar mints
 * durable ids in the session store, and this transport has no such store.
 */
export interface FailedEffect {
  index: number;
  type: Effect["type"];
  /** The connector, action, or timer target the effect was aimed at. */
  target?: string;
  code: "EFFECT_NOT_APPLIED" | "EFFECT_UNHANDLED";
}

/**
 * A failure and the effect behind it.
 *
 * The response carries only the `FailedEffect` half, because the contract declares four
 * fields and `additionalProperties: false`. The effect is what gets queued when a session
 * store is configured, so a host can drain and retry the real thing rather than a
 * description of it.
 */
/**
 * What `openDelivery` queued, so `settleDelivery` can find the entries again.
 *
 * The entries, not the ids, because the caller should not have to reconstruct which entry
 * belongs to which effect — the store already paired them.
 */
interface DeliveryReceipt {
  events: OutboxEntry[];
  effects: HostEffectEntry[];
}

interface UndeliveredEffect extends FailedEffect {
  effect: Effect;
}

/** The client-facing half, with the effect stripped. */
const reportable = ({ index, type, target, code }: UndeliveredEffect): FailedEffect => ({
  index,
  type,
  target,
  code
});

/**
 * One committed mutation to an entity, pushed over a change stream.
 *
 * Deliberately a *change notification*, not the new record: a subscribed list re-queries on the
 * event rather than patching itself from the payload, so it stays correct under filtering,
 * sorting and pagination it cannot see. `version` is the record's optimistic-concurrency token
 * when the store keeps one, so a client can skip a refresh it already has.
 */
export interface ChangeEvent {
  entity: string;
  operation: "create" | "update" | "delete" | "action";
  id: string;
  version?: number;
  /** Present when `operation` is `"action"`: the action or transition that ran. */
  action?: string;
  /** ISO-8601 commit time. */
  at: string;
}

/** One open `text/event-stream` connection following an entity. */
interface ChangeSubscriber {
  res: http.ServerResponse;
  /** When set, the subscriber only receives changes committed under the same tenant. */
  tenantId?: string;
  /** Who follows: a change to a record this actor may not read is not told to it. */
  actor?: ActorContext;
}

/** What a request that changed something is answered with, and a retry of it is given again. */
interface Answer {
  status: number;
  /** Absent for an answer with no content. */
  body?: unknown;
}

/**
 * Whom a screen is projected for: the actor's roles, which filter its navigation (ADR-0052).
 * A request with no actor sees only the entries shown to every role.
 */
function viewerOf(actor: ActorContext | undefined): Viewer {
  return { roles: Array.isArray(actor?.roles) ? actor.roles : [] };
}

/**
 * What a tool result says of the effects of a run that did not go out. The record is written and
 * that is not in doubt; a result that says only "successfully" would hide the rest.
 */
function notDelivered(failed: readonly UndeliveredEffect[]): string {
  if (failed.length === 0) return "";
  return `\nNot delivered: ${failed.map((f) => `${f.type}${f.target ? ` to ${f.target}` : ""} (${f.code})`).join(", ")}`;
}

function wantsEventStream(req: http.IncomingMessage): boolean {
  const accept = req.headers.accept;
  return typeof accept === "string" && accept.includes("text/event-stream");
}

/**
 * The arguments of a tool call without those that once said who is calling. The request says that.
 * `actorId` and `roles` stay where the model itself has a field or an input of the name.
 */
function withoutIdentity(args: Record<string, unknown>, own: object): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(args).filter(([name]) => name !== "tenantId" && ((name !== "actorId" && name !== "roles") || Object.hasOwn(own, name)))
  );
}

/** Why a request was not carried out, in words its caller may read. */
class RefusedError extends Error {}

/** A record that would be stored outside the tenant of who makes it, or in none. */
class OutsideTenantError extends RefusedError {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

/** Whether an error is about what was asked for. Any other may hold a path, or a fragment of SQL. */
function isRefusal(err: unknown): err is Error {
  return [
    RefusedError,
    BadRequestError,
    DecimalPrecisionError,
    DecisionError,
    ReferenceConstraintError,
    UniqueConstraintError,
    UnknownFieldError,
    VersionConflictError,
  ].some((type) => err instanceof type);
}

/** What the route of an entity path answers, `parts` being what follows `/api/`. */
function allowedMethods(parts: string[]): string[] | undefined {
  if (parts.length === 1) return ["GET", "POST"];
  if (parts.length === 2) return ["GET", "PUT", "PATCH", "DELETE"];
  if (parts.length === 3 && parts[1] === "queries") return ["GET"];
  if (parts.length === 4 && parts[2] === "actions") return ["POST"];
  return undefined;
}

/** What a guard says when it is not the time for an operation. For a timer that is an answer, not a fault. */
const NOT_NOW: readonly (string | undefined)[] = ["GUARD_FAILED", "INVALID_STATE_TRANSITION"];

/** What is wrong with a record that is refused, field by field where the engine says so. */
function detailOf({ reason, errors }: Extract<NewRecordDecision, { ok: false }>): string {
  return errors.map((e) => `${e.field ?? ""} ${e.message}`.trim()).join("; ") || reason;
}

/** Why a run says that it is not the time for it. Any other refusal is thrown. */
function refusalOf({ code, message }: { code?: string; message?: string }): string {
  const why = message ?? code ?? "It failed.";
  if (!NOT_NOW.includes(code)) throw new RefusedError(why);
  return why;
}

export class KerangkaServer {
  readonly kir: KIRDocument;
  port: number;
  readonly host: string;
  /** `ServerOptions.basePath` as it is written into a path: `/v1`, or `""`. */
  readonly basePath: string;
  readonly store: StorePort;
  readonly connectors: ConnectorsPort;
  readonly scheduler: SchedulerPort;
  /** Optional: where undelivered effects are queued for a host to drain. */
  readonly session: SessionStoreLike | null;
  readonly runner: SchedulerRunner;
  readonly engine: Engine;
  private readonly access: RecordAccess;
  openApiSpec: Record<string, unknown>;
  readonly graphqlSchema: string;
  readonly mcpTools: McpToolDefinition[];
  private readonly toolTargets: ReadonlyMap<string, McpToolTarget>;
  readonly uidlDocs: Record<string, UIDLDocument>;
  /** List and form screens compiled per request through UIDL recipes (ADR-0045). */
  readonly screens: RecipeProjector;

  private readonly schedules: ModelSchedules;
  private readonly policies: ModelPolicies;
  /** Whether the policies react here. Undefined where the host did not say, and runs nothing that is due either. */
  private readonly enablePolicies: boolean | undefined;
  private httpServer: http.Server | null = null;
  private quiet: boolean;
  private enableSchedulerRunner: boolean;
  private readonly idempotencyStore: IdempotencyStore;
  /** One change at a time for each record, decided on the record as it is then. */
  private readonly writes = new RecordWrites();
  private readonly maxBodyBytes: number;
  /** The body of a request being served, which is read once and asked for twice. */
  private readonly bodies = new WeakMap<http.IncomingMessage, Promise<unknown>>();

  /**
   * Live change subscribers, keyed by lower-cased entity name; each entry is one open
   * `text/event-stream`. A host follows a collection without polling, and the server pushes a
   * `ChangeEvent` after every committed mutation. Empty sets are deleted so a disconnected
   * client leaves nothing behind.
   */
  private changeStreams = new Map<string, Set<ChangeSubscriber>>();

  /** See `ServerOptions.devActor`. */
  private readonly devActor?: ActorContext;

  /** The built app page's directory, when `ServerOptions.appPage` asked for it. */
  private readonly appDir?: string;

  /** See `ServerOptions.apiPage`. */
  private readonly apiPageEnabled: boolean;

  /** The reference page of `openApiSpec`, made when first asked for. */
  private apiPage?: { of: unknown; render: ReturnType<typeof createApiPage> };

  /** See `ServerOptions.studioCommand`. */
  private readonly studioCommand?: string;

  /** See `ServerOptions.studioHost`. */
  private readonly studioHost?: { address: string; writable: boolean };


  constructor(kir: KIRDocument, options: ServerOptions = {}) {
    this.kir = kir;
    this.port = options.port ?? 3000;
    this.host = options.host || "localhost";
    this.basePath = normalizeBasePath(options.basePath);
    this.quiet = options.quiet ?? false;
    this.idempotencyStore = options.idempotencyStore ?? new MemoryIdempotencyStore();
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.enableSchedulerRunner = options.enableSchedulerRunner ?? false;
    this.store = options.store || new MemoryStore(undefined, declaredStoreRules(kir));
    this.connectors = options.connectors || new DefaultConnectors();
    this.scheduler = options.scheduler || new StoreScheduler(this.store);
    this.session = options.session ?? null;
    this.devActor = options.devActor;
    this.studioCommand = options.studioCommand;
    this.appDir = options.appPage ? (options.appPageDir ?? DEFAULT_APP_DIR) : undefined;
    this.studioHost = options.studioHost;
    this.apiPageEnabled = options.apiPage !== false;
    this.engine = new Engine(kir);
    this.access = new RecordAccess(kir, this.engine);

    this.schedules = new ModelSchedules(kir, this.engine, this.store, this.scheduler, (message) => this.warn(message));
    this.policies = new ModelPolicies(kir, this.engine, this.scheduler, (message) => this.warn(message));
    this.enablePolicies = options.enablePolicies ?? (this.enableSchedulerRunner || undefined);
    this.runner = new SchedulerRunner({
      scheduler: this.scheduler,
      plan: (now) => this.schedules.plan(now),
      executeJob: (job, now) => this.executeScheduledJob(job, now),
      pollIntervalMs: options.runnerPollIntervalMs ?? 1000,
      onError: (err, job) => {
        if (!this.quiet) {
          console.warn(`[kerangka] Failed executing scheduled job '${job.id}' (${job.name}):`, err);
        }
      },
      onPollError: (err) => {
        if (!this.quiet) console.warn("[kerangka] Failed reading the due jobs:", err);
      },
    });

    this.openApiSpec = this.describeApi();
    this.graphqlSchema = generateGraphQL(kir);
    this.mcpTools = generateMcpTools(kir);
    this.toolTargets = mcpToolTargets(kir);
    this.uidlDocs = generateUIDL(kir);
    this.screens = new RecipeProjector(kir);
  }

  private describeApi(): Record<string, unknown> {
    return withOperationalRoutes(
      generateOpenAPI(this.kir, { serverUrl: this.basePath || `http://${this.host}:${this.port}` }),
      this.session !== null
    );
  }

  private warn(message: string, ...details: unknown[]): void {
    if (!this.quiet) console.warn(`[kerangka] ${message}`, ...details);
  }

  async start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.httpServer = http.createServer(async (req, res) => {
        try {
          await this.handleRequest(req, res);
        } catch (err: unknown) {
          // A store that enforces references says so with a typed error: that is the caller's
          // request (a reference to nothing, a record still in use), not a fault of the server.
          if (err instanceof ReferenceConstraintError) {
            if (err.kind === "in-use") {
              this.sendProblem(res, 409, "Reference In Use", err.message, "REFERENCE_IN_USE");
            } else {
              this.sendProblem(res, 422, "Reference Not Found", err.message, "REFERENCE_NOT_FOUND");
            }
            return;
          }
          if (err instanceof UniqueConstraintError) {
            this.sendProblem(res, 409, "Not Unique", err.message, "NOT_UNIQUE", [
              { field: err.field, code: "NOT_UNIQUE", message: err.message },
            ]);
            return;
          }
          if (err instanceof BadRequestError) {
            this.sendProblem(res, err.status, err.status === 413 ? "Payload Too Large" : "Bad Request", err.message, err.code);
            return;
          }
          if (err instanceof OutsideTenantError) {
            this.sendProblem(res, 403, "Forbidden", err.message, err.code);
            return;
          }
          if (err instanceof UnknownFieldError) {
            this.sendProblem(res, 400, "Bad Request", err.message, err.code);
            return;
          }
          if (err instanceof VersionConflictError) {
            this.sendProblem(res, 409, "Version Conflict", err.message, err.code);
            return;
          }
          if (err instanceof DecimalPrecisionError) {
            this.sendProblem(res, 422, "Unprocessable Entity", err.message, err.code, [
              { field: err.field, code: err.code, message: err.message },
            ]);
            return;
          }
          if (err instanceof DecisionError) {
            this.sendProblem(res, 422, "Unprocessable Entity", err.message, err.code);
            return;
          }
          // Its message may hold a connection string, a path, or a fragment of SQL. The operator
          // is told; the caller is not.
          if (!this.quiet) console.error(`[ERROR] ${req.method} ${req.url?.split("?")[0]}:`, err);
          if (res.headersSent) {
            res.end();
            return;
          }
          this.sendProblem(res, 500, "Internal Server Error", "The request could not be completed.", "INTERNAL_ERROR");
        }
      });

      const server = this.httpServer;
      server.once("error", reject);
      server.listen(this.port, this.host, () => {
        server.off("error", reject);
        const address = server.address();
        if (this.port === 0 && address !== null && typeof address === "object") {
          this.port = address.port;
          this.openApiSpec = this.describeApi();
        }
        if (this.enableSchedulerRunner) {
          this.runner.start();
        } else if (Object.keys(this.kir.schedules ?? {}).length > 0) {
          this.warn("The model has schedules, and this server does not run them. Set enableSchedulerRunner to have it do so.");
        }
        if (this.enablePolicies === undefined && Object.keys(this.kir.policies ?? {}).length > 0) {
          this.warn(
            "The model has policies, and nothing reacts to the events of this server. Set enableSchedulerRunner to have it do so, or enablePolicies to say who does."
          );
        }
        if (!this.quiet) {
          const root = `http://${this.host}:${this.port}${this.basePath}`;
          console.log(`Kerangka Dev Server running at ${root}`);
          if (this.appDir) console.log(`- App: ${root}/app`);
          console.log(`- Playground: ${root}/`);
          if (this.apiPageEnabled) console.log(`- API reference: ${root}/docs`);
          console.log(`- OpenAPI Spec: ${root}/openapi.json`);
          console.log(`- GraphQL SDL: ${root}/schema.graphql`);
          console.log(`- MCP Tools: ${root}/api/mcp/tools`);
        }
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    this.runner.stop();
    // End every change stream first: an open keep-alive response would otherwise hold the
    // server open past `close`.
    for (const subscribers of this.changeStreams.values()) {
      for (const subscriber of subscribers) {
        if (!subscriber.res.writableEnded) subscriber.res.end();
      }
    }
    this.changeStreams.clear();
    return new Promise((resolve, reject) => {
      if (!this.httpServer) return resolve();
      this.httpServer.close((err) => {
        if (err) return reject(err);
        this.httpServer = null;
        resolve();
      });
    });
  }

  async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url || "/", `http://${this.host}:${this.port}`);
    // Routes are matched without the prefix. `url` keeps the path as it was asked for.
    const pathname = withinBasePath(this.basePath, url.pathname);
    const method = req.method?.toUpperCase() || "GET";

    // Set CORS headers
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, Idempotency-Key, X-Tenant-Id, X-Actor-Id, X-Actor-Roles, X-Expected-Version, If-Match"
    );

    if (pathname === undefined) {
      this.sendProblem(res, 404, "Not Found", `Route '${url.pathname}' not found.`, "NOT_FOUND");
      return;
    }

    if (method === "OPTIONS") {
      res.statusCode = 204;
      res.end();
      return;
    }

    // Everything this server serves that the model does not describe, matched against the
    // one table that also says which of them belong in the document. See
    // `operational-openapi.ts`: a route cannot be served without being declared, and a route
    // excluded from the document carries the reason it is excluded.
    const operational = matchRoute(pathname, method, this.session !== null);
    if (operational) {
      await this.serveOperationalRoute(operational.route, operational.params, req, res, url);
      return;
    }

    // A route that needs a session, asked for by a client that guessed the path. The table
    // says which one it is; the answer says how to fix it.
    if (!this.session) {
      const unavailable = OPERATIONAL_ROUTES.find(
        (route) =>
          route.session === "required" && route.method === method && route.pattern.test(pathname)
      );
      if (unavailable) {
        const { code, detail } = unavailableFor(unavailable);
        this.sendProblem(res, 501, "Not Implemented", detail, code);
        return;
      }
    }

    // REST API routes (/api/{entity}...)
    if (pathname.startsWith("/api/")) {
      await this.handleRestApi(req, res, pathname, method, url);
      return;
    }

    this.sendProblem(res, 404, "Not Found", `Route '${pathname}' not found.`, "NOT_FOUND");
  }

  private async handleRestApi(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    method: string,
    url: URL
  ): Promise<void> {
    const parts = pathname.replace(/^\/api\//, "").split("/").filter(Boolean);
    if (parts.length === 0) {
      this.sendProblem(res, 404, "Not Found", "Missing entity in API route.", "NOT_FOUND");
      return;
    }

    const entityParam = parts[0] || "";
    const entityName = Object.keys(this.kir.entities || {}).find(
      (k) => k.toLowerCase() === entityParam.toLowerCase()
    );

    if (!entityName) {
      this.sendProblem(res, 404, "Entity Not Found", `Entity '${entityParam}' does not exist.`, "UNKNOWN_ENTITY");
      return;
    }

    const tenantId = this.tenantOf(req, url);
    const actor = this.actorOf(req, url);

    // A read that names no tenant is refused by its read scope. A write has none, and without a
    // tenant to narrow by it would reach every tenant's records.
    if (method !== "GET" && !tenantId && this.engine.isTenantScoped(entityName)) {
      const detail = `'${entityName}' is tenant-scoped and the request established no tenant.`;
      this.sendProblem(res, 403, "Forbidden", detail, "TENANT_REQUIRED");
      return;
    }

    const serve = () => this.serveEntity(req, res, url, method, { entityName, parts, tenantId, actor });
    const givenKey = req.headers["idempotency-key"];
    if (typeof givenKey !== "string" || !givenKey || !["POST", "PUT", "PATCH", "DELETE"].includes(method)) {
      const answer = await serve();
      if (answer) this.sendAnswer(res, answer);
      return;
    }

    const key = await scopedIdempotencyKey(this.kir.app, actor, givenKey);
    const body = method === "DELETE" ? null : await this.readJsonObject(req);
    const claim = await beginIdempotent(
      this.idempotencyStore,
      key,
      await computeRequestFingerprint(method, `${url.pathname}${url.search}`, body)
    );
    if (claim.kind === "replay") {
      res.setHeader("X-Cache-Lookup", "HIT");
      res.setHeader("X-Idempotent-Replayed", "true");
      this.sendAnswer(res, claim.res);
      return;
    }
    if (claim.kind === "conflict") {
      const detail = "Idempotency-Key was already used with a different request payload";
      this.sendProblem(res, 422, "Idempotency Conflict", detail, "IDEMPOTENCY_CONFLICT");
      return;
    }
    if (claim.kind === "in-flight") {
      const detail = "A request with this Idempotency-Key is still being processed; retry after it completes";
      this.sendProblem(res, 409, "Request In Progress", detail, "IDEMPOTENCY_IN_PROGRESS");
      return;
    }

    let answer: Answer | undefined;
    try {
      answer = await serve();
      // Stored before it is sent, so a client that retries at once is given it.
      if (answer) await completeIdempotent(this.idempotencyStore, key, answer.status, answer.body);
    } finally {
      // A request that was refused, or failed, changed nothing: its key may be used again.
      if (!answer) await this.idempotencyStore.fail?.(key);
    }
    if (answer) this.sendAnswer(res, answer);
  }

  /**
   * Serves one request to an entity. A request that changed something returns its answer, which
   * the caller sends; any other has been answered already.
   */
  private async serveEntity(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    method: string,
    {
      entityName,
      parts,
      tenantId,
      actor,
    }: { entityName: string; parts: string[]; tenantId: string | undefined; actor: ActorContext | undefined }
  ): Promise<Answer | undefined> {
    // Collection endpoint: /api/{entity}
    if (parts.length === 1) {
      if (method === "GET") {
        if (!this.authorize(res, entityName, "read", actor, undefined, { listing: true })) return;
        const readScope = this.engine.authorizeRead(entityName, actor);
        if (!readScope.allowed) {
          this.sendProblem(res, 403, "Forbidden", readScope.reason ?? "Read denied.", readScope.code ?? "PERMISSION_DENIED");
          return;
        }

        const limit = pageNumber(url.searchParams.get("limit"), "limit", 50);
        const offset = pageNumber(url.searchParams.get("offset"), "offset", 0);
        const sort = parseSortParam(url.searchParams.get("sort") ?? undefined);
        const where = typedWhere(this.kir, this.engine, entityName, parseWhere(url.searchParams.get("where")), actor);
        const search = url.searchParams.get("search") || undefined;
        const filter: Record<string, unknown> = {};
        for (const [key, value] of url.searchParams.entries()) {
          if (!["limit", "offset", "sort", "tenantId", "where", "search"].includes(key)) filter[key] = value;
        }
        assertQueryFields(this.engine, entityName, filter, sort, actor);

        const queryResult = await listMatching(this.store, this.kir, entityName, {
          where: bothOf(readScope.where, where),
          actor,
          filter: typedFilter(this.kir, entityName, filter),
          sort,
          search,
          unsearched: this.engine.hiddenFields(entityName, actor),
          tenantId,
          limit,
          offset,
        });
        res.setHeader("X-Total-Count", String(queryResult.total));
        this.sendJson(res, 200, queryResult.items.map((row) => this.access.shown(entityName, actor, row)));
        return;
      }

      if (method === "POST") {
        const body = await this.readJsonObject(req);
        const made = this.engine.newRecord(entityName, body, { actor, tenantId, newKey: this.madeKey(entityName) });
        if (!made.ok) {
          this.sendWriteRefusal(res, made);
          return;
        }
        const { created } = await this.storeNew(entityName, made, { ...actor, tenantId });
        return { status: 201, body: this.access.changed(entityName, actor, created) };
      }
    }

    // Change stream: /api/{entity}/events, opened only when the client asks for
    // `text/event-stream`. The path has the same shape as an item read
    // (/api/{entity}/{id}), so an `Accept` header is what tells them apart — a record whose id is
    // literally `events` stays readable by a JSON client, and an EventSource (which always sends
    // `Accept: text/event-stream`) gets the live stream.
    if (parts.length === 2 && parts[1] === "events" && wantsEventStream(req)) {
      if (method !== "GET") {
        res.setHeader("Allow", "GET");
        this.sendProblem(
          res,
          405,
          "Method Not Allowed",
          `Subscribe to ${entityName} changes with GET /api/${entityName}/events.`,
          "METHOD_NOT_ALLOWED"
        );
        return;
      }
      // A stream follows a list, so it asks for what a list asks for.
      if (!this.authorize(res, entityName, "read", actor, undefined, { listing: true })) return;
      const scope = this.engine.authorizeRead(entityName, actor);
      if (!scope.allowed) {
        this.sendProblem(res, 403, "Forbidden", scope.reason ?? "Read denied.", scope.code ?? "PERMISSION_DENIED");
        return;
      }
      this.handleChangeStream(req, res, entityName, tenantId, actor);
      return;
    }

    // Named query: /api/{entity}/queries/{queryName}. A record whose id is `queries` has a path one
    // part shorter, so it stays reachable.
    if (parts.length === 3 && parts[1] === "queries" && method === "GET") {
      const params: Record<string, string> = {};
      for (const [name, value] of url.searchParams) params[name] ??= value;
      const answer = await answerNamedQuery({
        kir: this.kir,
        engine: this.engine,
        store: this.store,
        entityName,
        queryName: parts[2] || "",
        params,
        actor,
        tenantId,
      });
      if (answer.ok) this.sendJson(res, 200, answer.body);
      else {
        const title = answer.status === 404 ? "Not Found" : answer.status === 403 ? "Forbidden" : "Unprocessable Entity";
        this.sendProblem(res, answer.status, title, answer.detail ?? title, answer.code);
      }
      return;
    }

    // Item endpoint: /api/{entity}/{id}
    if (parts.length === 2) {
      const id = parts[1] || "";

      if (method === "GET") {
        const item = await this.store.get<Record<string, unknown>>(entityName, id, { tenantId });
        if (!item) {
          this.sendProblem(res, 404, "Not Found", `${entityName} with id '${id}' not found.`, "NOT_FOUND");
          return;
        }
        if (!this.authorizeRecordRead(res, entityName, actor, item)) return;
        this.sendJson(res, 200, this.access.shown(entityName, actor, item));
        return;
      }

      // A PATCH is a PUT of what it makes of the stored record (ADR-0070).
      if (method === "PUT" || method === "PATCH") {
        const body = await this.readJsonObject(req);
        const rawExpectedVersion = (req.headers["if-match"] as string) || (req.headers["x-expected-version"] as string);
        const parsedVersion = rawExpectedVersion ? parseInt(rawExpectedVersion.replace(/"/g, ""), 10) : NaN;
        const expectedVersion = Number.isNaN(parsedVersion) ? undefined : parsedVersion;

        return this.writes.run(entityName, id, tenantId, async () => {
          const existing = await this.store.get<Record<string, unknown>>(entityName, id, { tenantId });
          if (!existing) {
            this.sendProblem(res, 404, "Not Found", `${entityName} with id '${id}' not found.`, "NOT_FOUND");
            return;
          }
          // Decided against the record as stored, before the change, so a body cannot grant itself.
          if (!this.authorize(res, entityName, "update", actor, existing)) return;
          const sent = method === "PATCH" ? mergePatchWrite(existing, body) : body;
          if (!this.guard(res, entityName, "update", actor, existing, sent)) return;

          const accepted = this.engine.acceptWrite(entityName, sent, { existing, tenantId, actor });
          if (!accepted.ok) {
            this.sendWriteRefusal(res, accepted);
            return;
          }

          const merged = { ...existing, ...accepted.values };
          const { record: changed, errors } = this.engine.checked(entityName, merged);
          if (errors.length > 0) {
            this.sendProblem(
              res,
              422,
              "Validation Failed",
              "Updated record fails validation",
              "INPUT_INVALID",
              errors
            );
            return;
          }

          try {
            const updated = await this.store.update(entityName, id, changed, {
              tenantId,
              actor: actor?.id ? { id: actor.id } : undefined,
              expectedVersion: expectedVersion ?? versionRead(existing),
            });
            this.broadcastChange(entityName, { operation: "update", id, version: versionRead(updated), tenantId }, [existing, updated]);
            return { status: 200, body: this.access.changed(entityName, actor, updated as Record<string, unknown>) };
          } catch (err: unknown) {
            // The version the caller named is not the record's, and reading it again changes nothing.
            if (err instanceof VersionConflictError && expectedVersion !== undefined) {
              this.sendProblem(res, 409, "Version Conflict", err.message, "VERSION_CONFLICT");
              return;
            }
            throw err;
          }
        });
      }

      if (method === "DELETE") {
        const soft = url.searchParams.get("soft") === "true";
        return this.writes.run(entityName, id, tenantId, async () => {
          const existing = await this.store.get<Record<string, unknown>>(entityName, id, { tenantId });
          if (!existing) {
            this.sendProblem(res, 404, "Not Found", `${entityName} with id '${id}' not found.`, "NOT_FOUND");
            return;
          }
          if (!this.authorize(res, entityName, "delete", actor, existing)) return;
          if (!this.guard(res, entityName, "delete", actor, existing)) return;
          await this.store.delete(entityName, id, {
            tenantId,
            soft,
            actor: actor?.id ? { id: actor.id } : undefined,
            expectedVersion: versionRead(existing),
          });
          this.broadcastChange(entityName, { operation: "delete", id, tenantId }, [existing]);
          return { status: 204 };
        });
      }
    }

    // Action endpoint: /api/{entity}/{id}/actions/{actionName}
    if (parts.length === 4 && parts[2] === "actions") {
      const id = parts[1] || "";
      const actionName = parts[3] || "";

      if (method === "POST") {
        const body = await this.readJsonObject(req);
        const change = await this.writes.run(entityName, id, tenantId, async () => {
          const existing = await this.store.get<Record<string, unknown>>(entityName, id, { tenantId });
          if (!existing) {
            this.sendProblem(res, 404, "Not Found", `${entityName} with id '${id}' not found.`, "NOT_FOUND");
            return;
          }

          // The actor is the request's, or the dev actor a playground opted into; never the body's.
          const actionActor = actor;

          // An action is run with the body as its input. As a transition it would be run without one.
          const { workflow, actions } = this.kir.entities[entityName] ?? {};
          const isAction = actions?.[actionName] !== undefined && workflow?.transitions?.[actionName] === undefined;
          const deletes = this.engine.deletesRecord(entityName, actionName);
          if (deletes && !this.authorize(res, entityName, "delete", actionActor, existing)) return;
          const result = isAction
            ? this.engine.executeAction(entityName, existing, actionName, body, actionActor)
            : this.engine.transition(entityName, existing, actionName, actionActor);

          if (!result.ok) {
            const status =
              result.error === "PERMISSION_DENIED" || result.error === "FORBIDDEN"
                ? 403
                : result.error === "GUARD_UNSUPPORTED"
                ? 501
                : 422;
            this.sendProblem(
              res,
              status,
              "Action Execution Failed",
              result.message || result.error || "Guard or validation failed.",
              result.code ?? result.error ?? "ACTION_FAILED"
            );
            return;
          }

          const stored = await this.storeChange(entityName, id, actionName, existing, result, { ...actionActor, tenantId });
          return { existing, result, stored };
        });
        if (!change) return;
        const { existing, result, stored } = change;

        // Queue what this run promised, then attempt it, then settle it. See
        // `openDelivery` for why the order is forced.
        const undelivered = await this.runWithDelivery(
          entityName,
          id,
          result.events,
          result.effects,
          tenantId
        );
        const effectsFailed = undelivered.map(reportable);

        // Present only when something was not delivered, so a successful run's response is
        // byte-for-byte what it was before this was added. A caller that does not read it
        // is unaffected; a caller that needs to know the email did not go out now can.
        const resPayload: {
          ok: boolean;
          action: string;
          record: unknown;
          events: unknown;
          effectsFailed?: FailedEffect[];
        } = {
          ok: true,
          action: actionName,
          record: this.access.changed(entityName, actor, stored),
          events: this.access.emitted(entityName, actor, stored, result.events),
        };
        if (effectsFailed.length > 0) resPayload.effectsFailed = effectsFailed;

        this.broadcastRun(entityName, id, actionName, existing, stored, tenantId);
        return { status: 200, body: resPayload };
      }
    }

    const allowed = allowedMethods(parts);
    if (allowed && !allowed.includes(method)) {
      res.setHeader("Allow", allowed.join(", "));
      const detail = `${url.pathname} answers ${allowed.join(", ")}, not ${method}.`;
      this.sendProblem(res, 405, "Method Not Allowed", detail, "METHOD_NOT_ALLOWED");
      return;
    }

    this.sendProblem(res, 404, "Not Found", `No matching route for ${url.pathname}`, "NOT_FOUND");
    return;
  }

  private tenantOf(req: http.IncomingMessage, url: URL): string | undefined {
    return (req.headers["x-tenant-id"] as string | undefined) || url.searchParams.get("tenantId") || undefined;
  }

  /**
   * The request's actor, from `X-Actor-Id`, `X-Actor-Roles`, and the tenant. A request that names
   * no one (no id, no roles) acts as the dev actor when a playground set one, in the tenant it
   * asked for; otherwise it holds no role.
   */
  private actorOf(req: http.IncomingMessage, url: URL): ActorContext | undefined {
    const tenantId = this.tenantOf(req, url);
    const actorId = req.headers["x-actor-id"] as string | undefined;
    const rolesHeader = req.headers["x-actor-roles"] as string | undefined;
    const actorRoles = rolesHeader ? rolesHeader.split(",").map((r) => r.trim()).filter(Boolean) : undefined;
    if (actorId || actorRoles) return { id: actorId, roles: actorRoles ?? [], tenantId };
    if (this.devActor) return { ...this.devActor, ...(tenantId ? { tenantId } : {}) };
    return tenantId ? { roles: [], tenantId } : undefined;
  }

  /**
   * Writes the refusal and returns false when `actor` may not perform `operation` (ADR-0044).
   * A grant that depends on the record is decided against `record`. A list has none, so it is
   * refused where the condition is one that a read filter cannot hold (ADR-0072).
   */
  private authorize(
    res: http.ServerResponse,
    entityName: string,
    operation: string,
    actor: ActorContext | undefined,
    record?: Record<string, unknown>,
    options: { listing?: boolean } = {}
  ): boolean {
    const decision = this.permit(entityName, operation, actor, record, options);
    if (decision.allowed) return true;
    this.sendProblem(res, 403, "Forbidden", decision.reason, decision.code);
    return false;
  }

  /** The record with the tenant of the request on it, under the property the model keeps it in. */
  private scopeRecord(entityName: string, record: Record<string, unknown>, tenantId: string | undefined): Record<string, unknown> {
    return tenantId ? { ...record, [this.engine.tenantField(entityName)]: tenantId } : record;
  }

  /** Answers a create or an update that its caller may not make, or not with these values (ADR-0056). */
  private sendWriteRefusal(res: http.ServerResponse, { code, reason, errors }: Extract<NewRecordDecision, { ok: false }>): void {
    if (code === "PERMISSION_DENIED") this.sendProblem(res, 403, "Forbidden", reason, code, errors);
    else if (errors.length > 0) this.sendProblem(res, 422, "Validation Failed", reason, code, errors);
    else this.sendProblem(res, code === "GUARD_UNSUPPORTED" ? 501 : 422, "Action Execution Failed", reason, code);
  }

  /** Whether an `update` or `delete` that the model declares as an action holds for this record now. */
  private guarded(
    entityName: string,
    operation: "update" | "delete",
    actor: ActorContext | undefined,
    record: Record<string, unknown>,
    input: Record<string, unknown> = {}
  ): { allowed: true } | { allowed: false; code: string; reason: string } {
    const decision = this.engine.canChange(entityName, operation, record, input, actor);
    if (decision.allowed) return { allowed: true };
    return { allowed: false, code: decision.code ?? "GUARD_FAILED", reason: decision.reason ?? "The guard does not hold." };
  }

  /** Writes the refusal and returns false when `guarded` does not allow the operation. */
  private guard(
    res: http.ServerResponse,
    entityName: string,
    operation: "update" | "delete",
    actor: ActorContext | undefined,
    record: Record<string, unknown>,
    input?: Record<string, unknown>
  ): boolean {
    const decision = this.guarded(entityName, operation, actor, record, input);
    if (!decision.allowed) this.sendWriteRefusal(res, { ok: false, ...decision, errors: [] });
    return decision.allowed;
  }

  /** The authorization decision itself, shared by REST and MCP. */
  private permit(
    entityName: string,
    operation: string,
    actor: ActorContext | undefined,
    record?: Record<string, unknown>,
    options: { listing?: boolean } = {}
  ): { allowed: true } | { allowed: false; code: string; reason: string } {
    const decision = this.engine.canOperate(entityName, operation, actor, record);
    if (decision.allowed) return { allowed: true };
    const reason = options.listing ? listDenial(decision) : decision.reason;
    return { allowed: false, code: decision.code ?? "PERMISSION_DENIED", reason: reason ?? "Permission denied." };
  }

  private authorizeRecordRead(
    res: http.ServerResponse,
    entityName: string,
    actor: ActorContext | undefined,
    record: Record<string, unknown>
  ): boolean {
    const decision = this.access.mayRead(entityName, actor, record);
    if (decision.allowed) return true;
    this.sendProblem(res, 403, "Forbidden", decision.reason, decision.code);
    return false;
  }

  /** Records that a tool was asked for, as REST answers them. */
  private recordText(
    entityName: string,
    actor: ActorContext | undefined,
    value: Record<string, unknown> | Record<string, unknown>[]
  ): string {
    const shown = (record: Record<string, unknown>) => this.access.shown(entityName, actor, record);
    return JSON.stringify(Array.isArray(value) ? value.map(shown) : shown(value), null, 2);
  }

  /** The record that a tool changed, as far as its caller may read it. */
  private changedText(entityName: string, actor: ActorContext | undefined, record: Record<string, unknown>): string {
    return JSON.stringify(this.access.changed(entityName, actor, record), null, 2);
  }

  /** Throws the refusal for an MCP tool, which reports it as `isError`. */
  private mcpRequire(decision: { allowed: true } | { allowed: false; code: string; reason: string }): void {
    if (!decision.allowed) throw new RefusedError(`${decision.code}: ${decision.reason}`);
  }

  /** What an MCP call may write, held to the boundary a REST request is held to (ADR-0056). */
  private mcpAccept(
    entityName: string,
    input: Record<string, unknown>,
    actor: ActorContext | undefined,
    existing?: Record<string, unknown>
  ): Record<string, unknown> {
    const accepted = this.engine.acceptWrite(entityName, input, { existing, tenantId: actor?.tenantId, actor });
    if (accepted.ok) return this.scopeRecord(entityName, accepted.values, actor?.tenantId);
    const detail = accepted.errors.map((e) => e.message).join("; ") || accepted.reason;
    throw new RefusedError(`${accepted.code}: ${detail}`);
  }

  /** The store options of a write made for `actor`: its tenant, and whom to record as the writer. */
  private writtenBy(actor: ActorContext | undefined): { tenantId?: string; actor?: { id: string } } {
    return { tenantId: actor?.tenantId, actor: actor?.id ? { id: actor.id } : undefined };
  }

  /**
   * Runs an action or a transition for a tool on the record as it is, and stores what it makes of
   * it. What the run emits is queued, attempted and settled, and who watches is told, as for a route.
   */
  private async changeByTool(
    entityName: string,
    id: string,
    action: string,
    actor: ActorContext | undefined,
    decide: (item: Record<string, unknown>) => ExecutionResult
  ): Promise<{ result: ExecutionResult; record?: Record<string, unknown>; undelivered: UndeliveredEffect[] }> {
    const tenantId = actor?.tenantId;
    const { item, result, record } = await this.writes.run(entityName, id, tenantId, async () => {
      const item = await this.store.get<Record<string, unknown>>(entityName, id, { tenantId });
      if (!item) throw new RefusedError(`${entityName} with id '${id}' not found.`);
      if (this.engine.deletesRecord(entityName, action)) this.mcpRequire(this.permit(entityName, "delete", actor, item));
      const result = decide(item);
      if (!result.ok) return { item, result };
      return { item, result, record: await this.storeChange(entityName, id, action, item, result, actor) };
    });
    if (!record) return { result, undelivered: [] };
    const undelivered = await this.runWithDelivery(entityName, id, result.events, result.effects, tenantId);
    this.broadcastRun(entityName, id, action, item, record, tenantId);
    return { result, record, undelivered };
  }

  /**
   * Stores a new record with what its `create` action makes and sets off, tells who watches, and
   * delivers what the action promised.
   */
  private async storeNew(
    entityName: string,
    made: Extract<NewRecordDecision, { ok: true }>,
    actor: ActorContext | undefined,
    depth?: number
  ): Promise<{ id: string; created: Record<string, unknown>; undelivered: UndeliveredEffect[] }> {
    const { key = "id" } = this.kir.entities[entityName]!;
    const created = await this.storeRun(
      made,
      actor,
      () => this.store.create<Record<string, unknown>>(entityName, made.record, this.writtenBy(actor)),
      depth
    );
    const id = String(created[key] ?? created.id);
    this.broadcastCreated(entityName, created, actor?.tenantId);
    // A create without an action of the model promises nothing.
    const promised = made.events.length > 0 || made.effects.length > 0;
    const undelivered = promised
      ? await this.runWithDelivery(entityName, id, made.events, made.effects, actor?.tenantId)
      : [];
    return { id, created, undelivered };
  }

  /**
   * The key of a record that came without one. It must not repeat: a clock does, when two creates
   * land in the same millisecond, and a repeated key would overwrite a record or be refused.
   */
  private madeKey(entityName: string): string | undefined {
    return this.engine.madeKey(entityName, randomUUID());
  }

  private broadcastCreated(entityName: string, record: Record<string, unknown>, tenantId: string | undefined): void {
    const { key = "id" } = this.kir.entities[entityName]!;
    const id = String(record[key] ?? record.id);
    this.broadcastChange(entityName, { operation: "create", id, version: versionRead(record), tenantId }, [record]);
  }

  private mcpRequireTenant(entityName: string, actor: ActorContext | undefined): void {
    if (actor?.tenantId || !this.engine.isTenantScoped(entityName)) return;
    throw new RefusedError(`TENANT_REQUIRED: '${entityName}' is tenant-scoped and the call named no tenant.`);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async handleMcpCall(
    body: any,
    actor: ActorContext | undefined
  ): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
    const { name, arguments: args = {} } = body;
    try {
      const target = this.toolTargets.get(name);
      if (!target) throw new RefusedError(`Tool '${name}' is not recognized.`);
      const { entityName } = target;

      if (target.operation === "list") {
        this.mcpRequire(this.permit(entityName, "read", actor, undefined, { listing: true }));
        const scope = this.engine.authorizeRead(entityName, actor);
        if (!scope.allowed) throw new RefusedError(`${scope.code ?? "PERMISSION_DENIED"}: ${scope.reason ?? "Read denied."}`);

        const limit = pageNumber(args.limit, "limit", 50);
        const offset = pageNumber(args.offset, "offset", 0);
        const sort = parseSortParam(String(args.sort ?? ""));
        assertQueryFields(this.engine, entityName, args.filter, sort, actor);
        const { items } = await listMatching(this.store, this.kir, entityName, {
          where: scope.where,
          actor,
          filter: typedFilter(this.kir, entityName, args.filter),
          sort,
          tenantId: actor?.tenantId,
          limit,
          offset,
        });
        return {
          content: [{ type: "text", text: this.recordText(entityName, actor, items) }],
        };
      }

      if (target.operation === "get") {
        const item = await this.store.get<Record<string, unknown>>(entityName, args.id, { tenantId: actor?.tenantId });
        if (!item) throw new RefusedError(`${entityName} with id '${args.id}' not found.`);
        this.mcpRequire(this.access.mayRead(entityName, actor, item));
        return {
          content: [{ type: "text", text: this.recordText(entityName, actor, item) }],
        };
      }

      if (target.operation === "create") {
        const keyField = this.kir.entities[entityName]?.key || "id";
        const data = withoutIdentity(args, this.kir.entities[entityName]!.fields);
        this.mcpRequireTenant(entityName, actor);
        const newKey = this.madeKey(entityName);
        const input = { ...data, [keyField]: data[keyField] || this.madeKey(entityName) };
        const made = this.engine.newRecord(entityName, input, { actor, tenantId: actor?.tenantId });
        if (!made.ok) throw new RefusedError(`${made.code}: ${detailOf(made)}`);
        const { id, created, undelivered } = await this.storeNew(entityName, made, actor);
        return {
          content: [
            {
              type: "text",
              text: `Created ${entityName} with ID '${id}':\n${this.changedText(entityName, actor, created)}` + notDelivered(undelivered),
            },
          ],
        };
      }

      if (target.operation === "update") {
        this.mcpRequireTenant(entityName, actor);
        const id = String(args.id);
        const tenantId = actor?.tenantId;
        const { existing, updated } = await this.writes.run(entityName, id, tenantId, async () => {
          const existing = await this.store.get<Record<string, unknown>>(entityName, id, { tenantId });
          if (!existing) throw new RefusedError(`${entityName} with id '${id}' not found.`);
          this.mcpRequire(this.permit(entityName, "update", actor, existing));
          this.mcpRequire(this.guarded(entityName, "update", actor, existing, args.patch || {}));

          const merged = { ...existing, ...this.mcpAccept(entityName, args.patch || {}, actor, existing) };
          const { record: changed, errors } = this.engine.checked(entityName, merged);
          if (errors.length > 0) {
            throw new RefusedError(`INPUT_INVALID: ${errors.map((e) => `${e.field ?? ""} ${e.message}`.trim()).join("; ")}`);
          }
          const updated = await this.store.update<Record<string, unknown>>(entityName, id, changed, {
            ...this.writtenBy(actor),
            expectedVersion: versionRead(existing),
          });
          return { existing, updated };
        });
        this.broadcastChange(entityName, { operation: "update", id, version: versionRead(updated), tenantId }, [existing, updated]);
        return {
          content: [
            {
              type: "text",
              text: `Updated ${entityName} '${id}':\n${this.changedText(entityName, actor, updated)}`,
            },
          ],
        };
      }

      if (target.operation === "delete") {
        this.mcpRequireTenant(entityName, actor);
        const id = String(args.id);
        const tenantId = actor?.tenantId;
        const existing = await this.writes.run(entityName, id, tenantId, async () => {
          const existing = await this.store.get<Record<string, unknown>>(entityName, id, { tenantId });
          if (!existing) throw new RefusedError(`${entityName} with id '${id}' not found.`);
          this.mcpRequire(this.permit(entityName, "delete", actor, existing));
          this.mcpRequire(this.guarded(entityName, "delete", actor, existing));
          await this.store.delete(entityName, id, { ...this.writtenBy(actor), expectedVersion: versionRead(existing) });
          return existing;
        });
        this.broadcastChange(entityName, { operation: "delete", id, tenantId }, [existing]);
        return { content: [{ type: "text", text: `Deleted ${entityName} '${id}'.` }] };
      }

      const { actionName } = target;
      if (target.operation === "action") {
        this.mcpRequireTenant(entityName, actor);
        const { id: _id, ...given } = args;
        const beside = withoutIdentity(given, this.kir.entities[entityName]?.actions?.[actionName]?.input ?? {});
        const input = mcpActionInput(this.kir, target, beside);
        const { result, record, undelivered } = await this.changeByTool(entityName, String(args.id), actionName, actor, (item) =>
          this.engine.run(entityName, actionName, item, input, actor)
        );
        if (!result.ok) {
          return {
            isError: true,
            content: [{ type: "text", text: `Action execution failed: ${result.message || result.error}` }],
          };
        }
        return {
          content: [
            {
              type: "text",
              text:
                (this.engine.deletesRecord(entityName, actionName)
                  ? `Deleted ${entityName} '${args.id}'.`
                  : `Action '${actionName}' executed successfully on ${entityName} ${args.id}.\nNew State:\n${this.changedText(entityName, actor, record!)}`) +
                notDelivered(undelivered),
            },
          ],
        };
      }

      this.mcpRequireTenant(entityName, actor);
      // The caller supplies the actor's roles, as the HTTP path does with the request
      // body. A hardcoded `["admin"]` meant an MCP tool could not drive any action the
      // model guards by role — and because the guard rejected it first, the run emitted
      // nothing, which is part of why its events going missing went unnoticed for so long.
      // A call that names no actor holds no role (the dev actor aside); this used to default
      // to admin, so any MCP client could drive any guarded transition.
      const { result, record, undelivered } = await this.changeByTool(entityName, String(args.id), actionName, actor, (item) =>
        this.engine.transition(entityName, item, actionName, actor)
      );
      if (!result.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: `Transition failed: ${result.message || result.error}` }],
        };
      }
      return {
        content: [
          {
            type: "text",
            text:
              `Transition '${actionName}' executed successfully on ${entityName} ${args.id}.\nNew State:\n${this.changedText(entityName, actor, record!)}` +
              notDelivered(undelivered),
          },
        ],
      };
    } catch (err: unknown) {
      if (!isRefusal(err) && !this.quiet) console.error(`[ERROR] MCP tool ${String(name)}:`, err);
      // A refused request names its code, as the other refusals do.
      const said = err instanceof BadRequestError ? `${err.code}: ${err.message}` : isRefusal(err) && err.message;
      return { isError: true, content: [{ type: "text", text: `Error: ${said || "The call could not be completed."}` }] };
    }
  }

  /**
   * Serve one operational route, named by the table.
   *
   * The 501 lives here rather than in each handler, because it is the same answer for every
   * route that needs a session and it is a property of the deployment rather than of the
   * route. `unavailableFor` supplies the code and the message from the table, so a route
   * cannot answer with a code its own description does not mention.
   */
  private handlePlayground({ res, server }: OperationalContext): void {
    (server as KerangkaServer).sendHtml(res, (server as KerangkaServer).renderPlaygroundHtml());
  }

  /** The served document, written out for a person. */
  private handleApiPage({ res }: OperationalContext): void {
    if (!this.apiPageEnabled) {
      this.sendProblem(res, 404, "Not Found", "This server was started without the API reference page.", "NOT_FOUND");
      return;
    }
    const spec = this.openApiSpec as Record<string, unknown>;
    // Made again when the document is, as when the port becomes known.
    if (this.apiPage?.of !== spec) this.apiPage = { of: spec, render: createApiPage(spec) };
    const { html, contentSecurityPolicy } = this.apiPage.render();
    res.setHeader("Content-Security-Policy", contentSecurityPolicy);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    this.sendHtml(res, html);
  }

  /** The app page, under the model's title. */
  private async handleAppPage({ res }: OperationalContext): Promise<void> {
    const title = this.kir.meta?.title || this.kir.app;
    const page = this.appDir ? await readAppPage(this.appDir, title, this.basePath) : undefined;
    if (page === undefined) {
      const detail = this.appDir
        ? "The app page has not been built. Run `npm run build`."
        : "This server was started without the app page.";
      this.sendProblem(res, 404, "Not Found", detail, "NOT_FOUND");
      return;
    }
    res.setHeader("Content-Security-Policy", APP_CONTENT_SECURITY_POLICY);
    res.setHeader("X-Content-Type-Options", "nosniff");
    this.sendHtml(res, page);
  }

  private async handleAppAsset({ res, params }: OperationalContext): Promise<void> {
    const asset = this.appDir ? await readAppAsset(this.appDir, params[0] ?? "") : undefined;
    if (!asset) {
      this.sendProblem(res, 404, "Not Found", "No such app file.", "NOT_FOUND");
      return;
    }
    res.statusCode = 200;
    res.setHeader("Content-Type", asset.contentType);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.end(asset.body);
  }

  private handleOpenApi({ res, server }: OperationalContext): void {
    (server as KerangkaServer).sendJson(res, 200, (server as KerangkaServer).openApiSpec);
  }

  private handleGraphQLSchema({ res, server }: OperationalContext): void {
    const owner = server as KerangkaServer;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.statusCode = 200;
    res.end(owner.graphqlSchema);
  }

  private handleListUidl({ res, server }: OperationalContext): void {
    (server as KerangkaServer).sendJson(res, 200, {
      documents: Object.keys((server as KerangkaServer).uidlDocs)
    });
  }

  private handleUidlDocument({ res, server, params }: OperationalContext): void {
    const owner = server as KerangkaServer;
    const docId = decodeURIComponent(params[0] ?? "");
    const doc = owner.uidlDocs[docId];
    if (!doc) {
      const view = owner.screens.view(docId);
      if (view?.kind === "dashboard") {
        owner.redirect(res, 307, `${owner.basePath}/screens/${encodeURIComponent(docId)}`);
        return;
      }
      owner.sendProblem(res, 404, "Not Found", `UIDL document '${docId}' not found.`, "NOT_FOUND");
      return;
    }
    owner.sendJson(res, 200, doc);
  }

  /**
   * Every screen, and where this actor lands: the first navigation entry its roles see
   * (ADR-0052), or `null` when it sees none. Landing names a route; opening it is still
   * authorized by the entity's permissions.
   */
  private handleListScreens({ req, res, server, url }: OperationalContext): void {
    const owner = server as KerangkaServer;
    const landing = owner.screens.landing(viewerOf(owner.actorOf(req, url)));
    owner.sendJson(res, 200, { screens: owner.screens.views(), landing: landing ?? null });
  }

  /**
   * A dashboard with the caller's figures, a list screen for an actor who may read, or a form
   * view's create form for an actor who may create.
   */
  private async handleScreen({ req, res, server, params, url }: OperationalContext): Promise<void> {
    const owner = server as KerangkaServer;
    const viewId = decodeURIComponent(params[0] ?? "");
    const view = owner.screens.view(viewId);
    if (!view) {
      owner.sendProblem(res, 404, "Not Found", `No screen '${viewId}'.`, "SCREEN_NOT_FOUND");
      return;
    }
    const actor = owner.actorOf(req, url);
    if (view.kind === "dashboard") {
      owner.sendJson(res, 200, await owner.dashboardScreen(viewId, actor, owner.tenantOf(req, url)));
      return;
    }
    if (view.kind === "list") {
      if (!owner.authorize(res, view.entity, "read", actor, undefined, { listing: true })) return;
      owner.sendJson(res, 200, owner.screens.list(viewId, { ...viewerOf(actor), ...owner.access.listFields(view.entity, actor) }));
      return;
    }
    // A conditional create grant is decided when the form is submitted, against what it sends.
    const decision = owner.permit(view.entity, "create", actor);
    if (!decision.allowed && decision.code !== "PERMISSION_NEEDS_RECORD") {
      owner.sendProblem(res, 403, "Forbidden", decision.reason, decision.code);
      return;
    }
    // The defaults the engine would apply on create, for this caller: `today()` is today's date.
    const defaults = owner.engine.encodeRecord(view.entity, owner.engine.applyDefaults(view.entity, {}, actor, new Date()));
    const viewer = { ...viewerOf(actor), ...owner.access.formFields(view.entity, actor) };
    owner.sendJson(res, 200, owner.screens.form(viewId, undefined, viewer, defaults));
  }

  /**
   * Each KPI is computed over the records this actor may read: its read permission, per record,
   * and its read filter (ADR-0040, ADR-0044). A KPI over an entity the actor may not read at all
   * is left out rather than shown as zero, and one the engine cannot evaluate shows no number.
   * Records are read once per entity; the scan is in memory, as a read filter's already is.
   */
  private async dashboardScreen(viewId: string, actor: ActorContext | undefined, tenantId: string | undefined) {
    const readable = new Map<string, Record<string, unknown>[] | undefined>();
    const results: KpiResult[] = [];
    for (const kpi of this.screens.kpis(viewId)) {
      const source = this.engine.kpiSource(kpi);
      if (!source) {
        results.push({ error: `KPI '${kpi.kpi ?? ""}' names no count, sum, or avg of a numeric field` });
        continue;
      }
      if (!readable.has(source.entity)) readable.set(source.entity, await this.readableRecords(source.entity, actor, tenantId));
      const records = readable.get(source.entity);
      // An aggregate of a field tells what the field holds, as a filter by it does.
      if (!records || (source.field && !this.engine.canUseField(source.entity, source.field, "read", actor).allowed)) {
        results.push({ withheld: true });
        continue;
      }
      const outcome = this.engine.kpiValue(kpi, records, actor);
      results.push(outcome.ok ? { value: outcome.value } : { error: outcome.reason });
    }
    return this.screens.dashboard(viewId, results, viewerOf(actor));
  }

  /** Every record of an entity this actor may read, or nothing when it may read none. */
  private async readableRecords(
    entityName: string,
    actor: ActorContext | undefined,
    tenantId: string | undefined
  ): Promise<Record<string, unknown>[] | undefined> {
    const decision = this.permit(entityName, "read", actor);
    if (!decision.allowed && decision.code !== "PERMISSION_NEEDS_RECORD") return undefined;
    if (!this.engine.authorizeRead(entityName, actor).allowed) return undefined;
    const found = await this.store.find(entityName, undefined, { tenantId });
    return (found.items as Record<string, unknown>[]).filter((record) => this.access.mayRead(entityName, actor, record).allowed);
  }

  /** One record's edit form, with its data and version, for an actor who may read that record. */
  private async handleRecordScreen({ req, res, server, params, url }: OperationalContext): Promise<void> {
    const owner = server as KerangkaServer;
    const viewId = decodeURIComponent(params[0] ?? "");
    const id = decodeURIComponent(params[1] ?? "");
    const view = owner.screens.view(viewId);
    if (!view || view.kind !== "form") {
      owner.sendProblem(res, 404, "Not Found", `No form screen '${viewId}'.`, "SCREEN_NOT_FOUND");
      return;
    }
    const actor = owner.actorOf(req, url);
    const record = await owner.store.get<Record<string, unknown>>(view.entity, id, { tenantId: owner.tenantOf(req, url) });
    if (!record) {
      owner.sendProblem(res, 404, "Not Found", `${view.entity} with id '${id}' not found.`, "NOT_FOUND");
      return;
    }
    if (!owner.authorizeRecordRead(res, view.entity, actor, record)) return;
    const data = owner.access.shown(view.entity, actor, record);
    const viewer = { ...viewerOf(actor), ...owner.access.formFields(view.entity, actor, record) };
    owner.sendJson(res, 200, owner.screens.form(viewId, { id, data, version: versionRead(record) }, viewer));
  }

  /** What a handler is given: the route it is serving, and the request's own parts. */
  private operationalContext(
    route: OperationalRoute,
    params: string[],
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL
  ): OperationalContext {
    return { route, params, req, res, url, session: this.session, server: this };
  }

  private handleMcpTools({ res, server }: OperationalContext): void {
    this.sendJson(res, 200, { tools: (server as KerangkaServer).mcpTools });
  }

  private async handleMcpCallRoute({ req, res, url }: OperationalContext): Promise<void> {
    const body = await this.readJsonObject(req);
    this.sendJson(res, 200, await this.handleMcpCall(body, this.actorOf(req, url)));
  }

  private async handleListEvents({ res, session }: OperationalContext): Promise<void> {
    this.sendJson(res, 200, { events: await session!.pending() });
  }

  private async handleListEffects({ res, session, url }: OperationalContext): Promise<void> {
    this.sendJson(res, 200, {
      effects: await session!.pendingEffects(url.searchParams.get("type") ?? undefined)
    });
  }

  private async handleEventSettlement(
    { route, params, req, res, session }: OperationalContext
  ): Promise<void> {
    // The pattern captures only the id; `ack` or `nack` is in the route's own path, so the
    // two settlement routes differ by name and not by a captured segment.
    const action = route.path.endsWith("/nack") ? "nack" : "ack";
    const id = decodeURIComponent(params[0] ?? "");
    // Read for the `nack` reason only; an empty body is `{}`, so `ack` needs no read.
    const body = action === "nack" ? await this.readJsonObject(req) : {};
    const entry =
      action === "ack"
        ? await session!.ack(id)
        : await session!.nack(id, typeof body?.error === "string" ? body.error : undefined);
    if (!entry) {
      this.sendProblem(res, 404, "Not Found", `No queued event '${id}'.`, "EVENT_NOT_FOUND");
      return;
    }
    this.sendJson(res, 200, { event: entry });
  }

  private async handleEffectSettlement(
    { route, params, req, res, session }: OperationalContext
  ): Promise<void> {
    const action = route.path.endsWith("/nack") ? "nack" : "ack";
    const id = decodeURIComponent(params[0] ?? "");
    const body = action === "nack" ? await this.readJsonObject(req) : {};
    const entry =
      action === "ack"
        ? await session!.ackEffect(id)
        : await session!.nackEffect(id, typeof body?.error === "string" ? body.error : undefined);
    if (!entry) {
      this.sendProblem(res, 404, "Not Found", `No queued effect '${id}'.`, "EFFECT_NOT_FOUND");
      return;
    }
    this.sendJson(res, 200, { effect: entry });
  }

  /**
   * Serve one operational route, by the name the table gives it.
   *
   * The 501 lives here rather than in each handler, because it is the same answer for every
   * route that needs a session and it is a property of the deployment rather than of the
   * route. `unavailableFor` supplies the code and the message from the table, so a route
   * cannot answer with a code its own description does not mention.
   */
  private async serveOperationalRoute(
    route: OperationalRoute,
    params: string[],
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL
  ): Promise<void> {
    if (route.session === "required" && !this.session) {
      const { code, detail } = unavailableFor(route);
      this.sendProblem(res, 501, "Not Implemented", detail, code);
      return;
    }

    const context = this.operationalContext(route, params, req, res, url);
    const handler = (this as unknown as Record<string, unknown>)[route.handler];
    if (typeof handler !== "function") {
      // Unreachable while every name in the table resolves, and a test proves it. A route
      // declared without a handler must fail loudly, not serve a 200 with no body.
      this.sendProblem(
        res,
        500,
        "Internal Server Error",
        `No handler for the declared route ${route.path}.`,
        "OPERATIONAL_ROUTE_UNHANDLED"
      );
      return;
    }
    await (handler as (context: OperationalContext) => void | Promise<void>).call(this, context);
  }

  /**
   * Subscribe one client to an entity's change feed.
   *
   * `text/event-stream` is a long-lived response: the connection stays open and the server
   * pushes a `change` event after every committed mutation. A `: ping` comment every 20s keeps
   * an idle proxy from closing it. The subscriber is removed when the socket closes, so a
   * dropped client leaks nothing; `stop()` ends the rest.
   */
  private handleChangeStream(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    entityName: string,
    tenantId?: string,
    actor?: ActorContext
  ): void {
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    // Tells nginx and friends not to buffer the stream into uselessness.
    res.setHeader("X-Accel-Buffering", "no");
    res.statusCode = 200;
    res.flushHeaders?.();

    const key = entityName.toLowerCase();
    let subscribers = this.changeStreams.get(key);
    if (!subscribers) {
      subscribers = new Set<ChangeSubscriber>();
      this.changeStreams.set(key, subscribers);
    }
    const subscriber: ChangeSubscriber = { res, tenantId, actor };
    subscribers.add(subscriber);

    res.write(`: connected to ${entityName} change stream\n\n`);

    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(": ping\n\n");
    }, 20000);

    const cleanup = () => {
      clearInterval(heartbeat);
      subscribers.delete(subscriber);
      // Only the set that is still current may be removed: a later subscriber may have
      // registered a fresh set under the same key, and deleting by key alone would drop it.
      if (subscribers.size === 0 && this.changeStreams.get(key) === subscribers) {
        this.changeStreams.delete(key);
      }
    };
    req.on("close", cleanup);
    res.on("close", cleanup);
  }

  /**
   * Push a change to everyone following the entity.
   *
   * `operation` is the committed act, not the record: a subscribed list re-queries on any of
   * them rather than guessing what to patch, so it stays correct under filtering, sorting and
   * pagination the payload cannot describe. `tenantId` scopes delivery: a subscriber bound to a
   * tenant never sees another tenant's change. `records` are the record before and after: one a
   * subscriber may read in neither is not its business, and one it could read before has left its
   * list, which it must be told.
   */
  private broadcastChange(
    entityName: string,
    change: { operation: ChangeEvent["operation"]; id: string; version?: number; action?: string; tenantId?: string },
    records: unknown[]
  ): void {
    const subscribers = this.changeStreams.get(entityName.toLowerCase());
    if (!subscribers || subscribers.size === 0) return;

    const event: ChangeEvent = {
      entity: entityName,
      operation: change.operation,
      id: change.id,
      ...(change.version !== undefined ? { version: change.version } : {}),
      ...(change.action !== undefined ? { action: change.action } : {}),
      at: new Date().toISOString(),
    };
    const frame = `event: change\ndata: ${JSON.stringify(event)}\n\n`;

    for (const subscriber of subscribers) {
      if (subscriber.tenantId !== undefined && subscriber.tenantId !== change.tenantId) continue;
      if (subscriber.res.writableEnded) continue;
      const readable = records.some(
        (record) => this.access.mayRead(entityName, subscriber.actor, record as Record<string, unknown>).allowed
      );
      if (!readable) continue;
      subscriber.res.write(frame);
    }
  }

  private sendJson(res: http.ServerResponse, status: number, data: unknown): void {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.statusCode = status;
    res.end(JSON.stringify(data, null, 2));
  }

  private sendAnswer(res: http.ServerResponse, answer: Answer): void {
    if (answer.body !== undefined && answer.body !== null) {
      this.sendJson(res, answer.status, answer.body);
      return;
    }
    res.statusCode = answer.status;
    res.end();
  }

  private redirect(res: http.ServerResponse, status: number, location: string): void {
    res.statusCode = status;
    res.setHeader("Location", location);
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end(`See ${location}\n`);
  }

  private sendProblem(
    res: http.ServerResponse,
    status: number,
    title: string,
    detail: string,
    code?: string,
    errors?: unknown[]
  ): void {
    res.setHeader("Content-Type", "application/problem+json; charset=utf-8");
    res.statusCode = status;
    const errorCode =
      code ??
      (status === 404
        ? "NOT_FOUND"
        : status === 403
        ? "FORBIDDEN"
        : status === 409
        ? "CONFLICT"
        : status === 422
        ? "INPUT_INVALID"
        : "INTERNAL_ERROR");

    const problem: Record<string, unknown> = {
      type: `https://kerangka.dev/errors/${errorCode}`,
      title,
      status,
      detail,
      code: errorCode,
    };
    if (errors && errors.length > 0) {
      problem.errors = errors;
    }
    res.end(JSON.stringify(problem, null, 2));
  }

  private sendHtml(res: http.ServerResponse, html: string): void {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.statusCode = 200;
    res.end(html);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readJsonBody(req: http.IncomingMessage): Promise<any> {
    let body = this.bodies.get(req);
    if (!body) {
      body = this.receiveJsonBody(req);
      this.bodies.set(req, body);
    }
    return body;
  }

  private async receiveJsonBody(req: http.IncomingMessage): Promise<unknown> {
    const bytes = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const refuse = () => {
        // The rest is read and dropped for a moment, so the client is sent the answer rather than
        // a reset connection, then the connection is closed on one that keeps sending.
        req.off("data", receive);
        req.resume();
        if (!req.complete) {
          const deadline = setTimeout(() => req.destroy(), 2000);
          deadline.unref();
          req.once("close", () => clearTimeout(deadline));
        }
        reject(payloadTooLarge(this.maxBodyBytes));
      };
      const receive = (chunk: Buffer) => {
        size += chunk.length;
        if (size > this.maxBodyBytes) refuse();
        else chunks.push(chunk);
      };
      req.on("error", reject);
      req.on("end", () => resolve(Buffer.concat(chunks)));
      if (Number(req.headers["content-length"]) > this.maxBodyBytes) refuse();
      else req.on("data", receive);
    });
    // Decoded whole: a character may arrive in two chunks.
    const text = bytes.toString("utf8");
    if (!text.trim()) return {};
    try {
      return JSON.parse(text);
    } catch {
      throw new BadRequestError("The request body is not valid JSON.", "INVALID_JSON");
    }
  }

  /** The body as an object: what every route that reads fields from it needs. */
  private async readJsonObject(req: http.IncomingMessage): Promise<Record<string, any>> {
    const body = await this.readJsonBody(req);
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      throw new BadRequestError("The request body must be a JSON object.", "INVALID_BODY");
    }
    return body;
  }

  private renderPlaygroundHtml(): string {
    return renderPlayground(
      describePlayground(this.kir, {
        baseUrl: `http://${this.host}:${this.port}`,
        basePath: this.basePath,
        screens: this.screens.views().map((screen) => ({ id: screen.id, kind: screen.kind })),
        uidlDocuments: Object.keys(this.uidlDocs),
        mcpTools: this.mcpTools.map((tool) => ({ name: tool.name, description: tool.description })),
        memoryStore: this.store instanceof MemoryStore,
        devActor: this.devActor ? { id: this.devActor.id ?? "dev-actor", roles: [...(this.devActor.roles ?? [])] } : undefined,
        studioCommand: this.studioCommand,
        studioHost: this.studioHost,
        appPage: this.appDir !== undefined,
        apiPage: this.apiPageEnabled,
      })
    );
  }

  /**
   * Everything that was asked for and did not happen.
   *
   * Two codes, because they are not the same fault and a caller should not have to guess:
   * `EFFECT_UNHANDLED` means nothing in this deployment can perform the effect — the model
   * asks for an extension no connector is registered for. `EFFECT_NOT_APPLIED` means it was
   * attempted and failed. Both used to be a `console.warn` and nothing else, so a run whose
   * invoice email never went out answered `ok: true` and the only evidence was a log line
   * nobody was reading.
   *
   * The reason stays in the log. A connector error can carry an endpoint URL or a response
   * body, and this shape goes to an HTTP client, so the caller learns which effect failed
   * and where it was aimed, not what the failed call said.
   */
  private async dispatchEffects(
    effects: Effect[] | undefined,
    entityName: string,
    recordId?: string,
    tenantId?: string
  ): Promise<UndeliveredEffect[]> {
    const failed: UndeliveredEffect[] = [];
    if (!effects || effects.length === 0) return failed;

    for (const [index, effect] of effects.entries()) {
      if (effect.type === "call" && this.connectors) {
        const extDef = this.kir.extensions?.[effect.extension] as Record<string, unknown> | undefined;
        const targetConnector = (extDef?.connector as string) || effect.extension;
        const canHandle = typeof this.connectors.has === "function" ? this.connectors.has(targetConnector) : true;
        if (!canHandle) {
          failed.push({ index, type: effect.type, target: targetConnector, code: "EFFECT_UNHANDLED", effect });
        } else {
          try {
            await this.connectors.call({
              connector: targetConnector,
              operation: (extDef?.operation as string) || "call",
              payload: {
                ...(extDef || {}),
                input: effect.input,
                ...(typeof effect.input === "object" ? effect.input : {}),
              },
              tenantId,
            });
          } catch (err) {
            failed.push({ index, type: effect.type, target: targetConnector, code: "EFFECT_NOT_APPLIED", effect });
            if (!this.quiet) {
              console.warn(`[kerangka] Connector call '${targetConnector}' failed:`, err);
            }
          }
        }
      } else if (effect.type === "notify" && this.connectors) {
        const canEmail = typeof this.connectors.has === "function" ? this.connectors.has("email") : true;
        if (!canEmail) {
          failed.push({ index, type: effect.type, target: "email", code: "EFFECT_UNHANDLED", effect });
        } else {
          try {
            await this.connectors.call({
              connector: "email",
              operation: "send",
              payload: {
                to: effect.recipient,
                template: effect.template,
                params: effect.params,
              },
              tenantId,
            });
          } catch (err) {
            failed.push({ index, type: effect.type, target: "email", code: "EFFECT_NOT_APPLIED", effect });
            if (!this.quiet) {
              console.warn("[kerangka] Email notification failed:", err);
            }
          }
        }
      } else if (effect.type === "timer") {
        try {
          await this.scheduler.scheduleAt(effect.action, effect.at, effect.payload ?? {}, {
            target: effect.target || recordId,
            action: effect.action,
            tenantId,
          });
        } catch (err) {
          failed.push({ index, type: effect.type, target: effect.action, code: "EFFECT_NOT_APPLIED", effect });
          if (!this.quiet) {
            console.warn(`[kerangka] Failed to schedule timer '${effect.action}':`, err);
          }
        }
      } else if (effect.type === "cancel-timer") {
        try {
          if (this.scheduler.cancelByTarget) {
            await this.scheduler.cancelByTarget(effect.target || recordId || "", effect.action, tenantId);
          }
        } catch (err) {
          failed.push({
            index,
            type: effect.type,
            target: effect.target,
            code: "EFFECT_NOT_APPLIED",
            effect
          });
          if (!this.quiet) {
            console.warn(`[kerangka] Failed to cancel timer for target '${effect.target}':`, err);
          }
        }
      }
    }

    return failed;
  }

  /**
   * Queue everything this run promised, before any of it is attempted.
   *
   * The order matters and it is forced. The record write has to come first, or a crash
   * between the two would leave a host performing effects for a write that never committed —
   * worse than losing them. The queue write has to come second and immediately, so the
   * window is two adjacent store calls rather than the whole dispatch.
   *
   * That is the whole point of this split. Before it, the window between the record write and
   * the queue write spanned `dispatchEffects`, which is every outbound connector call, timer
   * and email in the run. A connector that takes thirty seconds is a thirty-second window in
   * which a crash loses every event the run emitted and every effect it owed. Now the queue
   * holds the promise before the first attempt, so an interrupted dispatch leaves the effects
   * pending and a host can drain them.
   *
   * Not atomic with the record write, and it cannot be: the aggregate is in `StorePort` and
   * the queue is a session store with its own lifecycle. That limit is unchanged. What
   * changed is its size, and what survives a crash inside it.
   */
  private async openDelivery(
    events: CloudEvent[] | undefined,
    effects: Effect[] | undefined,
    entityName: string
  ): Promise<DeliveryReceipt | null> {
    if (!this.session) return null;
    try {
      // Events and effects in one transaction: they are one fact about what the run
      // promised, and a half-recorded promise is the thing an outbox exists to prevent.
      const queued = await this.session.enqueueDelivery(events, effects, entityName);
      return { events: queued.events, effects: queued.effects };
    } catch (err) {
      // The queue is a second store and can fail on its own. Losing it must not lose the
      // run's own outcome, which is already written and already being returned.
      if (!this.quiet) {
        console.warn("[kerangka] Failed to record this run's events and effects:", err);
      }
      return null;
    }
  }

  /**
   * Settle what the dispatch managed: delivered effects are acknowledged, failures keep
   * their entry pending with a reason and a counted attempt.
   *
   * The queue's entries are in the same order as the effects that produced them, and
   * `UndeliveredEffect` carries the index of the effect it is about, so the two are matched
   * by position rather than by a second id scheme that could disagree.
   */
  private async settleDelivery(receipt: DeliveryReceipt | null, undelivered: UndeliveredEffect[]): Promise<void> {
    if (!receipt || !this.session) return;
    const failedAt = new Map(undelivered.map((failure) => [failure.index, failure.code]));

    for (const [index, entry] of receipt.effects.entries()) {
      const code = failedAt.get(index);
      if (code) await this.session.nackEffect(entry.id, code);
      else await this.session.ackEffect(entry.id);
    }
  }

  /**
   * Dispatch a run's effects with the queue open around it.
   *
   * Both action paths — HTTP and MCP — go through here, so neither can queue an event it
   * then drops: the MCP path used to dispatch and discard, which lost every event a tool
   * call emitted.
   */
  private async runWithDelivery(
    entityName: string,
    recordId: string | undefined,
    events: CloudEvent[] | undefined,
    effects: Effect[] | undefined,
    tenantId?: string
  ): Promise<UndeliveredEffect[]> {
    const receipt = await this.openDelivery(events, effects, entityName);
    const undelivered = await this.dispatchEffects(effects, entityName, recordId, tenantId);
    await this.settleDelivery(receipt, undelivered);
    return undelivered;
  }

  /**
   * Stores what an action or a transition made of `record`, which was read for it, and answers with
   * the record after it. The `delete` of the model removes the record; the answer is the one that was.
   */
  private storeChange(
    entityName: string,
    id: string,
    action: string,
    record: Record<string, unknown>,
    result: ExecutionResult,
    actor: ActorContext | undefined,
    depth?: number
  ): Promise<Record<string, unknown>> {
    const options = { ...this.writtenBy(actor), expectedVersion: versionRead(record) };
    const write = async () => {
      if (!this.engine.deletesRecord(entityName, action)) {
        return this.store.update<Record<string, unknown>>(entityName, id, result.record ?? record, options);
      }
      await this.store.delete(entityName, id, options);
      return record;
    };
    return this.storeRun(result, actor, write, depth);
  }

  /** Tells who watches what `storeChange` did. */
  private broadcastRun(
    entityName: string,
    id: string,
    action: string,
    before: Record<string, unknown>,
    after: Record<string, unknown>,
    tenantId: string | undefined
  ): void {
    if (this.engine.deletesRecord(entityName, action)) this.broadcastChange(entityName, { operation: "delete", id, tenantId }, [before]);
    else this.broadcastChange(entityName, { operation: "action", id, action, version: versionRead(after), tenantId }, [before, after]);
  }

  /**
   * Stores what a run changed, and with it the records its `create` statements made (ADR-0064) and
   * the jobs for the policies its events set off (ADR-0063). They are one transaction where the
   * scheduler keeps its jobs in the store: a change is not stored without the rest, and nothing
   * follows from a change that is not stored.
   *
   * @param actor Who ran it, in the tenant that everything belongs to.
   * @param depth How many reactions led to the run.
   */
  private async storeRun<R>(
    { events, effects }: Pick<ExecutionResult, "events" | "effects">,
    actor: ActorContext | undefined,
    write: () => Promise<R>,
    depth = 0
  ): Promise<R> {
    const tenantId = actor?.tenantId;
    const made = this.engine.createdRecords(effects, tenantId);
    if (!made.ok) throw new OutsideTenantError(made.code, made.reason);
    const reactions = this.enablePolicies ? this.policies.reactionsTo(events ?? [], tenantId, depth) : [];
    if (made.records.length === 0 && reactions.length === 0) return write();

    const { written, created } = await this.store.transaction(async () => {
      const written = await write();
      const created: { entity: string; record: Record<string, unknown> }[] = [];
      for (const { entity, record } of made.records) {
        const { key = "id" } = this.kir.entities[entity]!;
        const named = { ...record, [key]: record[key] || this.madeKey(entity) };
        created.push({ entity, record: await this.store.create<Record<string, unknown>>(entity, named, this.writtenBy(actor)) });
      }
      for (const reaction of reactions) await this.policies.plan(reaction);
      return { written, created };
    });
    for (const { entity, record } of created) this.broadcastCreated(entity, record, tenantId);
    return written;
  }

  /**
   * Runs a job that is due, as the system. What the model refuses is reported and not tried again;
   * any other failure throws, and the runner tries the job later.
   */
  async executeScheduledJob(job: ScheduledJob, now = new Date()): Promise<void> {
    if (this.schedules.isRun(job)) return this.schedules.start(job, now);

    const reaction = this.policies.reactionOf(job);
    const action = reaction?.action ?? (job.action || (job.name.includes(".") ? job.name : undefined));
    const [entityName, operation] = action?.split(".") ?? [];
    const id = reaction?.target ?? job.target;
    if (!entityName || !operation || !id) return;

    const { tenantId } = job;
    const actor = { id: "system", roles: ["system", "admin"], ...(tenantId === undefined ? {} : { tenantId }) };
    const input = ((job.payload as { input?: unknown } | null | undefined)?.input ?? {}) as Record<string, unknown>;
    const due = reaction
      ? `The policy '${reaction.policy}' reacts to '${reaction.event}': '${action}' was due on '${id}'`
      : `'${action}' was due on '${id}'`;
    try {
      // The event may come from an entity that belongs to no tenant.
      if (reaction) this.mcpRequireTenant(entityName, actor);
      const undone = await this.runAsSystem(entityName, operation, id, input, actor, reaction?.depth);
      // A schedule tries its records and a timer may come late. An event is there once.
      if (reaction && undone) this.warn(`${due} and is not done: ${undone}`);
    } catch (err) {
      // A version that changed under the job is the one refusal that may be none the next time.
      if (!isRefusal(err) || err instanceof VersionConflictError) throw err;
      this.warn(`${due} and is refused: ${err.message}`);
    }
  }

  /** Returns why it did nothing, where the record is not there or not in a state for it. */
  private async runAsSystem(
    entityName: string,
    operation: string,
    id: string,
    input: Record<string, unknown>,
    actor: ActorContext,
    depth?: number
  ): Promise<string | undefined> {
    const { tenantId } = actor;
    const { key = "id", actions, workflow } = this.kir.entities[entityName] ?? {};
    const declared = actions?.[operation] !== undefined || workflow?.transitions?.[operation] !== undefined;
    const read = () => this.store.get<Record<string, unknown>>(entityName, id, { tenantId });

    if (operation === "create" && workflow?.transitions?.create === undefined) {
      // Made by an earlier try of this job, which failed after that.
      if (await read()) return undefined;
      this.mcpRequireTenant(entityName, actor);
      const made = this.engine.newRecord(entityName, { ...input, [key]: id }, { actor, tenantId });
      if (!made.ok) return refusalOf({ code: made.code, message: `${made.code}: ${detailOf(made)}` });
      await this.storeNew(entityName, made, actor, depth);
      return undefined;
    }
    if (operation === "delete" && !declared) {
      const deleted = await this.writes.run(entityName, id, tenantId, async () => {
        const record = await read();
        if (!record) return undefined;
        this.mcpRequire(this.permit(entityName, "delete", actor, record));
        await this.store.delete(entityName, id, { ...this.writtenBy(actor), expectedVersion: versionRead(record) });
        return record;
      });
      if (deleted) this.broadcastChange(entityName, { operation: "delete", id, tenantId }, [deleted]);
      return undefined;
    }

    const change = await this.writes.run(entityName, id, tenantId, async () => {
      const record = await read();
      if (!record) return "There is no such record.";
      if (this.engine.deletesRecord(entityName, operation)) this.mcpRequire(this.permit(entityName, "delete", actor, record));
      const result = this.engine.run(entityName, operation, record, input, actor);
      if (!result.ok) return refusalOf(result);
      return { record, result, stored: await this.storeChange(entityName, id, operation, record, result, actor, depth) };
    });
    if (typeof change === "string") return change;
    const { record, result, stored } = change;
    await this.runWithDelivery(entityName, id, result.events, result.effects, tenantId);
    this.broadcastRun(entityName, id, operation, record, stored, tenantId);
    return undefined;
  }
}
