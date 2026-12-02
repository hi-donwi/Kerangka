import { useEffect, useMemo, useState, type FormEvent } from "react";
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
import { ArrowIcon, DatabaseIcon, KeyIcon, LinkIcon, PlusIcon } from "../icons";
import { tableKey } from "../layout-keys";
import type { ErdColumn, ErdTable } from "../model/erd";
import { findEntity } from "../model/source";
import { Empty, PanelHeader, Tag, count } from "../ui";
import { FieldEditor } from "./FieldEditor";
import type { Workspace } from "./workspace";

type TableData = { table: ErdTable; selected: boolean; column?: string; onColumn: (entity: string, column: string) => void };
type TableNode = Node<TableData, "table">;

function ColumnRow({ column, active, onPick }: { column: ErdColumn; active: boolean; onPick: () => void }) {
  return (
    <li className={`col ${column.system ? "col-system" : ""} ${active ? "is-active" : ""}`}>
      <button type="button" className="col-button nodrag" onClick={onPick} aria-label={`Column ${column.name}`}>
        <span className="col-key">{column.key ? <KeyIcon size={12} label="Primary key" /> : column.target ? <LinkIcon size={12} label="Reference" /> : null}</span>
        <span className="col-name">
          {column.name}
          {column.required && !column.system ? <span className="req" title="Required">*</span> : null}
        </span>
        <span className={`col-type ${column.invalid ? "is-invalid" : ""}`}>{column.typeLabel}</span>
      </button>
      {column.target ? <Handle type="source" position={Position.Right} id={column.name} /> : null}
    </li>
  );
}

function TableCard({ data }: NodeProps<TableNode>) {
  const { table } = data;
  const own = table.columns.filter((column) => !column.system);
  const system = table.columns.filter((column) => column.system);
  return (
    <div className={`card card-erd ${data.selected ? "is-selected" : ""}`}>
      <Handle type="target" position={Position.Left} id="in" />
      <div className="erd-head">
        <DatabaseIcon size={14} />
        <span className="card-title">{table.entity}</span>
        <code className="card-sub">{table.table}</code>
      </div>
      <ul className="cols">
        {own.map((column) => (
          <ColumnRow key={column.name} column={column} active={data.column === column.name} onPick={() => data.onColumn(table.entity, column.name)} />
        ))}
      </ul>
      {system.length ? (
        <ul className="cols cols-system" aria-label="System columns">
          {system.map((column) => (
            <ColumnRow key={column.name} column={column} active={data.column === column.name} onPick={() => data.onColumn(table.entity, column.name)} />
          ))}
        </ul>
      ) : null}
      {table.workflow || table.ruleCount ? (
        <div className="card-foot">
          {table.workflow ? <Tag tone="teal">workflow {count(table.workflow.states.length, "state")}</Tag> : null}
          {table.ruleCount ? <Tag tone="orange">{count(table.ruleCount, "rule")}</Tag> : null}
        </div>
      ) : null}
    </div>
  );
}

const nodeTypes = { table: TableCard };

export function DataView({ workspace, focus }: { workspace: Workspace; focus?: string }) {
  const { erd, layout } = workspace;
  const [selected, setSelected] = useState<string | null>(focus ?? null);
  const [column, setColumn] = useState<string | null>(null);
  const [adding, setAdding] = useState<"table" | "column" | null>(null);
  const [nodes, setNodes] = useState<TableNode[]>([]);

  useEffect(() => {
    if (focus) setSelected(focus);
  }, [focus]);

  const pickColumn = (entity: string, name: string) => {
    setSelected(entity);
    setColumn(name);
    setAdding(null);
  };

  useEffect(() => {
    setNodes((current) => {
      const previous = new Map(current.map((node) => [node.id, node.position]));
      return erd.tables.map((table, index): TableNode => ({
        id: `table:${table.entity}`,
        type: "table",
        position: previous.get(`table:${table.entity}`) ?? layout.positions[tableKey(table.entity)] ?? { x: (index % 3) * 320, y: Math.floor(index / 3) * 360 },
        data: { table, selected: false, onColumn: pickColumn },
      }));
    });
  }, [erd, layout.loaded]);

  const shown = useMemo(
    () =>
      nodes.map((node) => ({
        ...node,
        data: { ...node.data, selected: node.data.table.entity === selected, column: node.data.table.entity === selected ? (column ?? undefined) : undefined },
      })),
    [nodes, selected, column],
  );
  const edges = useMemo<Edge[]>(
    () =>
      erd.relations
        .filter((relation) => erd.tables.some((table) => table.entity === relation.to))
        .map((relation) => ({
          id: relation.id,
          source: `table:${relation.from}`,
          sourceHandle: relation.field,
          target: `table:${relation.to}`,
          targetHandle: "in",
          type: "smoothstep",
          label: relation.many ? "many" : "one",
          markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14 },
          className: "edge-ref",
        })),
    [erd],
  );

  const table = erd.tables.find((item) => item.entity === selected);
  return (
    <div className="view view-split">
      <section className="canvas-panel" aria-label="Data canvas">
        <div className="canvas-head">
          <div>
            <p className="eyebrow">Data</p>
            <h1>Tables and relations</h1>
          </div>
          <div className="canvas-tools">
            <span className="canvas-stats">
              <span>{count(erd.tables.length, "table")}</span>
              <span>{count(erd.relations.length, "relation")}</span>
            </span>
            <button
              type="button"
              className="button"
              disabled={!workspace.canEdit || workspace.busy}
              onClick={() => {
                setAdding("table");
                setColumn(null);
              }}
            >
              <PlusIcon size={14} /> Add table
            </button>
          </div>
        </div>
        {erd.tables.length ? (
          <div className="flow" data-testid="data-canvas">
            <ReactFlow
              nodes={shown}
              edges={edges}
              nodeTypes={nodeTypes}
              onNodesChange={(changes: NodeChange<TableNode>[]) => setNodes((current) => applyNodeChanges(changes, current))}
              onNodeDragStop={(_, node) => layout.move(tableKey(node.data.table.entity), node.position)}
              onNodeClick={(_, node) => {
                setSelected(node.data.table.entity);
                setAdding(null);
              }}
              onPaneClick={() => {
                setSelected(null);
                setColumn(null);
              }}
              fitView
              fitViewOptions={{ padding: 0.25, maxZoom: 1 }}
              minZoom={0.3}
              proOptions={{ hideAttribution: true }}
              nodesConnectable={false}
            >
              <Background gap={20} size={1} />
              <Controls showInteractive={false} />
            </ReactFlow>
          </div>
        ) : (
          <Empty title="No tables yet">Add the first table. Its REST endpoints and SQL are generated from it.</Empty>
        )}
        <ul className="chip-list" aria-label="Tables">
          {erd.tables.map((item) => (
            <li key={item.entity}>
              <button
                type="button"
                aria-pressed={item.entity === selected}
                onClick={() => {
                  setSelected(item.entity);
                  setColumn(null);
                  setAdding(null);
                }}
              >
                Table {item.entity}
              </button>
            </li>
          ))}
        </ul>
      </section>
      <aside className="inspector" aria-label="Data details">
        {adding === "table" ? (
          <AddTable
            workspace={workspace}
            onDone={(name) => {
              setAdding(null);
              if (name) setSelected(name);
            }}
          />
        ) : table ? (
          <TableInspector
            key={table.entity}
            workspace={workspace}
            table={table}
            column={column}
            adding={adding === "column"}
            onColumn={(name) => {
              setColumn(name);
              setAdding(null);
            }}
            onAdd={() => {
              setAdding("column");
              setColumn(null);
            }}
            onDone={(name) => {
              setAdding(null);
              setColumn(name ?? null);
            }}
          />
        ) : (
          <>
            <PanelHeader eyebrow="Data" title="Pick a table" />
            <div className="panel-body">
              <p className="muted">
                Each table is an entity in the model. Columns marked as system are added by the generator, such as timestamps.
              </p>
            </div>
          </>
        )}
      </aside>
    </div>
  );
}

function TableInspector({
  workspace,
  table,
  column,
  adding,
  onColumn,
  onAdd,
  onDone,
}: {
  workspace: Workspace;
  table: ErdTable;
  column: string | null;
  adding: boolean;
  onColumn: (name: string) => void;
  onAdd: () => void;
  onDone: (name?: string) => void;
}) {
  const entity = findEntity(workspace.model, table.entity);
  const picked = table.columns.find((item) => item.name === column);
  const field = entity?.fields.find((item) => item.name === column);
  return (
    <>
      <PanelHeader eyebrow="Table" title={table.entity}>
        <button type="button" className="button" disabled={!workspace.canEdit || workspace.busy} onClick={onAdd}>
          <PlusIcon size={14} /> Add column
        </button>
      </PanelHeader>
      <div className="panel-body">
        {adding ? (
          <section className="section" aria-label="New column">
            <h3>New column</h3>
            <FieldEditor workspace={workspace} entity={table.entity} onDone={onDone} />
          </section>
        ) : picked ? (
          <section className="section" aria-label={`Column ${picked.name}`}>
            <h3>
              Column <code>{picked.name}</code>
            </h3>
            {picked.system ? (
              <p className="muted">Added by the generator. It is not part of the model, so it is not edited here.</p>
            ) : (
              <FieldEditor workspace={workspace} entity={table.entity} field={field} onDone={onDone} />
            )}
            {picked.sql ? (
              <>
                <h4>SQL</h4>
                <pre className="code" tabIndex={0}>
                  {picked.sql}
                </pre>
              </>
            ) : null}
          </section>
        ) : null}
        <section className="section" aria-label="Columns">
          <h3>Columns</h3>
          <ul className="column-list">
            {table.columns.map((item) => (
              <li key={item.name}>
                <button type="button" aria-pressed={item.name === column} onClick={() => onColumn(item.name)}>
                  <span className="col-name">
                    {item.name}
                    {item.required && !item.system ? <span className="req">*</span> : null}
                  </span>
                  <span className="col-type">{item.typeLabel}</span>
                  {item.system ? <Tag>system</Tag> : null}
                  {item.key ? <Tag tone="purple">key</Tag> : null}
                </button>
              </li>
            ))}
          </ul>
        </section>
        {entity?.rules.length ? (
          <section className="section">
            <h3>Rules</h3>
            <ul className="plain-list">
              {entity.rules.map((rule) => (
                <li key={rule.id}>
                  <code>{rule.id}</code> {rule.message}
                </li>
              ))}
            </ul>
            <button type="button" className="link-button" onClick={() => workspace.open("api", { entity: table.entity })}>
              Edit rules in API flow <ArrowIcon size={14} />
            </button>
          </section>
        ) : null}
        {table.sql ? (
          <section className="section">
            <h3>Generated SQL</h3>
            <pre className="code" tabIndex={0}>
              {table.sql}
            </pre>
          </section>
        ) : (
          <p className="muted">No generated SQL for this table yet. Fix the problems listed to see it.</p>
        )}
      </div>
    </>
  );
}

const KEY_TYPES = ["uuid", "string", "int"] as const;

function AddTable({ workspace, onDone }: { workspace: Workspace; onDone: (name?: string) => void }) {
  const [name, setName] = useState("");
  const [keyType, setKeyType] = useState<(typeof KEY_TYPES)[number]>("uuid");
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const entity = name.trim();
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(entity)) {
      setError("Use letters, digits, and underscores, starting with a letter. PascalCase reads best, such as Customer.");
      return;
    }
    if (workspace.model.entities.some((item) => item.name === entity)) {
      setError(`A table named ${entity} already exists.`);
      return;
    }
    setError(null);
    const applied = await workspace.apply(`Add table ${entity}`, [{ op: "addEntity", entity, fields: { id: `${keyType}!` } }]);
    if (applied) onDone(entity);
  };
  return (
    <>
      <PanelHeader eyebrow="Data" title="New table" />
      <div className="panel-body">
        <form className="form" aria-label="Add a table" onSubmit={submit}>
          <div className="form-row">
            <label htmlFor="table-name">Table name</label>
            <input id="table-name" value={name} placeholder="Customer" autoComplete="off" spellCheck={false} onChange={(event) => setName(event.target.value)} />
          </div>
          <div className="form-row">
            <label htmlFor="table-key">Key column type</label>
            <select id="table-key" value={keyType} onChange={(event) => setKeyType(event.target.value as (typeof KEY_TYPES)[number])}>
              {KEY_TYPES.map((type) => (
                <option key={type} value={type}>
                  id: {type}
                </option>
              ))}
            </select>
          </div>
          <p className="muted">The table starts with a required id column. Add the rest once it is on the canvas.</p>
          {error ? (
            <p className="form-error" role="alert">
              {error}
            </p>
          ) : null}
          <div className="form-actions">
            <button type="submit" className="button primary" disabled={workspace.busy}>
              Add table
            </button>
            <button type="button" className="button" onClick={() => onDone()}>
              Cancel
            </button>
          </div>
        </form>
      </div>
    </>
  );
}
