import { useEffect, useMemo, useState, type ReactNode } from "react";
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
import { isNavigationEntryVisible, type NavigationEntry } from "../../../../packages/compiler/src/navigation.js";
import { ArrowIcon, CheckIcon, DownIcon, LockIcon, PlusIcon, ScreenIcon, ShieldIcon, TrashIcon, UpIcon, UserIcon } from "../icons";
import { frontendKey } from "../layout-keys";
import { LazyView, lazyPart } from "../lazy-part";
import {
  ANY_ROLE,
  GATE,
  addEntry,
  buildFrontendFlow,
  flowScreenId,
  flowScreenNode,
  moveEntry,
  navigationInput,
  removeEntry,
  roleNode,
  screenAccess,
  setEntryRole,
  showToEveryRole,
  type Access,
  type FlowLink,
  type FlowRole,
  type FlowScreen,
  type FrontendFlow,
} from "../model/frontend";
import { Empty, PanelHeader, Tag, count } from "../ui";
import { PageStructure } from "./PageStructure";
import type { Workspace } from "./workspace";

// Fetched when the preview is first opened: it checks a document against the UIDL schema, and
// that brings the schema library with it.
const previewFrame = lazyPart(async () => (await import("./PreviewFrame")).PreviewFrame);
// The same library checks what is typed for a page node, so it is fetched with an authored page.
const nodeProperties = lazyPart(async () => (await import("./NodeProperties")).NodeProperties);

type GateData = { selected: boolean };
type RoleData = { role: FlowRole; selected: boolean };
type ScreenData = { screen: FlowScreen; selected: boolean };
type FrontendNode = Node<GateData, "gate"> | Node<RoleData, "role"> | Node<ScreenData, "screen">;

function GateCard({ data }: NodeProps<Node<GateData, "gate">>) {
  return (
    <div className={`card card-gate ${data.selected ? "is-selected" : ""}`}>
      <div className="card-kind">
        <LockIcon size={14} />
        <span>Decision</span>
      </div>
      <div className="card-title">Signed in?</div>
      <div className="card-sub">Decided by the host session</div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}

function RoleCard({ data }: NodeProps<Node<RoleData, "role">>) {
  const { role } = data;
  return (
    <div className={`card card-role ${data.selected ? "is-selected" : ""}`}>
      <Handle type="target" position={Position.Left} />
      <div className="card-kind">
        <UserIcon size={14} />
        <span>Role</span>
      </div>
      <div className="card-title">{role.label}</div>
      <div className="card-sub">{role.views[0] ? `Lands on ${role.views[0]}` : "Sees no navigation entry"}</div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}

function FlowScreenCard({ data }: NodeProps<Node<ScreenData, "screen">>) {
  const { screen } = data;
  const actions = screen.transitions.length;
  const foot = screen.entry >= 0 || actions > 0 || !screen.reachable;
  return (
    <div className={`card card-screen ${data.selected ? "is-selected" : ""} ${screen.reachable ? "" : "is-unreached"}`}>
      <Handle type="target" position={Position.Left} />
      <div className="card-kind">
        <ScreenIcon size={14} />
        <span>Screen</span>
        <Tag>{screen.kind}</Tag>
      </div>
      <div className="card-title">{screen.label}</div>
      <code className="card-sub">{screen.route || "No route"}</code>
      {foot ? (
        <div className="card-foot">
          {screen.entry >= 0 ? <Tag tone="teal">NAV {screen.entry + 1}</Tag> : null}
          {actions ? <span>{count(actions, "action")}</span> : null}
          {!screen.reachable ? <Tag tone="orange">NOT REACHED</Tag> : null}
        </div>
      ) : null}
      <Handle type="source" position={Position.Right} />
    </div>
  );
}

const nodeTypes = { gate: GateCard, role: RoleCard, screen: FlowScreenCard };

const COLUMN_X = { gate: 0, role: 260, screen: 560, form: 880 };
const ROW = 150;

function edgeLabel(link: FlowLink): string {
  const refused = link.refused ? ", refused" : "";
  if (link.kind === "session") return "signed in";
  if (link.kind === "lands") return `lands${refused}`;
  if (link.kind === "route") return `#${link.order}${refused}`;
  return "opens a row";
}

export function FrontendView({ workspace, focusScreen }: { workspace: Workspace; focusScreen?: string }) {
  const { model, inspection, layout } = workspace;
  const flow = useMemo(() => buildFrontendFlow(inspection?.screens ?? [], model), [inspection, model]);
  const [selected, setSelected] = useState<string | null>(focusScreen ? flowScreenNode(focusScreen) : null);
  const [nodes, setNodes] = useState<FrontendNode[]>([]);
  const [mode, setMode] = useState<"flow" | "preview">("flow");
  /** The role the preview draws the screen for, or none for every navigation entry. */
  const [viewer, setViewer] = useState("");
  /** The page node the preview marks and the details edit. It belongs to one screen. */
  const [node, setNode] = useState<string | null>(null);
  useEffect(() => setNode(null), [selected]);

  useEffect(() => {
    if (focusScreen) setSelected(flowScreenNode(focusScreen));
  }, [focusScreen]);

  useEffect(() => {
    const place = (id: string, x: number, y: number) => layout.positions[frontendKey(id)] ?? { x, y };
    const primary = flow.screens.filter((screen) => screen.kind !== "form");
    const forms = flow.screens.filter((screen) => screen.kind === "form");
    const middle = Math.max(0, ((flow.roles.length - 1) * ROW) / 2);
    setNodes([
      { id: GATE, type: "gate", position: place(GATE, COLUMN_X.gate, middle), data: { selected: false } },
      ...flow.roles.map((role, index): FrontendNode => ({
        id: roleNode(role.name),
        type: "role",
        position: place(roleNode(role.name), COLUMN_X.role, index * ROW),
        data: { role, selected: false },
      })),
      ...[...primary.map((screen, index) => ({ screen, x: COLUMN_X.screen, y: index * ROW })),
        ...forms.map((screen, index) => ({ screen, x: COLUMN_X.form, y: index * ROW }))].map(
        ({ screen, x, y }): FrontendNode => ({
          id: flowScreenNode(screen.id),
          type: "screen",
          position: place(flowScreenNode(screen.id), x, y),
          data: { screen, selected: false },
        }),
      ),
    ]);
    // Positions are read when the flow is rebuilt; a drag updates the node directly.
  }, [flow, layout.loaded]);

  const shown = useMemo(
    () => nodes.map((node) => ({ ...node, data: { ...node.data, selected: node.id === selected } }) as FrontendNode),
    [nodes, selected],
  );
  const edges = useMemo<Edge[]>(
    () =>
      flow.links.map((link) => ({
        id: link.id,
        source: link.from,
        target: link.to,
        label: edgeLabel(link),
        type: "smoothstep",
        className: `edge-${link.kind}${link.refused ? " edge-refused" : ""}`,
        markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
      })),
    [flow],
  );

  const chip = (id: string, label: string) => (
    <li key={id}>
      <button type="button" aria-pressed={selected === id} onClick={() => setSelected(id)}>
        {label}
      </button>
    </li>
  );

  return (
    <div className="view view-split">
      <section className="canvas-panel" aria-label="Frontend canvas">
        <div className="canvas-head">
          <div>
            <p className="eyebrow">Frontend</p>
            <h1>How people move through the app</h1>
          </div>
          <div className="canvas-tools">
            <div className="tabs" role="group" aria-label="Frontend mode">
              {(["flow", "preview"] as const).map((item) => (
                <button key={item} type="button" className="tab" aria-pressed={mode === item} onClick={() => setMode(item)}>
                  {item === "flow" ? "Flow" : "Preview"}
                </button>
              ))}
            </div>
            <p className="canvas-stats">
              <span>{count(model.roles.length, "role")}</span>
              <span>{count(flow.screens.length, "screen")}</span>
              <span>{count(model.navigation.length, "navigation entry", "navigation entries")}</span>
            </p>
          </div>
        </div>
        {flow.dangling.length ? (
          <p className="canvas-warn" role="status">
            <Tag tone="orange">WARN</Tag>
            <span>
              Navigation names {flow.dangling.join(", ")}, which {flow.dangling.length === 1 ? "is" : "are"} not a screen of this
              model.
            </span>
          </p>
        ) : null}
        {flow.screens.length === 0 ? (
          <Empty title="No screens yet">
            Declare a list, form, or dashboard view in the model. Its screen appears here with the roles that reach it.
          </Empty>
        ) : mode === "preview" ? (
          <ScreenPreview
            workspace={workspace}
            flow={flow}
            selected={selected}
            onScreen={(id) => setSelected(flowScreenNode(id))}
            viewer={viewer}
            onViewer={setViewer}
            node={node}
            onNode={setNode}
          />
        ) : (
          <div className="flow" data-testid="frontend-canvas">
            <ReactFlow
              nodes={shown}
              edges={edges}
              nodeTypes={nodeTypes}
              onNodesChange={(changes: NodeChange<FrontendNode>[]) => setNodes((current) => applyNodeChanges(changes, current))}
              onNodeDragStop={(_, node) => layout.move(frontendKey(node.id), node.position)}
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
        <ul className="chip-list" aria-label="Frontend items">
          {chip(GATE, "Decision Signed in?")}
          {flow.roles.map((role) => chip(roleNode(role.name), `Role ${role.label}`))}
          {flow.screens.map((screen) => chip(flowScreenNode(screen.id), `Screen ${screen.label}`))}
        </ul>
      </section>
      <aside className="inspector" aria-label="Frontend details">
        <FrontendDetails workspace={workspace} flow={flow} selected={selected} node={node} onNode={setNode} />
      </aside>
    </div>
  );
}

function ScreenPreview({
  workspace,
  flow,
  selected,
  onScreen,
  viewer,
  onViewer,
  node,
  onNode,
}: {
  workspace: Workspace;
  flow: FrontendFlow;
  selected: string | null;
  onScreen: (id: string) => void;
  viewer: string;
  onViewer: (role: string) => void;
  node: string | null;
  onNode: (node: string | null) => void;
}) {
  const { model, inspection, revision } = workspace;
  const screen = flow.screens.find((item) => flowScreenNode(item.id) === selected) ?? flow.screens[0]!;
  const info = inspection?.screens.find((item) => flowScreenId(item) === screen.id);
  const authored = screen.kind === "authored";
  const role = authored ? "" : viewer;
  // A role sees the screen's own document unless the model filters navigation for it.
  const shown = useMemo(() => {
    if (!info) return undefined;
    const document = role ? info.roleDocuments?.find((group) => group.roles.includes(role))?.document : undefined;
    return document === undefined ? info : { ...info, document };
  }, [info, role]);
  const access = role ? screenAccess(screen, role, model) : undefined;
  return (
    <div className="preview-stage">
      <div className="preview-controls">
        <label>
          Screen
          <select aria-label="Screen" value={screen.id} onChange={(event) => onScreen(event.target.value)}>
            {flow.screens.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Preview as
          <select aria-label="Preview as" value={role} disabled={authored} onChange={(event) => onViewer(event.target.value)}>
            <option value="">Every navigation entry</option>
            {model.roles.map((item) => (
              <option key={item} value={item}>
                {item}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="preview-notes">
        {authored ? (
          <p className="muted">An authored page carries no navigation of the model, so every role sees it the same way.</p>
        ) : role ? (
          <p className="muted">
            Navigation is drawn as {role} sees it. The filter hides links only; the host still checks access when a screen opens.
          </p>
        ) : (
          <p className="muted">Navigation shows every entry. Pick a role to see the links it is shown.</p>
        )}
        {access?.kind === "refused" ? (
          <p className="callout-warn">
            <Tag tone="orange">WARN</Tag> The host refuses this screen to {role}: {access.reason} The preview shows how it would
            look.
          </p>
        ) : null}
        {role && inspection?.rolePreview === "over-budget" ? (
          <p className="callout-warn">
            <Tag tone="orange">WARN</Tag> This model has too many roles and screens to project each one, so the preview shows
            every navigation entry.
          </p>
        ) : null}
      </div>
      {shown && inspection ? (
        <LazyView part={previewFrame} name="preview">
          {(PreviewFrame) => (
            <PreviewFrame
              key={`${shown.id}|${role}|${revision}`}
              screen={shown}
              revision={revision}
              synthetic={inspection.synthetic}
              selected={node}
              onSelect={onNode}
            />
          )}
        </LazyView>
      ) : (
        <Empty title="No preview">The inspection has no document for this screen.</Empty>
      )}
    </div>
  );
}

interface DetailsProps {
  workspace: Workspace;
  flow: FrontendFlow;
  selected: string | null;
  node: string | null;
  onNode: (node: string | null) => void;
}

function FrontendDetails({ workspace, flow, selected, node, onNode }: DetailsProps) {
  if (selected === GATE) return <GateDetails workspace={workspace} />;
  const role = flow.roles.find((item) => roleNode(item.name) === selected);
  if (role) return <RoleDetails workspace={workspace} flow={flow} role={role} />;
  const screen = flow.screens.find((item) => flowScreenNode(item.id) === selected);
  if (screen)
    return (
      <ScreenDetails workspace={workspace} flow={flow} screen={screen}>
        {screen.kind === "authored" ? <PageNodes workspace={workspace} screen={screen} node={node} onNode={onNode} /> : null}
      </ScreenDetails>
    );
  return <Legend flow={flow} />;
}

function Legend({ flow }: { flow: FrontendFlow }) {
  return (
    <>
      <PanelHeader eyebrow="Frontend" title="Pick a card" />
      <div className="panel-body">
        <p className="muted">
          Each decision on this canvas is read from the part of the model that owns it. Change that part and the canvas follows.
        </p>
        <ol className="legend">
          <li>
            <LockIcon size={14} />
            <span>
              <strong>Signed in?</strong> The host session decides it, not the model.
            </span>
          </li>
          <li>
            <UserIcon size={14} />
            <span>
              <strong>Route by role</strong> is the navigation list. A role lands on the first entry it sees.
            </span>
          </li>
          <li>
            <ShieldIcon size={14} />
            <span>
              <strong>May open</strong> is the entity's permissions, checked by the host when the screen is requested.
            </span>
          </li>
          <li>
            <CheckIcon size={14} />
            <span>
              <strong>Action available</strong> is the workflow transition: its starting states and its roles.
            </span>
          </li>
        </ol>
        <p className="muted">A red dashed route is one the host will refuse: the role sees the entry but may not open the screen.</p>
        {flow.dangling.length ? (
          <p className="callout-warn">
            <Tag tone="orange">WARN</Tag> Navigation names {flow.dangling.join(", ")}, which no screen of this model has.
          </p>
        ) : null}
      </div>
    </>
  );
}

function GateDetails({ workspace }: { workspace: Workspace }) {
  const roles = workspace.model.roles;
  return (
    <>
      <PanelHeader eyebrow="Decision" title="Signed in?" />
      <div className="panel-body">
        <p>
          Every screen sits behind the host's session (ADR-0047). The host signs a person in and hands their roles to the app; the
          model does not declare it.
        </p>
        <dl className="facts">
          <dt>Owner</dt>
          <dd>The host session</dd>
          <dt>Roles</dt>
          <dd>{roles.length ? roles.join(", ") : "None declared"}</dd>
        </dl>
        <p className="muted">Nothing on this card is edited in Studio.</p>
      </div>
    </>
  );
}

/** One way to propose a navigation edit: the whole list, written by the host as one draft operation. */
function navigationEdit(workspace: Workspace) {
  const locked = !workspace.canEdit || workspace.busy;
  const edit = (next: NavigationEntry[]) =>
    void workspace.apply("Edit navigation", [{ op: "setNavigation", entries: navigationInput(next) }]);
  return { locked, edit, entries: workspace.model.navigation };
}

function RoleDetails({ workspace, flow, role }: { workspace: Workspace; flow: FrontendFlow; role: FlowRole }) {
  const { model } = workspace;
  const { locked, edit, entries } = navigationEdit(workspace);
  const anyRole = role.name === ANY_ROLE;
  const viewer = { roles: anyRole ? [] : [role.name] };
  const byId = new Map(flow.screens.map((screen) => [screen.id, screen]));
  const landing = entries.findIndex((entry) => byId.has(entry.view) && isNavigationEntryVisible(entry, viewer));
  const refused = role.views
    .map((view) => ({ view, access: screenAccess(byId.get(view)!, role.name, model) }))
    .filter((item): item is { view: string; access: Extract<Access, { kind: "refused" }> } => item.access.kind === "refused");
  return (
    <>
      <PanelHeader eyebrow="Role" title={role.label} />
      <div className="panel-body">
        <dl className="facts">
          <dt>Lands on</dt>
          <dd>{role.views[0] ?? "No entry, so the host names no landing page"}</dd>
          <dt>Sees</dt>
          <dd>{count(role.views.length, "entry", "entries")}</dd>
        </dl>
        <section className="section" aria-label={`Navigation for ${role.label}`}>
          <h3>Navigation</h3>
          {entries.length === 0 ? (
            <p className="muted">The model declares no navigation yet. Pick a list or dashboard screen to add one.</p>
          ) : (
            <ul className="nav-entries">
              {entries.map((entry, index) => {
                const visible = isNavigationEntryVisible(entry, viewer);
                const screen = byId.get(entry.view);
                const access = screen && visible ? screenAccess(screen, role.name, model) : undefined;
                return (
                  <li key={`${entry.view}-${index}`}>
                    {anyRole ? (
                      <span>{entry.view}</span>
                    ) : (
                      <label className="check">
                        <input
                          type="checkbox"
                          aria-label={`Show ${entry.view} to ${role.label}`}
                          checked={visible}
                          disabled={locked}
                          onChange={(event) => edit(setEntryRole(entries, index, role.name, event.target.checked, model.roles))}
                        />
                        <span>{entry.view}</span>
                      </label>
                    )}
                    {index === landing ? <Tag tone="teal">LANDS</Tag> : null}
                    {access?.kind === "refused" ? <Tag tone="red">REFUSED</Tag> : null}
                    {!screen ? <Tag tone="orange">NOT A SCREEN</Tag> : null}
                  </li>
                );
              })}
            </ul>
          )}
          <p className="muted">
            {anyRole
              ? "The model declares no roles, so every signed-in user sees every entry."
              : "The filter shapes the menu only. The host still checks permissions when a screen is requested."}
          </p>
        </section>
        {refused.length ? (
          <section className="section" aria-label="Refused routes">
            <h3>Refused routes</h3>
            {refused.map((item) => (
              <p key={item.view} className="callout-error">
                <Tag tone="red">REFUSED</Tag> <code>{item.view}</code>: {item.access.reason}
              </p>
            ))}
          </section>
        ) : null}
      </div>
    </>
  );
}

function AccessTag({ access }: { access: Access }) {
  if (access.kind === "allowed") return <Tag tone="teal">ALLOWED</Tag>;
  if (access.kind === "on-submit") return <Tag tone="blue">ON SUBMIT</Tag>;
  if (access.kind === "refused") return <Tag tone="red">REFUSED</Tag>;
  return <Tag>OPEN</Tag>;
}

function needs(screen: FlowScreen): string {
  const need = screen.requirement;
  if (need?.operation === "read") return `read on ${need.entity}, without a condition`;
  if (need?.operation === "create") return `create on ${need.entity}; a condition is checked on submit`;
  if (screen.kind === "dashboard") return "Nothing; a figure the role may not read is withheld";
  return "Nothing declared";
}

function notNavigable(screen: FlowScreen): string {
  if (screen.kind === "form") return "A form opens from a list row, and its route needs a record id, so it is not a navigation entry.";
  if (screen.kind === "authored") return "Authored pages are not navigation entries in this version.";
  return "This screen is scaffolded, not declared. Declare it under views to give it a navigation entry.";
}

function reachedFrom(flow: FrontendFlow, screen: FlowScreen): string[] {
  const target = flowScreenNode(screen.id);
  return flow.links
    .filter((link) => link.to === target)
    .map((link) => {
      if (link.from.startsWith("role:")) return flow.roles.find((role) => roleNode(role.name) === link.from)?.label ?? link.from;
      return flow.screens.find((item) => flowScreenNode(item.id) === link.from)?.label ?? link.from;
    });
}

/** The nodes of an authored page, from the document the current revision has. */
function PageNodes({ workspace, screen, node, onNode }: { workspace: Workspace; screen: FlowScreen } & Pick<DetailsProps, "node" | "onNode">) {
  const page = workspace.inspection?.screens.find((item) => item.kind === "authored" && flowScreenId(item) === screen.id);
  if (!page) return null;
  return (
    <LazyView part={nodeProperties} name="page nodes">
      {(NodeProperties) => (
        <NodeProperties workspace={workspace} source={page.source} document={page.document} selected={node} onSelect={onNode} />
      )}
    </LazyView>
  );
}

interface ScreenDetailsProps {
  workspace: Workspace;
  flow: FrontendFlow;
  screen: FlowScreen;
  children?: ReactNode;
}

function ScreenDetails({ workspace, flow, screen, children }: ScreenDetailsProps) {
  const { model } = workspace;
  const sources = reachedFrom(flow, screen);
  return (
    <>
      <PanelHeader eyebrow="Screen" title={screen.label} />
      <div className="panel-body">
        <dl className="facts">
          <dt>Route</dt>
          <dd>
            <code>{screen.route || "None"}</code>
          </dd>
          <dt>Kind</dt>
          <dd>{screen.kind}</dd>
          <dt>Shows</dt>
          <dd>{screen.entity ?? "No entity"}</dd>
          <dt>Needs</dt>
          <dd>{needs(screen)}</dd>
          <dt>Reached from</dt>
          <dd>{sources.length ? sources.join(", ") : "Nothing"}</dd>
        </dl>
        {!screen.reachable ? (
          <p className="callout-warn">
            <Tag tone="orange">WARN</Tag>{" "}
            {sources.length
              ? `No role reaches this screen: it opens from ${sources.join(", ")}, which no role reaches either.`
              : "No role reaches this screen: no navigation entry names it and no list opens it."}
          </p>
        ) : null}
        <section className="section" aria-label="Who may open it">
          <h3>Who may open it</h3>
          <div className="table-scroll">
            <table className="access-table">
              <thead>
                <tr>
                  <th scope="col">Role</th>
                  <th scope="col">Access</th>
                </tr>
              </thead>
              <tbody>
                {flow.roles.map((role) => {
                  const access = screenAccess(screen, role.name, model);
                  return (
                    <tr key={role.name}>
                      <th scope="row">{role.label}</th>
                      <td>
                        <AccessTag access={access} />
                        {access.kind === "refused" ? <p className="muted">{access.reason}</p> : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
        <NavigationSection workspace={workspace} screen={screen} />
        <PageStructure workspace={workspace} screen={screen} />
        {children}
        {screen.kind === "form" ? <ActionsSection screen={screen} /> : null}
        {screen.entity ? (
          <button type="button" className="button" onClick={() => workspace.open("api", { entity: screen.entity })}>
            Open {screen.entity} API <ArrowIcon size={14} />
          </button>
        ) : null}
      </div>
    </>
  );
}

function NavigationSection({ workspace, screen }: { workspace: Workspace; screen: FlowScreen }) {
  const { model } = workspace;
  const { locked, edit, entries } = navigationEdit(workspace);
  const at = screen.entry;
  const entry = entries[at];
  return (
    <section className="section" aria-label="Navigation">
      <h3>Navigation</h3>
      {entry ? (
        <>
          <p>
            Entry {at + 1} of {entries.length}, shown to {entry.roles ? entry.roles.join(", ") : "every role"}.
          </p>
          <div className="form-actions">
            <button
              type="button"
              className="icon-button"
              aria-label={`Move ${screen.label} up`}
              title="Move up"
              disabled={locked || at === 0}
              onClick={() => edit(moveEntry(entries, at, -1))}
            >
              <UpIcon size={16} />
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label={`Move ${screen.label} down`}
              title="Move down"
              disabled={locked || at === entries.length - 1}
              onClick={() => edit(moveEntry(entries, at, 1))}
            >
              <DownIcon size={16} />
            </button>
            <button type="button" className="button danger" disabled={locked} onClick={() => edit(removeEntry(entries, at))}>
              <TrashIcon size={14} /> Remove from navigation
            </button>
          </div>
          {model.roles.length ? (
            <fieldset className="role-filter">
              <legend>Shown to</legend>
              {model.roles.map((role) => (
                <label key={role} className="check">
                  <input
                    type="checkbox"
                    checked={entry.roles === undefined || entry.roles.includes(role)}
                    disabled={locked}
                    onChange={(event) => edit(setEntryRole(entries, at, role, event.target.checked, model.roles))}
                  />{" "}
                  {role}
                </label>
              ))}
              {entry.roles !== undefined ? (
                <button type="button" className="button" disabled={locked} onClick={() => edit(showToEveryRole(entries, at))}>
                  Show to every role
                </button>
              ) : null}
            </fieldset>
          ) : null}
          {model.roles.length ? <p className="muted">Hiding an entry from its last role removes it from navigation.</p> : null}
        </>
      ) : screen.navigable ? (
        <>
          <p className="muted">No navigation entry names this screen yet.</p>
          <div className="form-actions">
            <button type="button" className="button" disabled={locked} onClick={() => edit(addEntry(entries, screen.id))}>
              <PlusIcon size={14} /> Add to navigation
            </button>
          </div>
        </>
      ) : (
        <p className="muted">{notNavigable(screen)}</p>
      )}
      {!workspace.canEdit ? <p className="muted">This model is source-only here, so navigation is edited in its source.</p> : null}
    </section>
  );
}

function ActionsSection({ screen }: { screen: FlowScreen }) {
  return (
    <section className="section" aria-label="Actions">
      <h3>Actions</h3>
      {screen.transitions.length === 0 ? (
        <p className="muted">{screen.entity ?? "This form"} has no workflow, so the form offers save only.</p>
      ) : (
        <>
          <p className="muted">Each action shows only on a record in one of its starting states, and only to the roles that may run it.</p>
          <ul className="action-list">
            {screen.transitions.map((transition) => (
              <li key={transition.name}>
                <code>{transition.name}</code>
                <span className="muted">
                  {transition.from.length ? `From ${transition.from.join(", ")} to ${transition.to}` : "Never runs: it declares no starting state"}
                </span>
                <span className="tag-row">
                  {transition.runners === "everyone" ? <Tag>EVERYONE</Tag> : transition.runners.map((role) => <Tag key={role}>{role}</Tag>)}
                  {transition.runners.length === 0 ? <Tag>NOBODY</Tag> : null}
                  {transition.when ? <Tag tone="purple">GUARD</Tag> : null}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
