import type { DraftOperation, UidlNodeGroup } from "./contracts.js";
import { nodeGroupProblem, styleProblem, type EditorCatalog } from "./editor-catalog.js";
import { insertEntry, parseJson, removeEntry, setValue, type JsonEntry, type JsonNode, type JsonObject } from "./json-edit.js";

/**
 * Edits to the property groups the UIDL editor contract names: style, responsive, visibility,
 * bindings, events, and repeat. Each edit rewrites one value and leaves the rest of the source
 * as the author wrote it. A `null` value takes the property away.
 */
export type UidlPropertyOperation = Extract<
  DraftOperation,
  { op: "uidlSetNodeStyle" | "uidlSetNodeResponsive" | "uidlSetNodeGroup" }
>;

export type PropertyEdit = { text: string } | { problem: string };

const UIDL_NODE_GROUPS: readonly UidlNodeGroup[] = ["visibility", "bindings", "events", "repeat"];

export const isUidlNodeGroup = (value: unknown): value is UidlNodeGroup =>
  (UIDL_NODE_GROUPS as readonly unknown[]).includes(value);

export const isUidlPropertyOperation = (operation: DraftOperation): operation is UidlPropertyOperation =>
  operation.op === "uidlSetNodeStyle" || operation.op === "uidlSetNodeResponsive" || operation.op === "uidlSetNodeGroup";

/** Where the value goes, from the node down, and what the catalog says against it. */
function destination(operation: UidlPropertyOperation, catalog?: EditorCatalog): { path: string[]; problem?: string } {
  if (operation.op === "uidlSetNodeGroup")
    return { path: [operation.group], problem: nodeGroupProblem(catalog, operation.group, operation.value) };
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(operation.field))
    return { path: [], problem: `'${operation.field}' is not a field a node can carry.` };
  if (operation.op === "uidlSetNodeStyle")
    return { path: ["style", operation.field], problem: styleProblem(catalog, operation.field) };
  return {
    path: ["responsive", operation.field, operation.breakpoint],
    problem: styleProblem(catalog, operation.field, operation.breakpoint),
  };
}

/** Write the value, creating the objects on the way that the node does not have yet. */
function write(text: string, node: JsonObject, path: string[], value: unknown): string {
  const [key, ...rest] = path as [string, ...string[]];
  const existing = node.entries.find((entry) => entry.key === key)?.value;
  if (rest.length && existing?.kind === "object") return write(text, existing, rest, value);
  if (rest.length && existing) throw new Error(`The value of '${key}' is not an object, so nothing can be set inside it.`);
  if (existing) return setValue(text, existing, JSON.stringify(value, null, 2));
  const nested = rest.reduceRight<unknown>((inner, name) => ({ [name]: inner }), value);
  return insertEntry(text, node, key, JSON.stringify(nested, null, 2));
}

/** Take the value away, with any object that leaves empty. A value that is not there is left alone. */
function remove(text: string, node: JsonObject, path: string[]): string {
  const chain: Array<{ parent: JsonObject; key: string }> = [];
  let current: JsonNode = node;
  for (const key of path) {
    if (current.kind !== "object") throw new Error(`Nothing can be removed from '${path[0]}': it is not an object.`);
    const entry: JsonEntry | undefined = current.entries.find((item) => item.key === key);
    if (!entry) return text;
    chain.push({ parent: current, key });
    current = entry.value;
  }
  while (chain.length > 1 && chain.at(-1)!.parent.entries.length === 1) chain.pop();
  const { parent, key } = chain.at(-1)!;
  return removeEntry(text, parent, key);
}

export function applyUidlProperty(
  text: string,
  node: JsonNode,
  operation: UidlPropertyOperation,
  catalog?: EditorCatalog,
): PropertyEdit {
  if (node.kind !== "object") return { problem: `The node '${operation.node}' cannot be changed.` };
  const { path, problem } = destination(operation, catalog);
  if (problem) return { problem };
  try {
    const edited = operation.value === null ? remove(text, node, path) : write(text, node, path, operation.value);
    parseJson(edited);
    return { text: edited };
  } catch (error) {
    return { problem: error instanceof Error ? error.message : "The document cannot be edited." };
  }
}
