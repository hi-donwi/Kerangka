import { useEffect, useMemo, useState } from "react";
import type { ComponentPropDescriptor, UIDLNode } from "uidl-runtime";
import type { DraftOperation, UidlNodeGroup } from "../../../../packages/studio-server/src/contracts.js";
import { GROUPS, pageNodes, parseGroup } from "../model/node-properties";
import { readEditorComponents, type EditorComponents } from "../studio-api";
import { PropField } from "./NodeFields";
import { NodeStyle } from "./NodeStyle";
import type { Workspace } from "./workspace";

interface NodePropertiesProps {
  workspace: Workspace;
  /** The page's own file, and the document the current revision has. */
  source: string;
  document: unknown;
  /** The node selected here or in the preview. */
  selected: string | null;
  onSelect: (node: string | null) => void;
}

/**
 * The nodes of an authored page and what one of them carries. Each change is one draft
 * operation. A field starts over when the value it shows changes in the draft, so text typed over
 * an older value is never sent over a newer one; the host refuses a revision that is out of date.
 */
export function NodeProperties({ workspace, source, document, selected, onSelect }: NodePropertiesProps) {
  const nodes = useMemo(() => pageNodes(document), [document]);
  const node = nodes.find((item) => item.node.id === selected)?.node;
  const locked = !workspace.canEdit || workspace.busy;
  const apply = (label: string, operation: DraftOperation) => void workspace.apply(label, [operation]);
  const edit = { source, locked, apply };
  return (
    <>
      <section className="section" aria-label="Page node">
        <h3>Page node</h3>
        <div className="node-field">
          <label htmlFor="page-node">Node</label>
          <select id="page-node" value={node?.id ?? ""} onChange={(event) => onSelect(event.target.value || null)}>
            <option value="">Pick a node, or select one in the preview</option>
            {nodes.map((item) => (
              <option key={item.node.id} value={item.node.id}>
                {`${"\u00a0\u00a0".repeat(item.depth)}${item.node.type} ${item.node.id}`}
              </option>
            ))}
          </select>
        </div>
      </section>
      {node ? (
        <div key={node.id} className="node-sections">
          <NodeProps node={node} {...edit} />
          <NodeStyle node={node} {...edit} />
          <section className="section" aria-label="Behavior">
            <h3>Behavior</h3>
            {GROUPS.map((group) => (
              <NodeGroup key={`${group.key}:${JSON.stringify(node[group.key])}`} node={node} group={group} {...edit} />
            ))}
          </section>
        </div>
      ) : null}
    </>
  );
}

interface EditProps {
  node: UIDLNode;
  source: string;
  locked: boolean;
  apply: (label: string, operation: DraftOperation) => void;
}

/** The component descriptions of the installed runtime, read once from the host's build. */
function useComponents(): EditorComponents | "loading" | "failed" {
  const [components, setComponents] = useState<EditorComponents | "loading" | "failed">("loading");
  useEffect(() => {
    let shown = true;
    readEditorComponents().then(
      (value) => shown && setComponents(value),
      () => shown && setComponents("failed"),
    );
    return () => {
      shown = false;
    };
  }, []);
  return components;
}

function NodeProps({ node, source, locked, apply }: EditProps) {
  const components = useComponents();
  const props: readonly ComponentPropDescriptor[] | undefined =
    typeof components === "string" ? undefined : components[node.type]?.props;
  const note =
    components === "loading"
      ? "Reading the component's properties"
      : components === "failed"
        ? "The component descriptions could not be read. Styles and behavior can still be edited."
        : `${node.type} declares no properties.`;
  return (
    <section className="section" aria-label="Properties">
      <h3>{node.type}</h3>
      {props?.length ? (
        props.map((prop) => (
          <PropField
            key={`${prop.name}:${JSON.stringify(node.props?.[prop.name])}`}
            prop={prop}
            value={node.props?.[prop.name]}
            locked={locked}
            onCommit={(value) =>
              apply("Edit a property", { op: "uidlSetNodeProp", source, node: node.id, prop: { key: prop.name, value } })
            }
          />
        ))
      ) : (
        <p className="muted">{note}</p>
      )}
    </section>
  );
}

interface NodeGroupProps extends EditProps {
  group: (typeof GROUPS)[number];
}

/** One property group as JSON, checked by the runtime's schema before it is sent. */
function NodeGroup({ node, group, source, locked, apply }: NodeGroupProps) {
  const current = node[group.key];
  const written = current === undefined ? "" : JSON.stringify(current, null, 2);
  const [text, setText] = useState(written);
  const [problem, setProblem] = useState<string | null>(null);
  const id = `node-${group.key}`;
  const send = (value: Record<string, unknown> | null) =>
    apply(`Edit ${group.key}`, { op: "uidlSetNodeGroup", source, node: node.id, group: group.key as UidlNodeGroup, value });
  const commit = () => {
    const parsed = parseGroup(group.key, text);
    if ("problem" in parsed) return setProblem(parsed.problem);
    setProblem(null);
    send(parsed.value);
  };
  return (
    <details className="node-group" open={current !== undefined}>
      <summary>{group.label}</summary>
      <p id={`${id}-note`} className="muted">
        {group.description}
      </p>
      <textarea
        aria-label={`${group.label} as JSON`}
        aria-describedby={`${id}-note`}
        aria-invalid={problem !== null}
        value={text}
        rows={Math.min(12, text.split("\n").length + 2)}
        disabled={locked}
        spellCheck={false}
        onChange={(event) => setText(event.target.value)}
      />
      {problem ? (
        <p className="callout-error" role="alert">
          {problem}
        </p>
      ) : null}
      <div className="form-actions">
        <button type="button" className="button" disabled={locked || text === written || !text.trim()} onClick={commit}>
          Apply {group.label.toLowerCase()}
        </button>
        {current !== undefined ? (
          <button type="button" className="button danger" disabled={locked} onClick={() => send(null)}>
            Remove
          </button>
        ) : null}
      </div>
    </details>
  );
}
