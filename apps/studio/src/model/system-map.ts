import type { ScreenInfo } from "../../../../packages/studio-server/src/contracts.js";
import type { Endpoint } from "./endpoints.js";
import type { Erd } from "./erd.js";
import type { Model } from "./source.js";

/**
 * The whole system on one canvas: screens, the API they call, and the tables behind it.
 *
 * A screen links to an API group only when the model says which entity it shows, and an
 * API group links to a table only when that entity is stored. Nothing is linked by name
 * guessing.
 */

export interface MapScreen {
  id: string;
  label: string;
  route: string;
  kind: ScreenInfo["kind"];
  entity?: string;
}

export interface MapApi {
  entity: string;
  count: number;
  methods: Array<{ method: string; count: number }>;
  actions: string[];
}

export interface MapTable {
  entity: string;
  table: string;
  columns: number;
}

export interface MapLink {
  id: string;
  from: string;
  to: string;
  kind: "calls" | "stores";
}

export interface SystemMap {
  screens: MapScreen[];
  apis: MapApi[];
  tables: MapTable[];
  links: MapLink[];
}

export const screenNode = (id: string) => `screen:${id}`;
export const apiNode = (entity: string) => `api:${entity}`;
export const tableNode = (entity: string) => `table:${entity}`;

const unescapePointer = (segment: string) => segment.replace(/~1/g, "/").replace(/~0/g, "~");

/**
 * The entity a screen shows. A form screen names it; any other generated screen points at
 * its view (`/views/<name>`) or, without one, at the entity itself (`/entities/<name>`).
 */
export function screenEntity(screen: ScreenInfo, model: Model): string | undefined {
  if (screen.entity) return screen.entity;
  const [, root, name, ...rest] = (screen.pointer ?? "").split("/");
  if (rest.length || name === undefined || name === "") return undefined;
  const key = unescapePointer(name);
  if (root === "views") return model.views.find((view) => view.name === key)?.entity;
  if (root === "entities" && screen.kind !== "authored") return key;
  return undefined;
}

export function buildSystemMap(screens: readonly ScreenInfo[], model: Model, endpoints: readonly Endpoint[], erd: Erd): SystemMap {
  const mapScreens: MapScreen[] = screens.map((screen) => ({
    id: screen.id,
    label: screen.label,
    route: screen.route,
    kind: screen.kind,
    entity: screenEntity(screen, model),
  }));

  const apis = new Map<string, MapApi>();
  for (const endpoint of endpoints) {
    const api = apis.get(endpoint.entity) ?? { entity: endpoint.entity, count: 0, methods: [], actions: [] };
    api.count += 1;
    const method = api.methods.find((item) => item.method === endpoint.method);
    if (method) method.count += 1;
    else api.methods.push({ method: endpoint.method, count: 1 });
    if (endpoint.kind === "action" && endpoint.operation) api.actions.push(endpoint.operation);
    apis.set(endpoint.entity, api);
  }

  const tables: MapTable[] = erd.tables.map((table) => ({
    entity: table.entity,
    table: table.table,
    columns: table.columns.length,
  }));
  const stored = new Set(tables.map((table) => table.entity));

  const links: MapLink[] = [];
  for (const screen of mapScreens) {
    if (screen.entity && apis.has(screen.entity)) {
      links.push({ id: `${screenNode(screen.id)}->${apiNode(screen.entity)}`, from: screenNode(screen.id), to: apiNode(screen.entity), kind: "calls" });
    }
  }
  for (const api of apis.values()) {
    if (stored.has(api.entity)) {
      links.push({ id: `${apiNode(api.entity)}->${tableNode(api.entity)}`, from: apiNode(api.entity), to: tableNode(api.entity), kind: "stores" });
    }
  }
  return { screens: mapScreens, apis: [...apis.values()], tables, links };
}
