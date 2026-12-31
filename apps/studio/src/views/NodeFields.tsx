import { useId, useState } from "react";
import type { ComponentPropDescriptor } from "uidl-runtime";
import { editedAsJson, parseProp, type Parsed } from "../model/node-properties";

interface TextValueProps {
  label: string;
  value: string;
  locked: boolean;
  multiline?: boolean;
  parse: (text: string) => Parsed;
  onCommit: (value: unknown) => void;
}

/** A value sent when the field loses focus or Enter is pressed, never per keystroke. */
export function TextValue({ label, value, locked, multiline = false, parse, onCommit }: TextValueProps) {
  const id = useId();
  const [text, setText] = useState(value);
  const [problem, setProblem] = useState<string | null>(null);
  const commit = () => {
    if (text === value) return setProblem(null);
    const parsed = parse(text);
    if ("problem" in parsed) return setProblem(parsed.problem);
    setProblem(null);
    onCommit(parsed.value);
  };
  const shared = {
    id,
    value: text,
    disabled: locked,
    spellCheck: false,
    "aria-invalid": problem !== null,
    "aria-describedby": problem ? `${id}-problem` : undefined,
    onChange: (event: { target: { value: string } }) => setText(event.target.value),
    onBlur: commit,
  };
  return (
    <div className="node-field">
      <label htmlFor={id}>{label}</label>
      {multiline ? (
        <textarea {...shared} rows={Math.min(10, text.split("\n").length + 1)} />
      ) : (
        <input
          {...shared}
          onKeyDown={(event) => {
            if (event.key === "Enter") commit();
            if (event.key === "Escape") {
              setText(value);
              setProblem(null);
            }
          }}
        />
      )}
      {problem ? (
        <p id={`${id}-problem`} className="callout-error" role="alert">
          {problem}
        </p>
      ) : null}
    </div>
  );
}

interface PropFieldProps {
  prop: ComponentPropDescriptor;
  value: unknown;
  locked: boolean;
  onCommit: (value: unknown) => void;
}

/** One component prop, with the control its descriptor asks for. */
export function PropField({ prop, value, locked, onCommit }: PropFieldProps) {
  const id = useId();
  const json = editedAsJson(prop, value);
  const label = prop.required ? `${prop.name} (required)` : prop.name;
  const options = prop.type === "boolean" ? ["true", "false"] : prop.type === "enum" ? (prop.values ?? []) : undefined;
  if (options && !json)
    return (
      <div className="node-field">
        <label htmlFor={id}>{label}</label>
        <select
          id={id}
          value={value === undefined ? "" : String(value)}
          disabled={locked}
          onChange={(event) => {
            const parsed = parseProp(prop, event.target.value);
            if ("value" in parsed) onCommit(parsed.value);
          }}
        >
          {value === undefined ? (
            <option value="" disabled>
              Not set
            </option>
          ) : null}
          {options.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      </div>
    );
  return (
    <TextValue
      label={label}
      value={value === undefined ? "" : json ? JSON.stringify(value, null, 2) : String(value)}
      multiline={json}
      locked={locked}
      parse={(text) => parseProp(prop, text, json)}
      onCommit={onCommit}
    />
  );
}
