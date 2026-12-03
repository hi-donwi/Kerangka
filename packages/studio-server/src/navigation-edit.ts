import type { NavigationEntryInput, SourceText, StudioDiagnostic } from "./contracts.js";
import { insertEntry, parseJson, setValue, type JsonNode } from "./json-edit.js";

/**
 * Write the model's whole `navigation` list (ADR-0052).
 *
 * The Frontend canvas edits route by role as one list: order, membership, and each entry's
 * role filter. Whether every view and role exists is left to the compiler, which answers on
 * the draft. Only the `navigation` value changes; every other byte of the source is kept.
 */
export function applyNavigation(
  entry: string,
  source: SourceText,
  entries: readonly NavigationEntryInput[],
  diagnostics: StudioDiagnostic[],
): string | undefined {
  const refuse = (code: string, message: string, hint?: string): undefined => {
    diagnostics.push({ severity: "error", code, source: entry, path: "/navigation", message, ...(hint ? { hint } : {}) });
    return undefined;
  };
  if (source.format !== "json") {
    return refuse("STUDIO_WRITE_UNSUPPORTED", "Only JSON sources accept visual writes in this version.", "YAML stays source-only.");
  }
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
  if (root.kind !== "object") return refuse("STUDIO_OPERATION_TARGET", "The model is not a JSON object.");

  const text = source.text;
  const existing = root.entries.find((item) => item.key === "navigation");
  const keyIndent = existing ? lineIndent(text, existing.start) : root.entries[0] ? lineIndent(text, root.entries[0].start) : undefined;
  const value = navigationJson(entries, keyIndent);
  return existing ? setValue(text, existing.value, value) : insertEntry(text, root, "navigation", value);
}

/** The whitespace a line starts with, or undefined when the position is not at a line start. */
function lineIndent(text: string, position: number): string | undefined {
  const lineStart = text.lastIndexOf("\n", position - 1) + 1;
  const lead = text.slice(lineStart, position);
  return /^[ \t]*$/.test(lead) && lineStart > 0 ? lead : undefined;
}

/**
 * A list of view ids stays on one line, as the reference models write it. A list with a
 * filtered entry puts one entry on each line, so a change to one role filter is one line of
 * the diff. An inline model (no indentation to match) stays on one line either way.
 */
function navigationJson(entries: readonly NavigationEntryInput[], keyIndent: string | undefined): string {
  const items = entries.map((item) => {
    if (typeof item === "string") return JSON.stringify(item);
    const parts = [`"view": ${JSON.stringify(item.view)}`];
    if (item.roles) parts.push(`"roles": [${item.roles.map((role) => JSON.stringify(role)).join(", ")}]`);
    return `{ ${parts.join(", ")} }`;
  });
  if (keyIndent === undefined || entries.every((item) => typeof item === "string")) return `[${items.join(", ")}]`;
  const unit = keyIndent.includes("\t") ? "\t" : "  ";
  return `[\n${items.map((item) => `${keyIndent}${unit}${item}`).join(",\n")}\n${keyIndent}]`;
}
