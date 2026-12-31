import { useState } from "react";
import type { UIDLNode } from "uidl-runtime";
import type { DraftOperation } from "../../../../packages/studio-server/src/contracts.js";
import { PlusIcon, TrashIcon } from "../icons";
import { STYLE, parseStyle, styleOperation, stylesAt } from "../model/node-properties";
import { TextValue } from "./NodeFields";

interface NodeStyleProps {
  source: string;
  node: UIDLNode;
  locked: boolean;
  apply: (label: string, operation: DraftOperation) => void;
}

/** The styles of one node at one breakpoint. The fields and breakpoints are the runtime's own. */
export function NodeStyle({ source, node, locked, apply }: NodeStyleProps) {
  const [breakpoint, setBreakpoint] = useState("base");
  const [adding, setAdding] = useState("");
  const styles = stylesAt(node, breakpoint);
  const unset = (STYLE.allowedKeys ?? []).filter((field) => !styles.some((style) => style.field === field));
  const next = unset.includes(adding) ? adding : unset[0];
  const write = (field: string, value: unknown) =>
    apply(value === null ? "Remove a style" : "Edit a style", styleOperation(source, node, { field, breakpoint, value }));
  return (
    <section className="section" aria-label="Style">
      <h3>Style</h3>
      <div className="node-field">
        <label htmlFor="node-breakpoint">From screen width</label>
        <select id="node-breakpoint" value={breakpoint} onChange={(event) => setBreakpoint(event.target.value)}>
          {STYLE.breakpoints?.map((item) => (
            <option key={item} value={item}>
              {item === "base" ? "base (every width)" : item}
            </option>
          ))}
        </select>
      </div>
      {styles.length ? (
        <ul className="structure-list">
          {styles.map(({ field, value }) => (
            <li key={`${breakpoint}:${field}:${value}`} className="node-style">
              <TextValue
                label={field}
                value={value}
                locked={locked}
                parse={(text) => parseStyle(field, text)}
                onCommit={(value) => write(field, value)}
              />
              <button
                type="button"
                className="icon-button"
                aria-label={`Remove ${field}`}
                title="Remove"
                disabled={locked}
                onClick={() => write(field, null)}
              >
                <TrashIcon size={14} />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">Nothing set at this width.</p>
      )}
      <AddStyle
        key={`${breakpoint}:${next}`}
        fields={unset}
        field={next}
        locked={locked}
        onField={setAdding}
        onAdd={write}
      />
    </section>
  );
}

interface AddStyleProps {
  fields: readonly string[];
  field: string | undefined;
  locked: boolean;
  onField: (field: string) => void;
  onAdd: (field: string, value: unknown) => void;
}

function AddStyle({ fields, field, locked, onField, onAdd }: AddStyleProps) {
  const [text, setText] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  if (!field) return null;
  const add = () => {
    const parsed = parseStyle(field, text);
    if ("problem" in parsed) setProblem(parsed.problem);
    else onAdd(field, parsed.value);
  };
  return (
    <div className="node-field">
      <label htmlFor="node-style-field">Add a style</label>
      <div className="node-add">
        <select id="node-style-field" value={field} disabled={locked} onChange={(event) => onField(event.target.value)}>
          {fields.map((item) => (
            <option key={item} value={item}>
              {item}
            </option>
          ))}
        </select>
        <input
          aria-label={`Value of ${field}`}
          value={text}
          disabled={locked}
          spellCheck={false}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") add();
          }}
        />
        <button type="button" className="button" disabled={locked || !text.trim()} onClick={add}>
          <PlusIcon size={14} /> Add
        </button>
      </div>
      {problem ? (
        <p className="callout-error" role="alert">
          {problem}
        </p>
      ) : null}
    </div>
  );
}
