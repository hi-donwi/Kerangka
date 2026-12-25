import { normalizeField } from "../../../../packages/compiler/src/shorthand.js";
import type { FieldDefinition } from "../../../../packages/compiler/src/types.js";

/**
 * The column editor's form, and the field definition it writes.
 *
 * A plain column is written in the shorthand the reference models use ("string!"); a
 * column with constraints is written in the object form. What the form does not show, such as
 * a rename marker or the length of a text, is carried over untouched.
 */

export const FIELD_TYPES = [
  "string",
  "text",
  "int",
  "decimal",
  "float",
  "bool",
  "date",
  "datetime",
  "time",
  "uuid",
  "email",
  "url",
  "json",
  "enum",
  "ref",
] as const;

const NUMERIC = new Set(["int", "integer", "decimal", "float"]);
const SHOWN = new Set(["type", "required", "unique", "default", "values", "target", "description"]);
/** What only means something for the type it was written for. */
const OF_THE_TYPE = new Set(["precision", "scale", "element", "min", "max"]);
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED = new Set(["__proto__", "constructor", "prototype"]);

export interface FieldForm {
  name: string;
  type: string;
  required: boolean;
  unique: boolean;
  defaultValue: string;
  min: string;
  max: string;
  /** Enum values, comma separated. */
  values: string;
  target: string;
  description: string;
}

export type FieldBuild = { ok: true; definition: string | Record<string, unknown> } | { ok: false; error: string };

export const isNumericType = (type: string) => NUMERIC.has(type);

export function emptyForm(): FieldForm {
  return { name: "", type: "string", required: false, unique: false, defaultValue: "", min: "", max: "", values: "", target: "", description: "" };
}

export function formFromDefinition(name: string, definition: FieldDefinition): FieldForm {
  return {
    name,
    type: definition.type,
    required: definition.required,
    unique: definition.unique === true,
    defaultValue: definition.default === undefined || definition.default === null ? "" : String(definition.default),
    min: definition.min === undefined ? "" : String(definition.min),
    max: definition.max === undefined ? "" : String(definition.max),
    values: (definition.values ?? []).join(", "),
    target: definition.target ?? "",
    description: definition.description ?? "",
  };
}

function number(value: string, label: string, integer: boolean): number | string {
  const parsed = Number(value);
  if (value.trim() === "" || !Number.isFinite(parsed)) return `${label} must be a number.`;
  if (integer && !Number.isInteger(parsed)) return `${label} must be a whole number.`;
  return parsed;
}

export function definitionFromForm(form: FieldForm, previous: string | Record<string, unknown> | null = null): FieldBuild {
  const name = form.name.trim();
  if (!IDENTIFIER.test(name) || RESERVED.has(name)) return { ok: false, error: "Use letters, digits, and underscores, starting with a letter." };
  const type = form.type;
  const integer = type === "int" || type === "integer";
  const value: Record<string, unknown> = { type };
  if (form.required) value.required = true;
  if (form.unique) value.unique = true;

  let values: string[] | undefined;
  if (type === "enum") {
    values = form.values.split(",").map((item) => item.trim()).filter(Boolean);
    if (!values.length) return { ok: false, error: "An enum needs at least one value." };
    if (values.some((item) => !IDENTIFIER.test(item))) return { ok: false, error: "Enum values use letters, digits, and underscores." };
    if (new Set(values).size !== values.length) return { ok: false, error: "Enum values must be distinct." };
    value.values = values;
  }
  if (type === "ref") {
    if (!form.target.trim()) return { ok: false, error: "Choose the table this column points to." };
    value.target = form.target.trim();
  }
  if (isNumericType(type)) {
    if (form.min.trim()) {
      const min = number(form.min, "Minimum", integer);
      if (typeof min === "string") return { ok: false, error: min };
      value.min = min;
    }
    if (form.max.trim()) {
      const max = number(form.max, "Maximum", integer);
      if (typeof max === "string") return { ok: false, error: max };
      value.max = max;
    }
    if (typeof value.min === "number" && typeof value.max === "number" && value.min > value.max) {
      return { ok: false, error: "Minimum is larger than maximum." };
    }
  }
  if (form.defaultValue.trim()) {
    const raw = form.defaultValue.trim();
    if (isNumericType(type)) {
      const parsed = number(raw, "Default", integer);
      if (typeof parsed === "string") return { ok: false, error: parsed };
      value.default = parsed;
    } else if (type === "bool" || type === "boolean") {
      if (raw !== "true" && raw !== "false") return { ok: false, error: "Default must be true or false." };
      value.default = raw === "true";
    } else if (type === "enum") {
      if (!values?.includes(raw)) return { ok: false, error: "Default must be one of the enum values." };
      value.default = raw;
    } else {
      value.default = raw;
    }
  }
  if (form.description.trim()) value.description = form.description.trim();
  if (previous) {
    const before = normalizeField(previous as string | FieldDefinition);
    const kept = Object.entries(before).filter(([key, item]) => {
      if (item === undefined || SHOWN.has(key)) return false;
      if ((key === "min" || key === "max") && isNumericType(type)) return false;
      return !OF_THE_TYPE.has(key) || before.type === type;
    });
    Object.assign(value, Object.fromEntries(kept));
    // The form shows a value such as a list or an object as text, which is not how it is written.
    const written = before.default;
    if (typeof written === "object" && written !== null && before.type === type && String(written) === form.defaultValue) value.default = written;
  }
  const plain = Object.keys(value).every((key) => key === "type" || key === "required");
  if (plain && !(previous && typeof previous === "object")) return { ok: true, definition: `${type}${form.required ? "!" : ""}` };
  return { ok: true, definition: value };
}
