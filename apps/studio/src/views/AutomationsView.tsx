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
import type { AutomationInfo } from "../../../../packages/studio-server/src/contracts.js";
import { ApiIcon, CalendarIcon, ClockIcon, PlayIcon, PlugIcon, RuleIcon, SignalIcon } from "../icons";
import { automationKey } from "../layout-keys";
import {
  KIND_LABEL,
  buildAutomationGraph,
  timerText,
  type AutomationGraph,
  type AutomationKind,
  type AutomationNode,
} from "../model/automations";
import { Empty, PanelHeader, Tag, count } from "../ui";
import type { Workspace } from "./workspace";

type CardData = { node: AutomationNode; selected: boolean };
type AutomationFlowNode = Node<CardData, "automation">;

const ICON: Record<AutomationKind, typeof PlayIcon> = {
  schedule: CalendarIcon,
  timer: ClockIcon,
  operation: PlayIcon,
  event: SignalIcon,
  policy: RuleIcon,
  connector: PlugIcon,
};

const COLUMN = 300;
const ROW = 130;

const label = (node: AutomationNode) => `${KIND_LABEL[node.kind]} ${node.name}`;
const warns = (node: AutomationNode) => node.notes.some((note) => note.tone === "warn");

function AutomationCard({ data }: NodeProps<AutomationFlowNode>) {
  const { node } = data;
  const Icon = ICON[node.kind];
  return (
    <div className={`card card-automation card-${node.kind} ${data.selected ? "is-selected" : ""}`}>
      <Handle type="target" position={Position.Left} />
      <div className="card-kind">
        <Icon size={14} />
        <span>{KIND_LABEL[node.kind]}</span>
      </div>
      <div className="card-title">{node.name}</div>
      <div className="card-sub">{node.detail}</div>
      {warns(node) ? (
        <div className="card-foot">
          <Tag tone="orange">WARN</Tag>
        </div>
      ) : null}
      <Handle type="source" position={Position.Right} />
    </div>
  );
}

const nodeTypes = { automation: AutomationCard };

/**
 * What the model does without a person (ADR-0053): schedules and timers start operations,
 * operations emit events and call connectors, and policies react to events by running more
 * operations. The canvas is read from the authored source and proposes no edit.
 */
export function AutomationsView({ workspace }: { workspace: Workspace }) {
  const { inspection, layout } = workspace;
  const info = inspection?.automations;
  const graph = useMemo(() => buildAutomationGraph(info), [info]);
  const [selected, setSelected] = useState<string | null>(null);
  const [nodes, setNodes] = useState<AutomationFlowNode[]>([]);

  useEffect(() => {
    setNodes(
      graph.nodes.map((node) => ({
        id: node.id,
        type: "automation",
        position: layout.positions[automationKey(node.id)] ?? { x: node.layer * COLUMN, y: node.row * ROW },
        data: { node, selected: false },
      })),
    );
    // Positions are read when the graph is rebuilt; a drag updates the node directly.
  }, [graph, layout.loaded]);

  useEffect(() => {
    if (selected && !graph.nodes.some((node) => node.id === selected)) setSelected(null);
  }, [graph, selected]);

  const shown = useMemo(
    () => nodes.map((node) => ({ ...node, data: { ...node.data, selected: node.id === selected } })),
    [nodes, selected],
  );
  const edges = useMemo<Edge[]>(
    () =>
      graph.links.map((link) => ({
        id: link.id,
        source: link.from,
        target: link.to,
        label: link.label,
        type: "smoothstep",
        className: `edge-${link.kind}`,
        markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
      })),
    [graph],
  );
  const timers = graph.nodes.filter((node) => node.kind === "timer").length;
  // The chips follow the canvas: column by column, top to bottom.
  const reading = useMemo(() => [...graph.nodes].sort((a, b) => a.layer - b.layer || a.row - b.row), [graph]);

  return (
    <div className="view view-split">
      <section className="canvas-panel" aria-label="Automations canvas">
        <div className="canvas-head">
          <div>
            <p className="eyebrow">Automations</p>
            <h1>What runs without a person</h1>
          </div>
          <p className="canvas-stats">
            <span>{count(info?.events.length ?? 0, "event")}</span>
            <span>{count(info?.policies.length ?? 0, "policy", "policies")}</span>
            <span>{count(info?.schedules.length ?? 0, "schedule")}</span>
            <span>{count(timers, "timer")}</span>
            <span>{count(info?.connectors.length ?? 0, "connector")}</span>
          </p>
        </div>
        {graph.warnings ? (
          <p className="canvas-warn" role="status">
            <Tag tone="orange">WARN</Tag>
            <span>
              {count(graph.warnings, "card")} {graph.warnings === 1 ? "names" : "name"} something the model does not have. Pick{" "}
              {graph.warnings === 1 ? "it" : "one"} to see what.
            </span>
          </p>
        ) : null}
        {graph.nodes.length === 0 ? (
          <Empty title="Nothing runs on its own yet">
            Declare an event, a policy that reacts to it, a schedule, a timed transition (after), or a connector under extensions.
            Each appears here with what starts it and what it leads to.
          </Empty>
        ) : (
          <div className="flow" data-testid="automations-canvas">
            <ReactFlow
              nodes={shown}
              edges={edges}
              nodeTypes={nodeTypes}
              onNodesChange={(changes: NodeChange<AutomationFlowNode>[]) => setNodes((current) => applyNodeChanges(changes, current))}
              onNodeDragStop={(_, node) => layout.move(automationKey(node.id), node.position)}
              onNodeClick={(_, node) => setSelected(node.id)}
              onPaneClick={() => setSelected(null)}
              fitView
              fitViewOptions={{ padding: 0.2, maxZoom: 1 }}
              // Four or more columns still fit a 320px screen.
              minZoom={0.2}
              proOptions={{ hideAttribution: true }}
              nodesConnectable={false}
            >
              <Background gap={20} size={1} />
              <Controls showInteractive={false} />
            </ReactFlow>
          </div>
        )}
        {graph.nodes.length ? (
          <ul className="chip-list" aria-label="Automation items">
            {reading.map((node) => (
              <li key={node.id}>
                <button type="button" aria-pressed={selected === node.id} onClick={() => setSelected(node.id)}>
                  {label(node)}
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </section>
      <aside className="inspector" aria-label="Automations details">
        <AutomationDetails workspace={workspace} graph={graph} info={info} selected={selected} onSelect={setSelected} />
      </aside>
    </div>
  );
}

interface DetailsProps {
  workspace: Workspace;
  graph: AutomationGraph;
  info: AutomationInfo | undefined;
  selected: string | null;
  onSelect: (id: string) => void;
}

const list = (items: readonly string[], none: string) => (items.length ? items.join(", ") : none);

function AutomationDetails({ workspace, graph, info, selected, onSelect }: DetailsProps) {
  const node = graph.nodes.find((item) => item.id === selected);
  if (!node || !info) return <Legend />;
  const byId = new Map(graph.nodes.map((item) => [item.id, item]));
  const from = graph.links.filter((link) => link.to === node.id).map((link) => byId.get(link.from)!);
  const to = graph.links.filter((link) => link.from === node.id).map((link) => byId.get(link.to)!);
  const name = node.id.slice(node.kind.length + 1);
  const operation = node.kind === "operation" || node.kind === "timer" ? info.operations.find((item) => item.id === name) : undefined;
  const policy = node.kind === "policy" ? info.policies.find((item) => item.name === name) : undefined;
  const schedule =
    node.kind === "schedule"
      ? info.schedules.find((item) => (item.entity ? `${item.entity}.${item.name}` : item.name) === name)
      : undefined;
  const event = node.kind === "event" ? info.events.find((item) => item.name === name) : undefined;
  const connector = node.kind === "connector" ? info.connectors.find((item) => item.name === name) : undefined;

  return (
    <>
      <PanelHeader eyebrow={KIND_LABEL[node.kind]} title={node.name} />
      <div className="panel-body">
        {node.notes.map((note) =>
          note.tone === "warn" ? (
            <p key={note.text} className="callout-warn">
              <Tag tone="orange">WARN</Tag> {note.text}
            </p>
          ) : (
            <p key={note.text} className="muted">
              <Tag tone="blue">INFO</Tag> {note.text}
            </p>
          ),
        )}
        <dl className="facts">
          {operation && node.kind === "operation" ? (
            <>
              <dt>Entity</dt>
              <dd>{operation.entity}</dd>
              <dt>Kind</dt>
              <dd>{node.detail}</dd>
              <dt>Emits</dt>
              <dd>{list(operation.emits, "No event")}</dd>
              <dt>Calls</dt>
              <dd>{list(operation.calls, "No connector")}</dd>
            </>
          ) : null}
          {operation?.timer && node.kind === "timer" ? (
            <>
              <dt>Fires</dt>
              <dd>{timerText(operation.timer)}</dd>
              <dt>Runs</dt>
              <dd>{operation.id}</dd>
            </>
          ) : null}
          {event ? (
            <>
              <dt>Payload</dt>
              <dd>{list(event.fields, "No declared field")}</dd>
            </>
          ) : null}
          {policy ? (
            <>
              <dt>On</dt>
              <dd>
                <code>{policy.on}</code>
              </dd>
              {policy.when ? (
                <>
                  <dt>When</dt>
                  <dd>
                    <code>{policy.when}</code>
                  </dd>
                </>
              ) : null}
              <dt>Runs</dt>
              <dd>{policy.run}</dd>
              {policy.target ? (
                <>
                  <dt>Target</dt>
                  <dd>
                    <code>{policy.target}</code>
                  </dd>
                </>
              ) : null}
              <dt>Binds</dt>
              <dd>{list(policy.with, "No input")}</dd>
            </>
          ) : null}
          {schedule ? (
            <>
              <dt>Cron</dt>
              <dd>
                <code>{schedule.cron}</code>
              </dd>
              <dt>Runs</dt>
              <dd>{schedule.run}</dd>
              {schedule.for ? (
                <>
                  <dt>For</dt>
                  <dd>
                    <code>{schedule.for}</code>
                  </dd>
                </>
              ) : null}
            </>
          ) : null}
          {connector ? (
            <>
              <dt>Mode</dt>
              <dd>{connector.mode ?? "Not stated"}</dd>
              <dt>Input</dt>
              <dd>{list(connector.input, "No declared field")}</dd>
            </>
          ) : null}
          <dt>Source</dt>
          <dd>{node.pointer ? <code>{node.pointer}</code> : "Not declared"}</dd>
        </dl>
        {node.kind === "timer" && operation?.timer ? (
          <p className="muted">
            The engine sets this timer when a record enters {list(operation.timer.from, "the starting state")} and cancels it when
            the record leaves first.
          </p>
        ) : null}
        <Related title="Started by" nodes={from} onSelect={onSelect} />
        <Related title="Leads to" nodes={to} onSelect={onSelect} />
        {operation && node.kind === "operation" && operation.kind !== "missing" ? (
          <div className="form-actions">
            <button type="button" className="button" onClick={() => workspace.open("api", { entity: operation.entity })}>
              <ApiIcon size={14} /> Open in API flow
            </button>
          </div>
        ) : null}
        <p className="muted">Read-only. Edit it in the model source; the canvas follows.</p>
      </div>
    </>
  );
}

function Related({ title, nodes, onSelect }: { title: string; nodes: AutomationNode[]; onSelect: (id: string) => void }) {
  if (!nodes.length) return null;
  return (
    <section className="section" aria-label={title}>
      <h3>{title}</h3>
      <ul className="related-list">
        {nodes.map((node) => (
          <li key={node.id}>
            <button type="button" className="link-button" onClick={() => onSelect(node.id)}>
              {label(node)}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Legend() {
  const rows: Array<[AutomationKind, string]> = [
    ["schedule", "starts an operation on a cron expression."],
    ["timer", "fires a timed transition a delay after a record enters its starting state."],
    ["operation", "is a transition, an action, or a create, update, or delete."],
    ["event", "is what an operation emits after it commits."],
    ["policy", "reacts to an event by running another operation."],
    ["connector", "is an allowlisted extension an operation calls."],
  ];
  return (
    <>
      <PanelHeader eyebrow="Automations" title="Pick a card" />
      <div className="panel-body">
        <p className="muted">
          Each card is read from the model source: the same keys the engine runs. Studio draws them and never runs one.
        </p>
        <ol className="legend">
          {rows.map(([kind, text]) => {
            const Icon = ICON[kind];
            return (
              <li key={kind}>
                <Icon size={14} />
                <span>
                  <strong>{KIND_LABEL[kind]}</strong> {text}
                </span>
              </li>
            );
          })}
        </ol>
      </div>
    </>
  );
}
