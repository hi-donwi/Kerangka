import type { DraftOperation, SourceText, StudioDiagnostic } from "./contracts.js";
import { findPath, insertEntry, parseJson, removeEntry, setValue, type JsonNode } from "./json-edit.js";

/** A list recipe's layout edit: its columns, or the form its rows open in. */
export type ListLayoutOperation = Extract<DraftOperation, { op: "setListColumns" | "setListOpen" }>;

function stringAt(text: string, node: JsonNode | undefined): string | undefined {
  if (!node || node.kind !== "string") return undefined;
  try {
    const value = JSON.parse(text.slice(node.start, node.end));
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Write one key of a list recipe (`views.<id>.columns` or `views.<id>.open`), or remove it so
 * the projector's default applies again. Only that value changes; every other byte is kept.
 * The host checks that the view is a list recipe and that each name is on its entity; the
 * compiler answers for the rest on the draft.
 */
export function applyListLayout(
  entry: string,
  source: SourceText,
  operation: ListLayoutOperation,
  diagnostics: StudioDiagnostic[],
): string | undefined {
  const key = operation.op === "setListColumns" ? "columns" : "open";
  const path = `/views/${operation.view.replace(/~/g, "~0").replace(/\//g, "~1")}`;
  const refuse = (code: string, message: string, hint?: string): undefined => {
    diagnostics.push({ severity: "error", code, source: entry, path, message, ...(hint ? { hint } : {}) });
    return undefined;
  };
  if (source.format !== "json")
    return refuse("STUDIO_WRITE_UNSUPPORTED", "Only JSON sources accept visual writes in this version.", "YAML stays source-only.");
  let root: JsonNode;
  try {
    root = parseJson(source.text);
  } catch (error) {
    diagnostics.push({
      severity: "error",
      code: "STUDIO_DRAFT_PARSE",
      source: entry,
      message: error instanceof Error ? error.message : "The source is not valid JSON.",
    });
    return undefined;
  }
  const text = source.text;
  const viewNode = findPath(root, ["views", operation.view]);
  const entity = stringAt(text, findPath(root, ["views", operation.view, "list"]));
  if (!viewNode || viewNode.kind !== "object" || !entity)
    return refuse("STUDIO_OPERATION_TARGET", `View '${operation.view}' is not a generated list recipe.`, "Declare a view with a list target.");

  let value: string | undefined;
  if (operation.op === "setListColumns") {
    const fields = findPath(root, ["entities", entity, "fields"]);
    const known = new Set(fields?.kind === "object" ? fields.entries.map((item) => item.key) : []);
    // A related column (`customer.name`) starts at a field of this entity.
    const missing = operation.columns.filter((column) => !known.has(column.split(".")[0]!));
    if (missing.length)
      return refuse("STUDIO_FIELD_MISSING", `A column names a field that is not on '${entity}': ${missing.join(", ")}.`);
    if (operation.columns.length) value = `[${operation.columns.map((column) => JSON.stringify(column)).join(", ")}]`;
  } else if (operation.open !== null) {
    const target = stringAt(text, findPath(root, ["views", operation.open, "form"]));
    if (target !== entity)
      return refuse("STUDIO_OPERATION_TARGET", `View '${operation.open}' is not a form of '${entity}'.`, "A list opens its rows in a form of the same entity.");
    value = JSON.stringify(operation.open);
  }

  const existing = findPath(root, ["views", operation.view, key]);
  if (value === undefined) return existing ? removeEntry(text, viewNode, key) : text;
  return existing ? setValue(text, existing, value) : insertEntry(text, viewNode, key, value);
}
