/**
 * The REST endpoints the compiler generated, read from its OpenAPI contract.
 *
 * The contract is the truth for what the API serves: the canvas draws what the
 * generator wrote, and never invents a route the server would not answer.
 */

export type EndpointKind = "list" | "create" | "get" | "update" | "delete" | "stream" | "action" | "other";

export interface Endpoint {
  id: string;
  method: string;
  path: string;
  entity: string;
  kind: EndpointKind;
  /** The transition or action an action endpoint runs. */
  operation?: string;
  summary: string;
  responses: string[];
  hasBody: boolean;
  query: string[];
}

const METHODS = ["get", "post", "put", "patch", "delete"] as const;

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

function classify(method: string, path: string): { kind: EndpointKind; operation?: string } {
  const action = /\/actions\/([^/{}]+)$/.exec(path);
  if (action && method === "post") return { kind: "action", operation: decodeURIComponent(action[1]!) };
  if (method === "get" && path.endsWith("/events")) return { kind: "stream" };
  const byId = /\/\{[^/]+\}$/.test(path);
  if (byId) {
    if (method === "get") return { kind: "get" };
    if (method === "put" || method === "patch") return { kind: "update" };
    if (method === "delete") return { kind: "delete" };
  } else {
    if (method === "get") return { kind: "list" };
    if (method === "post") return { kind: "create" };
  }
  return { kind: "other" };
}

export function readEndpoints(openapi: string): Endpoint[] {
  let document: unknown;
  try {
    document = JSON.parse(openapi);
  } catch {
    return [];
  }
  if (!isRecord(document) || !isRecord(document.paths)) return [];
  const endpoints: Endpoint[] = [];
  for (const [path, item] of Object.entries(document.paths)) {
    if (!isRecord(item)) continue;
    for (const method of METHODS) {
      const operation = item[method];
      if (!isRecord(operation)) continue;
      const tags = Array.isArray(operation.tags) ? operation.tags.filter((tag): tag is string => typeof tag === "string") : [];
      const parameters = Array.isArray(operation.parameters) ? operation.parameters.filter(isRecord) : [];
      const { kind, operation: name } = classify(method, path);
      endpoints.push({
        id: typeof operation.operationId === "string" ? operation.operationId : `${method.toUpperCase()} ${path}`,
        method: method.toUpperCase(),
        path,
        entity: tags[0] ?? "Other",
        kind,
        operation: name,
        summary: typeof operation.summary === "string" ? operation.summary : "",
        responses: isRecord(operation.responses) ? Object.keys(operation.responses) : [],
        hasBody: isRecord(operation.requestBody),
        query: parameters.filter((parameter) => parameter.in === "query" && typeof parameter.name === "string").map((parameter) => parameter.name as string),
      });
    }
  }
  return endpoints;
}

/** Endpoints grouped by the entity they serve, in contract order. */
export function groupEndpoints(endpoints: readonly Endpoint[]): Array<{ entity: string; endpoints: Endpoint[] }> {
  const groups = new Map<string, Endpoint[]>();
  for (const endpoint of endpoints) {
    const group = groups.get(endpoint.entity) ?? [];
    group.push(endpoint);
    groups.set(endpoint.entity, group);
  }
  return [...groups].map(([entity, items]) => ({ entity, endpoints: items }));
}

const STATUS_TEXT: Record<string, string> = {
  "200": "OK",
  "201": "Created",
  "204": "No content",
  "400": "Invalid input",
  "401": "Not signed in",
  "403": "Not allowed",
  "404": "Not found",
  "409": "Conflict",
  "422": "Unprocessable",
};

export function statusText(status: string): string {
  return STATUS_TEXT[status] ?? "Response";
}
