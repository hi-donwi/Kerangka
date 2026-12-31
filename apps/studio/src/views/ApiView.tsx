import { useEffect, useMemo, useState } from "react";
import { Background, Controls, Handle, MarkerType, Position, ReactFlow, type Edge, type Node, type NodeProps } from "@xyflow/react";
import { ShieldIcon } from "../icons";
import { groupEndpoints, type Endpoint } from "../model/endpoints";
import { buildPipeline, type PipelineStep, type Refusal } from "../model/pipeline";
import { refusalPosition, stepPosition } from "../model/pipeline-layout";
import { findEntity } from "../model/source";
import { Empty, MethodBadge, PanelHeader } from "../ui";
import { StepInspector } from "./StepInspector";
import { TestPanel } from "./TestPanel";
import type { Workspace } from "./workspace";

type StepData = { step: PipelineStep; index: number; selected: boolean };
type RefusalData = { refusal: Refusal; step: string };
type FlowNode = Node<StepData, "step"> | Node<RefusalData, "refusal">;

function StepCard({ data }: NodeProps<Node<StepData, "step">>) {
  const { step } = data;
  return (
    <div className={`card card-step step-${step.kind} ${data.selected ? "is-selected" : ""}`}>
      <Handle type="target" position={Position.Left} />
      <div className="card-kind">
        <span className="step-index">{data.index + 1}</span>
        <span>{step.title}</span>
        {step.editable ? <span className="editable-dot" title="Editable" /> : null}
      </div>
      <ul className="step-detail">
        {step.detail.slice(0, 4).map((line, index) => (
          <li key={index}>{line}</li>
        ))}
        {step.detail.length > 4 ? <li className="muted">+{step.detail.length - 4} more</li> : null}
      </ul>
      <Handle type="source" position={Position.Right} />
      {step.refusal ? <Handle type="source" position={Position.Bottom} id="refuse" /> : null}
    </div>
  );
}

function RefusalCard({ data }: NodeProps<Node<RefusalData, "refusal">>) {
  return (
    <div className="card card-refusal">
      <Handle type="target" position={Position.Top} />
      <span className="refusal-status">{data.refusal.status}</span>
      <span>{data.refusal.label}</span>
    </div>
  );
}

const nodeTypes = { step: StepCard, refusal: RefusalCard };
const STEP_WIDTH = 230;

export function ApiView({ workspace, focusEntity, focusEndpoint }: { workspace: Workspace; focusEntity?: string; focusEndpoint?: string }) {
  const { endpoints, model, erd } = workspace;
  const groups = useMemo(() => groupEndpoints(endpoints), [endpoints]);
  const initial = () =>
    endpoints.find((item) => item.id === focusEndpoint)?.id ??
    endpoints.find((item) => item.entity === focusEntity)?.id ??
    endpoints[0]?.id ??
    null;
  const [selected, setSelected] = useState<string | null>(initial);
  const [step, setStep] = useState<number | null>(null);

  useEffect(() => {
    if (focusEndpoint || focusEntity) setSelected(initial());
    setStep(null);
  }, [focusEndpoint, focusEntity]);

  useEffect(() => {
    if (selected && !endpoints.some((item) => item.id === selected)) setSelected(endpoints[0]?.id ?? null);
  }, [endpoints, selected]);

  const endpoint = endpoints.find((item) => item.id === selected);
  const entity = findEntity(model, endpoint?.entity);
  const table = erd.tables.find((item) => item.entity === endpoint?.entity)?.table;
  const pipeline = useMemo(() => (endpoint ? buildPipeline(endpoint, entity, table) : null), [endpoint, entity, table]);

  const nodes = useMemo<FlowNode[]>(() => {
    if (!pipeline) return [];
    const list: FlowNode[] = [];
    pipeline.steps.forEach((item, index) => {
      const position = stepPosition(index, pipeline.steps.length, STEP_WIDTH);
      list.push({
        id: `step-${index}`,
        type: "step",
        position,
        data: { step: item, index, selected: index === step },
        draggable: false,
      });
      if (item.refusal) {
        list.push({
          id: `refuse-${index}`,
          type: "refusal",
          position: refusalPosition(position),
          data: { refusal: item.refusal, step: item.title },
          draggable: false,
          selectable: false,
        });
      }
    });
    return list;
  }, [pipeline, step]);

  const edges = useMemo<Edge[]>(() => {
    if (!pipeline) return [];
    const list: Edge[] = [];
    pipeline.steps.forEach((item, index) => {
      if (index > 0) {
        list.push({
          id: `flow-${index}`,
          source: `step-${index - 1}`,
          target: `step-${index}`,
          type: "smoothstep",
          className: "edge-flow",
          markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14 },
        });
      }
      if (item.refusal) {
        list.push({
          id: `refusal-${index}`,
          source: `step-${index}`,
          sourceHandle: "refuse",
          target: `refuse-${index}`,
          type: "smoothstep",
          className: "edge-refusal",
          label: "refused",
          markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14 },
        });
      }
    });
    return list;
  }, [pipeline]);

  if (!endpoints.length) {
    return (
      <div className="view">
        <Empty title="No endpoints yet">
          Endpoints are generated from tables. Add a table on the Data canvas, or fix the problems listed so the contract can be
          generated.
        </Empty>
      </div>
    );
  }

  return (
    <div className="view view-api">
      <nav className="endpoint-list" aria-label="Endpoints">
        {groups.map((group) => (
          <section key={group.entity}>
            <h2 className="group-title">
              <ShieldIcon size={14} /> {group.entity}
            </h2>
            <ul>
              {group.endpoints.map((item: Endpoint) => (
                <li key={item.id}>
                  <button
                    type="button"
                    aria-pressed={item.id === selected}
                    aria-label={`${item.method} ${item.path}`}
                    onClick={() => {
                      setSelected(item.id);
                      setStep(null);
                    }}
                  >
                    <MethodBadge method={item.method} />
                    <span className="endpoint-path">{item.path}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </nav>
      <section className="canvas-panel" aria-label="Request flow">
        {endpoint && pipeline ? (
          <>
            <div className="canvas-head">
              <div>
                <p className="eyebrow">
                  {endpoint.entity} <code>{endpoint.id}</code>
                </p>
                <h1 className="endpoint-title">
                  <MethodBadge method={endpoint.method} />
                  <span>{endpoint.path}</span>
                </h1>
                {endpoint.summary ? <p className="muted">{endpoint.summary}</p> : null}
              </div>
            </div>
            <ol className="step-strip" aria-label="Steps">
              {pipeline.steps.map((item, index) => (
                <li key={index}>
                  <button type="button" aria-pressed={index === step} onClick={() => setStep(index === step ? null : index)}>
                    {index + 1}. {item.title}
                  </button>
                </li>
              ))}
            </ol>
            <div className="flow flow-pipeline" data-testid="api-canvas">
              <ReactFlow
                key={endpoint.id}
                nodes={nodes}
                edges={edges}
                nodeTypes={nodeTypes}
                onNodeClick={(_, node) => {
                  if (node.type === "step") setStep((node.data as StepData).index);
                }}
                onPaneClick={() => setStep(null)}
                fitView
                fitViewOptions={{ padding: 0.15, maxZoom: 1 }}
                minZoom={0.3}
                proOptions={{ hideAttribution: true }}
                nodesConnectable={false}
                nodesDraggable={false}
              >
                <Background gap={20} size={1} />
                <Controls showInteractive={false} />
              </ReactFlow>
            </div>
            <TestPanel key={endpoint.id} workspace={workspace} endpoint={endpoint} entity={entity} />
          </>
        ) : (
          <Empty title="Pick an endpoint" />
        )}
      </section>
      <aside className="inspector" aria-label="Step details">
        {pipeline && entity !== undefined ? (
          <StepInspector
            workspace={workspace}
            entity={entity}
            pipeline={pipeline}
            step={step === null ? null : (pipeline.steps[step] ?? null)}
          />
        ) : pipeline ? (
          <>
            <PanelHeader eyebrow="Endpoint" title={endpoint?.id ?? ""} />
            <div className="panel-body">
              <p className="muted">This endpoint's entity is not in the model source, so its steps are shown read-only.</p>
            </div>
          </>
        ) : null}
      </aside>
    </div>
  );
}
