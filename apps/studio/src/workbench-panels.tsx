import { lazy, Suspense, useMemo, useState, type KeyboardEvent } from "react";
import { defaultRegistry, type WidgetManifest } from "uidl-runtime";
import type { Inspection, JourneyInfo, ScreenInfo, StudioResponse } from "../../../packages/studio-server/src/contracts.js";
import { findDocumentNode, nodeSummary, WORKBENCH_MODES, type WorkbenchMode } from "./workbench-modes.js";
import type { EditorPositions } from "./layout-keys.js";
import { JourneyRunner, type JourneyRunResult } from "./JourneyRunner.js";
import { PageDesigner } from "./PageDesigner.js";
import { buildContextAtlasSnapshot } from "./context-atlas.js";

const ContextCanvasHost = lazy(() => import("./context-canvas.js").then((module) => ({
  default: module.ContextCanvasHost,
})));

/**
 * The canvas is loaded on demand. The graph library is a big dependency, and a person
 * who never opens a workflow should never download it.
 */
const WorkflowCanvasHost = lazy(() => import("./workflow-canvas.js").then((module) => ({
  default: module.WorkflowCanvasHost,
})));

const JourneyCanvasHost = lazy(() => import("./journey-canvas.js").then((module) => ({
  default: module.JourneyCanvasHost,
})));

/**
 * The workbench views.
 *
 * The catalog is read from the runtime's own registry rather than a Studio copy, so a
 * component the runtime adds appears here without anyone editing this file, and a
 * component the runtime drops disappears with it.
 */

const CATEGORY_LABELS: Record<string, string> = {
  layout: "Layout",
  base: "Base",
  form: "Form",
  data: "Data",
  navigation: "Navigation",
  advanced: "Advanced",
};

export function ComponentCatalog({ limit = 40 }: { limit?: number }) {
  const [query, setQuery] = useState("");
  const widgets = useMemo(() => defaultRegistry.list().filter((widget) => !widget.hideFromPalette), []);
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const matching = needle
      ? widgets.filter((widget) => widget.type.toLowerCase().includes(needle) || widget.category.includes(needle))
      : widgets;
    return matching.slice(0, limit);
  }, [query, widgets, limit]);

  return (
    <section className="catalog-panel" aria-label="Component catalog">
      <div className="inspector-heading">
        <div>
          <p className="eyebrow">catalog</p>
          <h2>Components</h2>
        </div>
        <span className="snapshot-id">{filtered.length} of {widgets.length}</span>
      </div>
      <label className="field">
        <span>Search</span>
        <input
          type="search"
          value={query}
          placeholder="TextField, Button, layout"
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>
      <ul className="catalog-list">
        {filtered.map((widget: WidgetManifest) => (
          <li key={widget.type}>
            <strong>{widget.type}</strong>
            <span>{CATEGORY_LABELS[widget.category] ?? widget.category}</span>
            <span>{widget.acceptsChildren ? "container" : "leaf"}</span>
            {widget.propDescriptors?.length ? <span>{widget.propDescriptors.length} props</span> : null}
            {widget.events?.length ? <span>{widget.events.length} events</span> : null}
          </li>
        ))}
        {filtered.length === 0 ? <li className="muted">No component matches that search.</li> : null}
      </ul>
    </section>
  );
}

export function NodeInspector({ screen, nodeId }: { screen?: ScreenInfo; nodeId: string | null }) {
  if (!nodeId) {
    return (
      <section className="catalog-panel" aria-label="Node inspector">
        <p className="muted">Select a node in the preview to inspect it.</p>
      </section>
    );
  }
  const node = findDocumentNode(screen?.document, nodeId);
  if (!node) {
    return (
      <section className="catalog-panel" aria-label="Node inspector">
        <p className="muted" role="status">
          The selected node is not part of this document.
        </p>
      </section>
    );
  }
  const summary = nodeSummary(node);
  return (
    <section className="catalog-panel" aria-label="Node inspector">
      <div className="inspector-heading">
        <div>
          <p className="eyebrow">node</p>
          <h2>{summary.type}</h2>
        </div>
        <span className="snapshot-id">{summary.id}</span>
      </div>
      <dl className="node-facts">
        <dt>Type</dt>
        <dd>{summary.type}</dd>
        <dt>Properties</dt>
        <dd>{summary.propKeys.length ? summary.propKeys.join(", ") : "none"}</dd>
        <dt>Events</dt>
        <dd>{summary.eventNames.length ? summary.eventNames.join(", ") : "none"}</dd>
        <dt>Children</dt>
        <dd>{summary.childCount}</dd>
      </dl>
    </section>
  );
}

export function PageWorkbench({
  screen,
  selectedNode,
  onSelectNode,
  onAdd,
  onSetProp,
  onMove,
  onCopy,
  onSetStyle,
  onSetTheme,
  onSetThemeRef,
  definitions,
  busy,
  error,
}: {
  screen?: ScreenInfo;
  selectedNode: string | null;
  onSelectNode: (nodeId: string) => void;
  onAdd: (type: string, parent: string) => void;
  onSetProp: (nodeId: string, key: string, value: unknown) => void;
  onMove: (nodeId: string, parent: string, index: number, slot?: string) => void;
  onCopy: (nodeId: string, parent: string) => void;
  onSetStyle: (nodeId: string, field: string, value: unknown, breakpoint?: string) => void;
  onSetTheme: (theme: string) => void;
  onSetThemeRef: (nodeId: string, reference: string) => void;
  definitions: Array<{ name: string; type: string }>;
  busy?: boolean;
  error?: string | null;
}) {
  if (!screen) {
    return (
      <section className="catalog-panel" aria-label="Page designer">
        <p className="muted" role="status">
          Select a screen to design it. A recipe page is generated from the model, so it is read
          only until it is materialized as an authored page.
        </p>
      </section>
    );
  }
  return (
    <PageDesigner
      screen={screen}
      selectedNode={selectedNode}
      onSelectNode={onSelectNode}
      onAdd={onAdd}
      onSetProp={onSetProp}
      onMove={onMove}
      onCopy={onCopy}
      onSetStyle={onSetStyle}
      onSetTheme={onSetTheme}
      onSetThemeRef={onSetThemeRef}
      definitions={definitions}
      busy={busy}
      error={error}
    />
  );
}

export function ModelWorkbench({
  inspection,
  selectedState,
  onSelectState,
  positions,
  onMoveNode,
}: {
  inspection: Inspection | null;
  selectedState?: string | null;
  onSelectState?: (state: string) => void;
  positions?: EditorPositions;
  onMoveNode?: (key: string, position: { x: number; y: number }) => void;
}) {
  const withWorkflow = inspection?.entities.find((entity) =>
    entity.operations.some((operation) => operation.kind === "transition"),
  );
  return (
    <div className="workbench-views">
      {withWorkflow ? (
        <section className="catalog-panel" aria-label="Workflow canvas">
          <div className="inspector-heading">
            <div>
              <p className="eyebrow">workflow</p>
              <h2>{withWorkflow.name}</h2>
            </div>
            {selectedState ? <span className="snapshot-id">{selectedState}</span> : null}
          </div>
          <Suspense fallback={<p className="muted" role="status">Loading the canvas...</p>}>
            <WorkflowCanvasHost
              entity={withWorkflow}
              onSelectState={onSelectState}
              positions={positions}
              onMoveNode={onMoveNode}
            />
          </Suspense>
        </section>
      ) : null}
      <section className="catalog-panel" aria-label="Model entities">
        <div className="inspector-heading">
          <div>
            <p className="eyebrow">model</p>
            <h2>Entities</h2>
          </div>
          <span className="snapshot-id">{inspection?.entities.length ?? 0}</span>
        </div>
        <ul className="catalog-list">
          {inspection?.entities.map((entity) => (
            <li key={entity.name}>
              <strong>{entity.name}</strong>
              <span>{entity.fields.length} fields</span>
              <span>{entity.operations.length} operations</span>
            </li>
          ))}
          {inspection && inspection.entities.length === 0 ? <li className="muted">This model declares no entity.</li> : null}
        </ul>
      </section>
      <ComponentCatalog />
    </div>
  );
}

export function JourneyWorkbench({
  inspection,
  selectedStep,
  onSelectStep,
  onConnect,
  onRemove,
  onRun,
  runBusy,
  runResult,
  positions,
  onMoveNode,
}: {
  inspection: Inspection | null;
  selectedStep?: string | null;
  onSelectStep?: (step: string) => void;
  onConnect?: (journey: JourneyInfo, from: string, to: string) => void;
  onRemove?: (journey: JourneyInfo, kind: "step" | "link", id: string) => void;
  onRun?: (journey: JourneyInfo, record: Record<string, unknown>, actor?: Record<string, unknown>) => void;
  runBusy?: boolean;
  runResult?: JourneyRunResult | null;
  positions?: EditorPositions;
  onMoveNode?: (key: string, position: { x: number; y: number }) => void;
}) {
  const journeys = inspection?.journeys ?? [];
  return (
    <div className="workbench-views">
      {journeys.map((journey) => (
        <section className="catalog-panel" aria-label={`${journey.name} journey`} key={journey.id}>
          <div className="inspector-heading">
            <div>
              <p className="eyebrow">journey</p>
              <h2>{journey.name}</h2>
            </div>
            <span className="snapshot-id">{journey.source}</span>
          </div>
          <p className="muted">
            A journey is an index over existing pages, operations, and actions. It owns no behavior,
            so there is nothing here to execute.
          </p>
          {journey.diagnostics.length ? (
            <ul className="catalog-list" role="list" aria-label="Journey problems">
              {journey.diagnostics.map((item, index) => (
                <li key={`${item.code}-${index}`}>
                  <strong>{item.code}</strong>
                  <span>{item.message}</span>
                </li>
              ))}
            </ul>
          ) : null}
          {onRun ? (
            <JourneyRunner
              journey={journey}
              recordText={JSON.stringify({ id: "request-1", employeeId: "employee-1", title: "Synthetic leave", days: 2, status: "draft" }, null, 2)}
              actorText={JSON.stringify({ id: "employee-1", roles: ["employee"] }, null, 2)}
              busy={Boolean(runBusy)}
              result={runResult ?? null}
              onRun={(record, actor) => onRun(journey, record, actor)}
            />
          ) : null}
          <Suspense fallback={<p className="muted" role="status">Loading the canvas...</p>}>
            <JourneyCanvasHost
              journey={journey}
              onSelectStep={onSelectStep}
              onConnect={(from, to) => onConnect?.(journey, from, to)}
              onRemove={(kind, id) => onRemove?.(journey, kind, id)}
              positions={positions}
              onMoveNode={onMoveNode}
            />
          </Suspense>
        </section>
      ))}
      {journeys.length === 0 ? (
        <section className="catalog-panel" aria-label="Journeys">
          <div className="inspector-heading">
            <div>
              <p className="eyebrow">journey</p>
              <h2>Journeys</h2>
            </div>
          </div>
          <p className="muted" role="status">
            No journey is loaded yet. A journey is a <code>*.journey.json</code> file in the project,
            and the console reads it, checks it against the pages and operations that exist, and
            draws it.
          </p>
        </section>
      ) : null}
    </div>
  );
}

export function ContextWorkbench({ response, onOpenSource }: {
  response: StudioResponse | null;
  onOpenSource?: (path: string) => void;
}) {
  const snapshot = useMemo(() => response ? buildContextAtlasSnapshot(response) : null, [response]);
  return (
    <div className="workbench-views">
      <section className="catalog-panel" aria-label="Project context map">
        {snapshot ? (
          <Suspense fallback={<p className="muted" role="status">Loading the context map...</p>}>
            <ContextCanvasHost snapshot={snapshot} onOpenSource={onOpenSource} />
          </Suspense>
        ) : <p className="muted" role="status">Load a project model to build its context map.</p>}
      </section>
    </div>
  );
}

export function WorkbenchModeBar({ mode, onChange }: { mode: WorkbenchMode; onChange: (mode: WorkbenchMode) => void }) {
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | undefined;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % WORKBENCH_MODES.length;
    if (event.key === "ArrowLeft") nextIndex = (index - 1 + WORKBENCH_MODES.length) % WORKBENCH_MODES.length;
    if (event.key === "Home") nextIndex = 0;
    if (event.key === "End") nextIndex = WORKBENCH_MODES.length - 1;
    if (nextIndex === undefined) return;
    event.preventDefault();
    const nextMode = WORKBENCH_MODES[nextIndex];
    if (!nextMode) return;
    onChange(nextMode.id);
    document.getElementById(`mode-${nextMode.id}`)?.focus();
  };

  return (
    <div className="output-tabs" role="tablist" aria-label="Design mode">
      {WORKBENCH_MODES.map((definition, index) => (
        <button
          key={definition.id}
          id={`mode-${definition.id}`}
          role="tab"
          aria-selected={mode === definition.id}
          aria-controls={definition.id === "page" ? "workbench-content" : `${definition.id}-content`}
          tabIndex={mode === definition.id ? 0 : -1}
          title={definition.description}
          onKeyDown={(event) => onKeyDown(event, index)}
          onClick={() => onChange(definition.id)}
        >
          {definition.label}
        </button>
      ))}
    </div>
  );
}
