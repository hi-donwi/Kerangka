/**
 * The editor of a list of embedded rows (invoice lines), the one component the screens ask the
 * host for. The projector emits a `custom` node named `EmbeddedRows` with the columns the row's
 * entity declares; the rows live in the document state under `field`, and the form's save sends
 * them with the rest of the record. The server checks every row and names a failing cell by its
 * path (`lines.1.qty`), which this shows under that cell.
 */

import type { ChangeEvent } from "react";
import { fromLocalInput, toLocalInput } from "./DateTimeInput.js";

type Row = Record<string, unknown>;

interface Column {
  key: string;
  label: string;
  kind: "text" | "number" | "decimal" | "date" | "datetime" | "boolean" | "select";
  required?: boolean;
  min?: number;
  max?: number;
  options?: Array<{ value: string; label: string }>;
}

interface Props {
  field: string;
  label: string;
  addLabel: string;
  columns: Column[];
  value?: unknown;
  errors?: unknown;
  onAction?: (action: unknown) => void;
}

/** A row with a blank cell leaves the key out, so the server sees it as missing, not as "". */
export function withCell(row: Row, key: string, value: unknown): Row {
  const next = { ...row };
  if (value === "" || value === undefined) delete next[key];
  else next[key] = value;
  return next;
}

export function EmbeddedRows({ field, label, addLabel, columns, value, errors, onAction }: Props) {
  const rows: Row[] = Array.isArray(value) ? (value as Row[]) : [];
  const problems = (errors && typeof errors === "object" ? errors : {}) as Record<string, string>;
  const change = (next: Row[]) => onAction?.({ setState: { path: field, value: next } });
  const edit = (index: number, key: string, cell: unknown) =>
    change(rows.map((row, at) => (at === index ? withCell(row, key, cell) : row)));

  const control = (column: Column, row: Row, index: number) => {
    const id = `${field}-${index}-${column.key}`;
    const held = row[column.key];
    const common = { id, "aria-label": `${label} ${index + 1} ${column.label}`, "aria-invalid": problems[`${field}.${index}.${column.key}`] ? true : undefined };
    if (column.kind === "boolean") {
      return <input {...common} type="checkbox" checked={held === true} onChange={(e) => edit(index, column.key, e.target.checked)} />;
    }
    if (column.kind === "select") {
      return (
        <select {...common} value={typeof held === "string" ? held : ""} onChange={(e: ChangeEvent<HTMLSelectElement>) => edit(index, column.key, e.target.value)}>
          <option value="" />
          {(column.options ?? []).map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      );
    }
    if (column.kind === "number") {
      return (
        <input
          {...common}
          type="number"
          min={column.min}
          max={column.max}
          value={typeof held === "number" || typeof held === "string" ? String(held) : ""}
          onChange={(e) => edit(index, column.key, e.target.value === "" ? "" : Number(e.target.value))}
        />
      );
    }
    if (column.kind === "datetime") {
      return (
        <input
          {...common}
          type="datetime-local"
          value={toLocalInput(held)}
          onChange={(e) => {
            const next = e.target.value === "" ? "" : fromLocalInput(e.target.value);
            if (next !== undefined) edit(index, column.key, next);
          }}
        />
      );
    }
    return (
      <input
        {...common}
        type={column.kind === "date" ? "date" : "text"}
        inputMode={column.kind === "decimal" ? "decimal" : undefined}
        value={typeof held === "string" || typeof held === "number" ? String(held) : ""}
        onChange={(e) => edit(index, column.key, e.target.value)}
      />
    );
  };

  return (
    <div className="rows" data-field={field}>
      <div className="rows-title">{label}</div>
      {rows.length > 0 ? (
        <table>
          <thead>
            <tr>
              {columns.map((column) => (
                <th key={column.key} scope="col">
                  {column.label}
                  {column.required ? " *" : ""}
                </th>
              ))}
              <th scope="col">
                <span className="visually-hidden">Remove</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => (
              <tr key={index}>
                {columns.map((column) => {
                  const problem = problems[`${field}.${index}.${column.key}`];
                  return (
                    <td key={column.key} className={problem ? "has-problem" : undefined} data-kind={column.kind} data-label={column.required ? `${column.label} *` : column.label}>
                      {control(column, row, index)}
                      {problem ? <div className="rows-problem">{problem}</div> : null}
                    </td>
                  );
                })}
                <td>
                  <button type="button" className="rows-remove" aria-label={`Remove ${label} ${index + 1}`} onClick={() => change(rows.filter((_, at) => at !== index))}>
                    Remove
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div className="rows-empty">Nothing here yet.</div>
      )}
      <button type="button" className="rows-add" onClick={() => change([...rows, {}])}>
        {addLabel}
      </button>
    </div>
  );
}
