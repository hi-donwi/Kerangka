import { useEffect, useMemo, useState } from "react";
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  applyNodeChanges,
  type Edge,
  type Node,
  type NodeChange,
  type NodeProps,
} from "@xyflow/react";
import { ApiIcon, ArrowIcon, DatabaseIcon, ScreenIcon } from "../icons";
import { mapKey } from "../layout-keys";
import { flowScreenId } from "../model/frontend";
import { apiNode, buildSystemMap, screenNode, tableNode, type MapApi, type MapScreen, type MapTable } from "../model/system-map";
import { Empty, MethodBadge, PanelHeader, Tag, count } from "../ui";
import type { Workspace } from "./workspace";

type ScreenData = { screen: MapScreen; selected: boolean };
type ApiData = { api: MapApi; selected: boolean };
type TableData = { table: MapTable; selected: boolean };
type MapNode = Node<ScreenData, "screen"> | Node<ApiData, "api"> | Node<TableData, "table">;

function ScreenCard({ data }: NodeProps<Node<ScreenData, "screen">>) {
  const { screen } = data;
  return (
    <div className={`card card-screen ${data.selected ? "is-selected" : ""}`}>
      <div className="card-kind">
        <ScreenIcon size={14} />
        <span>Screen</span>
        <Tag>{screen.kind}</Tag>
      </div>
      <div className="card-title">{screen.label}</div>
      <code className="card-sub">{screen.route}</code>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}

function ApiCard({ data }: NodeProps<Node<ApiData, "api">>) {
  const { api } = data;
  return (
    <div className={`card card-api ${data.selected ? "is-selected" : ""}`}>
      <Handle type="target" position={Position.Left} />
      <div className="card-kind">
        <ApiIcon size={14} />
        <span>API</span>
      </div>
      <div className="card-title">{api.entity}</div>
      <div className="card-sub">{count(api.count, "endpoint")}</div>
      <div className="method-row">
        {api.methods.map((item) => (
          <span key={item.method} className="method-count">
            <MethodBadge method={item.method} />
            <span>{item.count}</span>
          </span>
        ))}
      </div>
      {api.actions.length ? <div className="card-foot">Actions: {api.actions.join(", ")}</div> : null}
      <Handle type="source" position={Position.Right} />
    </div>
  );
}

function TableCard({ data }: NodeProps<Node<TableData, "table">>) {
  const { table } = data;
  return (
    <div className={`card card-table ${data.selected ? "is-selected" : ""}`}>
      <Handle type="target" position={Position.Left} />
      <div className="card-kind">
        <DatabaseIcon size={14} />
        <span>Table</span>
      </div>
      <div className="card-title">{table.entity}</div>
      <code className="card-sub">{table.table}</code>
      <div className="card-foot">{count(table.columns, "column")}</div>
    </div>
  );
}

const nodeTypes = { screen: ScreenCard, api: ApiCard, table: TableCard };

const COLUMN_X = { screen: 0, api: 340, table: 680 };
const ROW = { screen: 112, api: 180, table: 130 }; // Per column: one shared pitch shrinks the map.

export function MapView({ workspace }: { workspace: Workspace }) {
  const { model, endpoints, erd, inspection, layout } = workspace;
  const map = useMemo(() => buildSystemMap(inspection?.screens ?? [], model, endpoints, erd), [inspection, model, endpoints, erd]);
  const [selected, setSelected] = useState<string | null>(null);
  const [nodes, setNodes] = useState<MapNode[]>([]);

  useEffect(() => {
    const place = (id: string, column: keyof typeof COLUMN_X, index: number) =>
      layout.positions[mapKey(id)] ?? { x: COLUMN_X[column], y: index * ROW[column] };
    setNodes([
      ...map.screens.map((screen, index): MapNode => ({
        id: screenNode(screen.id),
        type: "screen",
        position: place(screenNode(screen.id), "screen", index),
        data: { screen, selected: false },
      })),
      ...map.apis.map((api, index): MapNode => ({
        id: apiNode(api.entity),
        type: "api",
        position: place(apiNode(api.entity), "api", index),
        data: { api, selected: false },
      })),
      ...map.tables.map((table, index): MapNode => ({
        id: tableNode(table.entity),
        type: "table",
        position: place(tableNode(table.entity), "table", index),
        data: { table, selected: false },
      })),
    ]);
    // Positions are read when the map is rebuilt; a drag updates the node directly.
  }, [map, layout.loaded]);

  const shown = useMemo(
    () => nodes.map((node) => ({ ...node, data: { ...node.data, selected: node.id === selected } }) as MapNode),
    [nodes, selected],
  );
  const edges = useMemo<Edge[]>(
    () =>
      map.links.map((link) => ({
        id: link.id,
        source: link.from,
        target: link.to,
        label: link.kind,
        type: "smoothstep",
        className: `edge-${link.kind}`,
        markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
      })),
    [map],
  );

  const empty = !map.screens.length && !map.apis.length && !map.tables.length;
  return (
    <div className="view view-split">
      <section className="canvas-panel" aria-label="System map">
        <div className="canvas-head">
          <div>
            <p className="eyebrow">System map</p>
            <h1>How the app fits together</h1>
          </div>
          <p className="canvas-stats">
            <span>{count(map.screens.length, "screen")}</span>
            <span>{count(endpoints.length, "endpoint")}</span>
            <span>{count(map.tables.length, "table")}</span>
          </p>
        </div>
        {empty ? (
          <Empty title="Nothing to map yet">Add a table on the Data canvas. Its API and screens appear here as the model grows.</Empty>
        ) : (
          <div className="flow" data-testid="map-canvas">
            <ReactFlow
              nodes={shown}
              edges={edges}
              nodeTypes={nodeTypes}
              onNodesChange={(changes: NodeChange<MapNode>[]) => setNodes((current) => applyNodeChanges(changes, current))}
              onNodeDragStop={(_, node) => layout.move(mapKey(node.id), node.position)}
              onNodeClick={(_, node) => setSelected(node.id)}
              onPaneClick={() => setSelected(null)}
              fitView
              fitViewOptions={{ padding: 0.2, maxZoom: 1 }}
              minZoom={0.3}
              proOptions={{ hideAttribution: true }}
              nodesConnectable={false}
            >
              <Background gap={20} size={1} />
              <Controls showInteractive={false} />
            </ReactFlow>
          </div>
        )}
        <ul className="chip-list" aria-label="Map items">
          {map.screens.map((screen) => (
            <li key={screen.id}>
              <button type="button" onClick={() => setSelected(screenNode(screen.id))}>
                Screen {screen.label}
              </button>
            </li>
          ))}
          {map.apis.map((api) => (
            <li key={api.entity}>
              <button type="button" onClick={() => setSelected(apiNode(api.entity))}>
                API {api.entity}
              </button>
            </li>
          ))}
          {map.tables.map((table) => (
            <li key={table.entity}>
              <button type="button" onClick={() => setSelected(tableNode(table.entity))}>
                Table {table.entity}
              </button>
            </li>
          ))}
        </ul>
      </section>
      <aside className="inspector" aria-label="Map details">
        <MapDetails workspace={workspace} selected={selected} map={map} />
      </aside>
    </div>
  );
}

function MapDetails({ workspace, selected, map }: { workspace: Workspace; selected: string | null; map: ReturnType<typeof buildSystemMap> }) {
  if (!selected) {
    return (
      <>
        <PanelHeader eyebrow="Map" title="Pick a card" />
        <div className="panel-body">
          <p className="muted">
            Screens call the API, and the API stores rows in tables. Pick a card to see what it holds, then open it on its own
            canvas.
          </p>
          <ol className="legend">
            <li>
              <ScreenIcon size={14} /> Screens come from the views and authored pages.
            </li>
            <li>
              <ApiIcon size={14} /> API groups are the generated REST endpoints.
            </li>
            <li>
              <DatabaseIcon size={14} /> Tables are the generated PostgreSQL schema.
            </li>
          </ol>
        </div>
      </>
    );
  }
  const [kind, id] = [selected.slice(0, selected.indexOf(":")), selected.slice(selected.indexOf(":") + 1)];
  if (kind === "screen") {
    const screen = map.screens.find((item) => item.id === id);
    if (!screen) return null;
    return (
      <>
        <PanelHeader eyebrow="Screen" title={screen.label} />
        <div className="panel-body">
          <dl className="facts">
            <dt>Route</dt>
            <dd>
              <code>{screen.route}</code>
            </dd>
            <dt>Kind</dt>
            <dd>{screen.kind}</dd>
            <dt>Shows</dt>
            <dd>{screen.entity ?? "No entity (authored page)"}</dd>
          </dl>
          <p className="muted">Who reaches this screen, and what each role may do on it, is on the Frontend canvas.</p>
          <div className="form-actions">
            <button type="button" className="button" onClick={() => workspace.open("frontend", { screen: flowScreenId(screen) })}>
              Open in Frontend <ArrowIcon size={14} />
            </button>
            {screen.entity ? (
              <button type="button" className="button" onClick={() => workspace.open("api", { entity: screen.entity })}>
                Open {screen.entity} API <ArrowIcon size={14} />
              </button>
            ) : null}
          </div>
        </div>
      </>
    );
  }
  if (kind === "api") {
    const endpoints = workspace.endpoints.filter((item) => item.entity === id);
    return (
      <>
        <PanelHeader eyebrow="API" title={id} />
        <div className="panel-body">
          <ul className="endpoint-mini">
            {endpoints.map((endpoint) => (
              <li key={endpoint.id}>
                <button type="button" onClick={() => workspace.open("api", { entity: id, endpoint: endpoint.id })}>
                  <MethodBadge method={endpoint.method} />
                  <code>{endpoint.path}</code>
                </button>
              </li>
            ))}
          </ul>
          <button type="button" className="button" onClick={() => workspace.open("api", { entity: id })}>
            Open API flow <ArrowIcon size={14} />
          </button>
        </div>
      </>
    );
  }
  const table = map.tables.find((item) => item.entity === id);
  if (!table) return null;
  return (
    <>
      <PanelHeader eyebrow="Table" title={table.entity} />
      <div className="panel-body">
        <dl className="facts">
          <dt>SQL name</dt>
          <dd>
            <code>{table.table}</code>
          </dd>
          <dt>Columns</dt>
          <dd>{table.columns}</dd>
        </dl>
        <button type="button" className="button" onClick={() => workspace.open("data", { entity: table.entity })}>
          Open in Data <ArrowIcon size={14} />
        </button>
      </div>
    </>
  );
}
