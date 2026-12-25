/**
 * Routes provided by Kerangka outside an application's declarative model.
 *
 * The route table and OpenAPI shapes live in the compiler package so the model emitter and
 * runtime server use the same paths, methods, and schemas. A CLI user may include all
 * operational routes in a generated contract; a running server includes queue routes only
 * when it has a session.
 *
 * The handler implementations stay in the server. A route name is recorded here so the
 * server's tests can verify that every declared handler exists without hiding control flow in
 * a table of closures.
 */

/** Whether a route can only work when the server was given a session to queue into. */

export type SessionNeed = "required" | "not-needed";

/** How the route's path is matched and how it is written in the document. */
export interface OperationalRoute {
  /** The OpenAPI path, with `{id}` for a path parameter. */
  path: string;
  /** The HTTP method. */
  method: "GET" | "POST";
  /**
   * The matcher, anchored. Built from `path` by `routePattern`, and stored so a caller never
   * has to reconstruct it — reconstructing it in two places is how the two drift.
   */
  pattern: RegExp;
  /** Whether the route requires a session, and so is absent from the document without one. */
  session: SessionNeed;
  /** The method on `KerangkaServer` that serves this route. */
  handler: string;
  /** The operation id, which is what a generated client names the method. */
  operationId: string;
  summary: string;
  description: string;
  /** A schema for the request body, when the route reads one. */
  requestBody?: Record<string, unknown>;
  /** Responses other than the success one, keyed by status. */
  errorResponses?: Record<string, string>;
  /** The error code returned when the route is called without a session it requires. */
  unavailableCode?: string;
  /** The detail message for that 501. */
  unavailableDetail?: string;
  tag: "host" | "mcp" | "uidl" | "meta";
  /**
   * Whether this route belongs in the served document, and why.
   *
   * This is a decision per route, not a rule, and the decision is not always "yes". A
   * generated client cannot call a route that returns a page for a person to look at, so
   * documenting `/playground` would add a method that returns a string of HTML and call it
   * API surface. The honest reason is written down here, which is what makes the claim
   * "the document describes the server" checkable rather than aspirational: a route is either
   * documented or it carries a reason it is not, and there is no third state to fall into.
   */
  document: { included: true } | { included: false; reason: string };
}

const param = (name: string, what: string) => ({
  name,
  in: "path",
  required: true,
  schema: { type: "string" },
  description: `Identifier of the queued ${what}.`
});

/** Turn `/api/events/{id}/ack` into a matcher that captures `id` and nothing else. */
function routePattern(path: string): RegExp {
  const source = path.replace(/\{(\w+)\}/g, "([^/]+)");
  return new RegExp(`^${source}$`);
}

const list = (what: "events" | "effects") => ({
  description: `The pending ${what}, oldest first.`,
  content: {
    "application/json": {
      schema: {
        type: "object",
        required: [what],
        properties: {
          [what]: {
            type: "array",
            items: { $ref: `#/components/schemas/${entrySchema(singular(what))}` }
          }
        }
      }
    }
  }
});

const single = (what: "event" | "effect") => ({
  description: `The ${what} as it now stands.`,
  content: {
    "application/json": {
      schema: {
        type: "object",
        required: [what],
        properties: { [what]: { $ref: `#/components/schemas/${entrySchema(what)}` } }
      }
    }
  }
});

/** The response key, and the schema each entry is described by. */
const singular = (what: "events" | "effects") => (what === "events" ? "event" : "effect");
const entrySchema = (what: "event" | "effect") => (what === "event" ? "OutboxEntry" : "HostEffectEntry");

/** The outbox entry, as `/api/events` returns it. */
const outboxEntry = {
  type: "object",
  required: ["id", "event", "state", "attempts"],
  properties: {
    id: { type: "string", description: "The CloudEvent id, which is also the outbox key." },
    event: { $ref: "#/components/schemas/CloudEvent" },
    entity: { type: "string", description: "The aggregate the run wrote, for a consumer that needs it." },
    state: { type: "string", enum: ["pending", "delivered"] },
    attempts: { type: "integer", minimum: 0 },
    lastError: { type: "string", description: "Why the last delivery attempt failed." },
    enqueuedAtRevision: { type: "integer" }
  },
  additionalProperties: false
};

/** The host-effect entry, as `/api/effects` returns it. */
const hostEffectEntry = {
  type: "object",
  required: ["id", "effect", "state", "attempts"],
  properties: {
    id: { type: "string" },
    effect: {
      type: "object",
      description: "The effect a host has to perform: a call, a notification, or a timer.",
      additionalProperties: true
    },
    state: { type: "string", enum: ["pending", "delivered"] },
    attempts: { type: "integer", minimum: 0 },
    lastError: { type: "string" },
    enqueuedAtRevision: { type: "integer" }
  },
  additionalProperties: false
};

/**
 * The UIDL document, as `/uidl/{docId}` returns it.
 *
 * `root` and everything under it is left open on purpose. A UIDL node's shape depends
 * entirely on its `type`, and enumerating the types here would mean this file has to be
 * updated whenever the UIDL projection gains one — a document schema that goes stale is
 * worse than a permissive one, because a stale schema rejects valid documents. The
 * `$schema` member is what a runtime validates against.
 */
const uidlDocumentSchema = {
  type: "object",
  description:
    "A UIDL screen document. See the UIDL document schema, which `$schema` points at.",
  required: ["version", "id", "name", "root"],
  properties: {
    $schema: { type: "string", format: "uri" },
    version: { type: "string", description: "The UIDL specification version." },
    id: { type: "string" },
    name: { type: "string" },
    route: { type: "string" },
    theme: { type: "string" },
    state: { type: "object", additionalProperties: true },
    dataSources: { type: "object", additionalProperties: true },
    root: { $ref: "#/components/schemas/UIDLNode" }
  },
  additionalProperties: true
};

const uidlNodeSchema = {
  type: "object",
  description:
    "A node in the UIDL tree. `type` decides the shape, so the members are open here; see " +
    "the UIDL document schema for the per-type shapes.",
  required: ["id", "type"],
  properties: {
    id: { type: "string" },
    type: { type: "string" },
    name: { type: "string" },
    props: { type: "object", additionalProperties: true },
    style: { type: "object", additionalProperties: true },
    children: { type: "array", items: { $ref: "#/components/schemas/UIDLNode" } },
    slots: { type: "object", additionalProperties: true },
    bindings: { type: "object", additionalProperties: true },
    events: { type: "object", additionalProperties: true }
  },
  additionalProperties: true
};

const nackBody = {
  required: false,
  content: {
    "application/json": {
      schema: {
        type: "object",
        properties: { error: { type: "string", description: "Why the attempt failed." } }
      }
    }
  }
};

const unavailable = (code: string, detail: string) => ({ code, detail });

/**
 * Every operational route, in one place.
 *
 * Read the order as the order a host would: find out what tools exist, call one, then drain
 * the events and effects it left behind and settle them.
 */
const ROUTE_SPECS: Array<Omit<OperationalRoute, "pattern">> = [
  {
    path: "/api/mcp/tools",
    method: "GET",
    session: "not-needed",
    handler: "handleMcpTools",
    operationId: "list_mcp_tools",
    tag: "mcp",
    document: { included: true },
    summary: "List the MCP tools this model exposes",
    description: "One tool per entity action, plus `list_<entity>` and `get_<entity>`."
  },
  {
    path: "/api/mcp/call",
    method: "POST",
    session: "not-needed",
    handler: "handleMcpCallRoute",
    operationId: "call_mcp_tool",
    tag: "mcp",
    document: { included: true },
    summary: "Invoke an MCP tool",
    description:
      "Runs a model action through the tool interface. The result is the same envelope an " +
      "HTTP action returns, including `effectsFailed` when a host effect was not delivered. " +
      "Who calls is the principal of the request; `actorId`, `roles` and `tenantId` in the arguments name nobody.",
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: {
            type: "object",
            required: ["name"],
            properties: {
              name: { type: "string", description: "The tool name." },
              arguments: { type: "object", additionalProperties: true }
            }
          }
        }
      }
    }
  },
  {
    path: "/api/events",
    method: "GET",
    session: "required",
    handler: "handleListEvents",
    operationId: "list_pending_events",
    tag: "host",
    document: { included: true },
    summary: "List the events waiting to be delivered",
    description:
      "Entries a run promised and no host has settled yet. A `nack` keeps an entry here " +
      "with its attempt counted, so nothing is lost by a failed delivery.",
    unavailableCode: "EVENT_OUTBOX_UNAVAILABLE",
    unavailableDetail:
      "This server was started without a session, so emitted events are returned in the " +
      "action response but not queued. Start it with a session to drain them."
  },
  {
    path: "/api/events/{id}/ack",
    method: "POST",
    session: "required",
    handler: "handleEventSettlement",
    operationId: "ack_event",
    tag: "host",
    document: { included: true },
    summary: "Record that a host delivered the event",
    description:
      "Marks the entry delivered. It stays as history rather than being deleted, so a " +
      "duplicate acknowledgement is visible instead of silent.",
    errorResponses: { "404": "No queued event with that id." },
    unavailableCode: "EVENT_OUTBOX_UNAVAILABLE",
    unavailableDetail: "This server was started without a session, so there is no outbox to acknowledge."
  },
  {
    path: "/api/events/{id}/nack",
    method: "POST",
    session: "required",
    handler: "handleEventSettlement",
    operationId: "nack_event",
    tag: "host",
    document: { included: true },
    summary: "Record that a host could not deliver the event",
    description:
      "Keeps the entry pending for another attempt and counts it. The optional `error` " +
      "body is the host's reason, for the operator.",
    requestBody: nackBody,
    errorResponses: { "404": "No queued event with that id." },
    unavailableCode: "EVENT_OUTBOX_UNAVAILABLE",
    unavailableDetail: "This server was started without a session, so there is no outbox to acknowledge."
  },
  {
    path: "/api/effects",
    method: "GET",
    session: "required",
    handler: "handleListEffects",
    operationId: "list_pending_effects",
    tag: "host",
    document: { included: true },
    summary: "List the host effects waiting to be performed",
    description:
      "The drain for undelivered effects. Only useful when the server was given a session " +
      "to queue them into.",
    unavailableCode: "EFFECT_QUEUE_UNAVAILABLE",
    unavailableDetail:
      "This server was started without a session, so host effects are reported in the " +
      "action response but not queued. Start it with a session to drain them."
  },
  {
    path: "/api/effects/{id}/ack",
    method: "POST",
    session: "required",
    handler: "handleEffectSettlement",
    operationId: "ack_effect",
    tag: "host",
    document: { included: true },
    summary: "Record that a host performed the effect",
    description:
      "Marks the effect delivered. It stays as history rather than being deleted, so a " +
      "duplicate acknowledgement is visible instead of silent.",
    errorResponses: { "404": "No queued effect with that id." },
    unavailableCode: "EFFECT_QUEUE_UNAVAILABLE",
    unavailableDetail:
      "This server was started without a session, so there is no effect queue to acknowledge."
  },
  {
    path: "/api/effects/{id}/nack",
    method: "POST",
    session: "required",
    handler: "handleEffectSettlement",
    operationId: "nack_effect",
    tag: "host",
    document: { included: true },
    summary: "Record that a host could not perform the effect",
    description:
      "Keeps the effect pending for another attempt and counts it. The optional `error` " +
      "body is the host's reason, for the operator.",
    requestBody: nackBody,
    errorResponses: { "404": "No queued effect with that id." },
    unavailableCode: "EFFECT_QUEUE_UNAVAILABLE",
    unavailableDetail:
      "This server was started without a session, so there is no effect queue to acknowledge."
  },
  {
    path: "/",
    method: "GET",
    session: "not-needed",
    handler: "handlePlayground",
    operationId: "get_playground",
    tag: "meta",
    summary: "The playground page",
    description:
      "A page for a person, not an API. It is here because the server serves it, and it is " +
      "not in the document because a generated client calling it would receive a string of " +
      "HTML and have nothing useful to do with it.",
    document: {
      included: false,
      reason:
        "Serves an HTML page for a person. A generated client method for it would return a " +
        "string of markup, which is not API surface."
    }
  },
  {
    path: "/playground",
    method: "GET",
    session: "not-needed",
    handler: "handlePlayground",
    operationId: "get_playground_alias",
    tag: "meta",
    summary: "The playground page, at its second address",
    description:
      "The same page as `/`. It is a separate entry rather than a second path on one " +
      "operation so that a client generating from the document can see both addresses, " +
      "which is what the server really answers.",
    document: {
      included: false,
      reason:
        "Serves the same HTML page as `/`, for the same reason: it is a page for a person, " +
        "not API surface."
    }
  },
  {
    path: "/docs",
    method: "GET",
    session: "not-needed",
    handler: "handleApiPage",
    operationId: "get_api_page",
    tag: "meta",
    summary: "The API reference page",
    description:
      "This document written out for a person, with a form that sends each request. A server started with `apiPage: false` answers 404.",
    document: {
      included: false,
      reason:
        "Serves an HTML page that is made from this document, for a person. A generated client " +
        "method for it would return markup, which is not API surface."
    }
  },
  {
    path: "/app",
    method: "GET",
    session: "not-needed",
    handler: "handleAppPage",
    operationId: "get_app_page",
    tag: "meta",
    summary: "The app page",
    description:
      "The model's screens, rendered and working. Served only by a server started with the app page, as `kerangka dev` does; otherwise it is a 404.",
    document: {
      included: false,
      reason:
        "Serves part of a page for a person: HTML, or a script or style it loads. A generated " +
        "client method for it would return markup or code, which is not API surface."
    }
  },
  {
    path: "/app/",
    method: "GET",
    session: "not-needed",
    handler: "handleAppPage",
    operationId: "get_app_page_slash",
    tag: "meta",
    summary: "The app page, with a trailing slash",
    description:
      "The same page as `/app`.",
    document: {
      included: false,
      reason:
        "Serves part of a page for a person: HTML, or a script or style it loads. A generated " +
        "client method for it would return markup or code, which is not API surface."
    }
  },
  {
    path: "/app/assets/{file}",
    method: "GET",
    session: "not-needed",
    handler: "handleAppAsset",
    operationId: "get_app_asset",
    tag: "meta",
    summary: "A script or style of the app page",
    description:
      "One built file of the app page. Served only by a server started with the app page.",
    document: {
      included: false,
      reason:
        "Serves part of a page for a person: HTML, or a script or style it loads. A generated " +
        "client method for it would return markup or code, which is not API surface."
    }
  },
  {
    path: "/openapi.json",
    method: "GET",
    session: "not-needed",
    handler: "handleOpenApi",
    operationId: "get_openapi",
    tag: "meta",
    summary: "This document",
    description: "The served OpenAPI document, which is what a client generator reads.",
    document: {
      included: false,
      reason:
        "It is this document. A path item inside it would have to describe a document whose " +
        "own content is what is being described, and every generator would then emit a " +
        "method whose result is the schema of the method."
    }
  },
  {
    path: "/schema.graphql",
    method: "GET",
    session: "not-needed",
    handler: "handleGraphQLSchema",
    operationId: "get_graphql_schema",
    tag: "meta",
    summary: "The GraphQL schema, as SDL",
    description:
      "The GraphQL type system for this model, in SDL. Text, not JSON, and generated from " +
      "the model rather than served as data.",
    document: {
      included: false,
      reason:
        "Returns SDL text rather than JSON. The GraphQL schema is the contract for a GraphQL " +
        "client, which generates itself from this endpoint; describing it inside the OpenAPI " +
        "document would describe the description."
    }
  },
  {
    path: "/uidl",
    method: "GET",
    session: "not-needed",
    handler: "handleListUidl",
    operationId: "list_uidl_documents",
    tag: "uidl",
    summary: "List the static UIDL documents this model projects to",
    description:
      "One document per declared list or form view, plus scaffolds. Dashboard views are not " +
      "in this list: a static document cannot compute their figures. They are served at " +
      "GET /screens/{viewId}.",
    document: { included: true }
  },
  {
    path: "/uidl/{docId}",
    method: "GET",
    session: "not-needed",
    handler: "handleUidlDocument",
    operationId: "get_uidl_document",
    tag: "uidl",
    summary: "Fetch one static UIDL document",
    description:
      "The document a UIDL runtime renders for a list or a form. Its `$schema` member points " +
      "at the UIDL document schema. A dashboard id answers 307 to GET /screens/{docId}, where " +
      "the figures are computed for the caller. A static document is not returned for it, " +
      "because that document showed the first row as a sum and dropped a where it could not lower.",
    errorResponses: { "404": "No UIDL document with that id." },
    document: { included: true }
  },
  {
    path: "/screens",
    method: "GET",
    session: "not-needed",
    handler: "handleListScreens",
    operationId: "list_screens",
    tag: "uidl",
    summary: "List the screens compiled per request through UIDL page recipes",
    description:
      "Each dashboard view, and one list screen and one form screen per entity view (declared or " +
      "scaffolded), compiled through uidl-runtime's recipes when asked for (ADR-0045). `landing` is " +
      "the first navigation entry the caller's roles see (ADR-0052), or null when it sees none; " +
      "opening it is still authorized by the entity's permissions.",
    document: { included: true }
  },
  {
    path: "/screens/{viewId}",
    method: "GET",
    session: "not-needed",
    handler: "handleScreen",
    operationId: "get_screen",
    tag: "uidl",
    summary: "Compile a dashboard, a list screen, or the create form of a form view",
    description:
      "A dashboard view compiles with the caller's figures: each KPI aggregates the records the " +
      "caller may read, and a KPI over an entity the caller may not read is left out. A list view " +
      "compiles to its list screen; a form view compiles to an empty create form. The caller must " +
      "hold the read permission (list) or the create permission (form).",
    errorResponses: { "403": "The actor may not read or create this entity.", "404": "No screen with that id." },
    document: { included: true }
  },
  {
    path: "/screens/{viewId}/{id}",
    method: "GET",
    session: "not-needed",
    handler: "handleRecordScreen",
    operationId: "get_record_screen",
    tag: "uidl",
    summary: "Compile the edit form of one record",
    description:
      "The form carries the record's fields and its version, so a save is checked for " +
      "concurrent changes. The record is embedded only when the actor may read it: its read " +
      "permission and its read filter both apply.",
    errorResponses: {
      "403": "The actor may not read this record.",
      "404": "No form screen with that id, or no record with that id."
    },
    document: { included: true }
  }
];

/** The table, with each route's matcher built once. */
export const OPERATIONAL_ROUTES: readonly OperationalRoute[] = ROUTE_SPECS.map((spec) => ({
  ...spec,
  pattern: routePattern(spec.path)
}));

/**
 * The routes this deployment can actually serve.
 *
 * A route that needs a session and has none is excluded rather than included-and-501: a path
 * this deployment cannot serve should not be advertised. A client that guesses it still gets
 * the 501 below, and the README says so.
 */
export function servedRoutes(withQueues: boolean): readonly OperationalRoute[] {
  return OPERATIONAL_ROUTES.filter((route) => withQueues || route.session === "not-needed");
}

/**
 * Find the route serving a request, if this deployment serves one.
 *
 * Returns the captures in `params`, so the caller does not re-run the pattern to get the id —
 * re-running it is how a matcher and a path template come to disagree.
 */
export function matchRoute(
  pathname: string,
  method: string,
  withQueues: boolean
): { route: OperationalRoute; params: string[] } | null {
  for (const route of servedRoutes(withQueues)) {
    if (route.method !== method) continue;
    const match = route.pattern.exec(pathname);
    if (match) return { route, params: match.slice(1) };
  }
  return null;
}

/**
 * The 501 a route returns when it needs a session and the server has none.
 *
 * Kept beside the route so the code and the message cannot disagree — the message tells a
 * host how to fix it, and a mismatched code is the thing a client matches on.
 */
export function unavailableFor(route: OperationalRoute): { code: string; detail: string } {
  return unavailable(
    route.unavailableCode ?? "NOT_AVAILABLE",
    route.unavailableDetail ?? "This server was not configured for this route."
  );
}

/**
 * The operational paths and schemas to merge into a model-generated document.
 *
 * Built from the same table the runtime router matches against, so generated contracts and the
 * running server cannot drift on operational route paths or schemas.
 */
export function operationalOpenAPI(withQueues: boolean): {
  paths: Record<string, unknown>;
  schemas: Record<string, unknown>;
} {
  const paths: Record<string, unknown> = {};

  for (const route of servedRoutes(withQueues)) {
    // A route excluded from the document carries its reason on the table; it is served
    // either way. The two are separate questions and were previously one.
    if (!route.document.included) continue;
    const existing = (paths[route.path] ?? {}) as Record<string, unknown>;
    const parameters = route.path.includes("{")
      ? [param((/\{(\w+)\}/.exec(route.path) as RegExpExecArray)[1] as string, route.tag)]
      : undefined;

    const responses: Record<string, unknown> = {};
    if (route.path === "/api/events" || route.path === "/api/effects") {
      responses["200"] = list(route.path === "/api/events" ? "events" : "effects");
    } else if (route.path === "/api/mcp/tools") {
      responses["200"] = {
        description: "The tools this server offers.",
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["tools"],
              properties: {
                tools: { type: "array", items: { type: "object", additionalProperties: true } }
              }
            }
          }
        }
      };
    } else if (route.path === "/api/mcp/call") {
      responses["200"] = {
        description: "The tool result.",
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["content"],
              properties: {
                content: { type: "array", items: { type: "object", additionalProperties: true } },
                isError: { type: "boolean" }
              }
            }
          }
        }
      };
    } else if (route.path === "/screens") {
      responses["200"] = {
        description: "The screens this model compiles per request.",
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["screens"],
              properties: {
                screens: {
                  type: "array",
                  items: {
                    type: "object",
                    required: ["id", "kind", "entity", "route"],
                    properties: {
                      id: { type: "string" },
                      kind: { type: "string", enum: ["list", "form"] },
                      entity: { type: "string" },
                      route: { type: "string" },
                      references: {
                        description: "A list only: the references its columns show by name.",
                        type: "array",
                        items: {
                          type: "object",
                          required: ["field", "entity", "fields"],
                          properties: {
                            field: { type: "string" },
                            entity: { type: "string" },
                            fields: { type: "array", items: { type: "string" } }
                          }
                        }
                      }
                    }
                  }
                },
                landing: {
                  description: "Where the caller lands: its first visible navigation entry (ADR-0052).",
                  oneOf: [
                    {
                      type: "object",
                      required: ["view", "route"],
                      properties: { view: { type: "string" }, route: { type: "string" } }
                    },
                    { type: "null" }
                  ]
                }
              }
            }
          }
        }
      };
    } else if (route.path === "/uidl") {
      responses["200"] = {
        description: "The document ids this model projects to.",
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["documents"],
              properties: { documents: { type: "array", items: { type: "string" } } }
            }
          }
        }
      };
    } else if (route.tag === "uidl") {
      responses["200"] = {
        description: "The UIDL document.",
        content: {
          "application/json": { schema: { $ref: "#/components/schemas/UIDLDocument" } }
        }
      };
    } else if (route.tag === "host") {
      const what = route.path.startsWith("/api/events") ? "event" : "effect";
      responses["200"] = single(what);
    }

    if (route.path === "/uidl/{docId}") {
      responses["307"] = {
        description:
          "This id is a dashboard view. Its figures are computed for the caller at GET /screens/{docId}.",
        headers: {
          Location: {
            description: "The screen that computes this dashboard.",
            schema: { type: "string" }
          }
        }
      };
    }

    for (const [status, description] of Object.entries(route.errorResponses ?? {})) {
      responses[status] = problem(description);
    }

    const operation: Record<string, unknown> = {
      operationId: route.operationId,
      summary: route.summary,
      description: route.description,
      tags: [route.tag],
      responses
    };
    if (route.requestBody) operation.requestBody = route.requestBody;
    if (parameters) existing.parameters = parameters;
    existing[route.method.toLowerCase()] = operation;
    paths[route.path] = existing;
  }

  return {
    paths,
    schemas: {
      CloudEvent: {
        type: "object",
        description: "A CloudEvent 1.0 envelope; unknown members are extension attributes.",
        required: ["specversion", "id", "source", "type", "time", "datacontenttype", "data"],
        properties: {
          specversion: { type: "string", const: "1.0" },
          id: { type: "string" },
          source: { type: "string" },
          type: { type: "string" },
          time: { type: "string", format: "date-time" },
          datacontenttype: { type: "string", const: "application/json" },
          data: { type: "object", additionalProperties: true }
        },
        additionalProperties: true
      },
      UIDLDocument: uidlDocumentSchema,
      UIDLNode: uidlNodeSchema,
      ...(withQueues ? { OutboxEntry: outboxEntry, HostEffectEntry: hostEffectEntry } : {})
    }
  };
}

const problem = (description: string) => ({
  description,
  content: {
    "application/problem+json": {
      schema: { $ref: "#/components/schemas/ProblemDetails" }
    }
  }
});


/**
 * Merge the routes described by the shared route table into a model OpenAPI document.
 * Fail on path or schema collisions instead of silently replacing a model contract.
 */
export function withOperationalRoutes(
  spec: Record<string, unknown>,
  withQueues: boolean
): Record<string, unknown> {
  const extra = operationalOpenAPI(withQueues);
  const paths = (spec.paths ?? {}) as Record<string, unknown>;
  const components = (spec.components ?? {}) as Record<string, unknown>;
  const schemas = (components.schemas ?? {}) as Record<string, unknown>;
  const mergedPaths: Record<string, unknown> = { ...paths };
  const mergedSchemas: Record<string, unknown> = { ...schemas };

  const schemaNames = new Map<string, string>();
  const reservedNames = new Set([...Object.keys(mergedSchemas), ...Object.keys(extra.schemas)]);
  for (const name of Object.keys(extra.schemas)) {
    if (Object.hasOwn(mergedSchemas, name)) {
      let replacement = "Kerangka" + name;
      while (reservedNames.has(replacement)) replacement = "Kerangka" + replacement;
      schemaNames.set(name, replacement);
      reservedNames.add(replacement);
    }
  }

  const rewriteRefs = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(rewriteRefs);
    if (value === null || typeof value !== "object") return value;
    const entries = Object.entries(value as Record<string, unknown>).map(([key, child]) => {
      if (key === "$ref" && typeof child === "string") {
        const prefix = "#/components/schemas/";
        if (child.startsWith(prefix)) {
          const name = child.slice(prefix.length);
          return [key, prefix + (schemaNames.get(name) ?? name)];
        }
      }
      return [key, rewriteRefs(child)];
    });
    return Object.fromEntries(entries);
  };

  for (const [path, pathItem] of Object.entries(extra.paths)) {
    const existing = (mergedPaths[path] ?? {}) as Record<string, unknown>;
    const additions = rewriteRefs(pathItem) as Record<string, unknown>;
    const mergedItem: Record<string, unknown> = { ...existing };
    for (const [method, operation] of Object.entries(additions)) {
      if (Object.hasOwn(existing, method)) {
        throw new Error(
          "Operational OpenAPI route " + method.toUpperCase() + " " + path +
          " conflicts with the model-generated contract."
        );
      }
      mergedItem[method] = operation;
    }
    mergedPaths[path] = mergedItem;
  }

  for (const [name, schema] of Object.entries(extra.schemas)) {
    mergedSchemas[schemaNames.get(name) ?? name] = rewriteRefs(schema);
  }

  return {
    ...spec,
    paths: mergedPaths,
    components: {
      ...components,
      schemas: mergedSchemas
    }
  };
}
