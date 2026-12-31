import {
  NODE_PROPERTY_DESCRIPTORS,
  NODE_PROPERTY_SCHEMAS,
  type ComponentPropDescriptor,
  type NodePropertyDescriptor,
  type UIDLNode,
} from "uidl-runtime";
import type { DraftOperation, UidlNodeGroup } from "../../../../packages/studio-server/src/contracts.js";

/**
 * What a page node carries, read and written through the contract `uidl-runtime` exports for
 * editors. The runtime decides which properties exist and which values it accepts; this file
 * only turns text into a value and a value into one draft operation.
 */

/** Text an author typed, as a value the runtime accepts or the reason it does not. */
export type Parsed = { value: unknown } | { problem: string };

export interface PageNode {
  node: UIDLNode;
  depth: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Every node of a page in reading order, children before slots. */
export function pageNodes(document: unknown): PageNode[] {
  const nodes: PageNode[] = [];
  const visit = (node: unknown, depth: number) => {
    if (!isRecord(node) || typeof node.id !== "string" || typeof node.type !== "string") return;
    nodes.push({ node: node as unknown as UIDLNode, depth });
    const slots = isRecord(node.slots) ? Object.values(node.slots) : [];
    for (const child of [node.children, ...slots].flat()) visit(child, depth + 1);
  };
  if (isRecord(document)) visit(document.root, 0);
  return nodes;
}

const descriptor = (key: string): NodePropertyDescriptor => NODE_PROPERTY_DESCRIPTORS.find((item) => item.key === key)!;

export const STYLE = descriptor("style");
export const GROUPS = (["visibility", "bindings", "events", "repeat"] as const).map((key) => ({ key, ...pick(descriptor(key)) }));

function pick({ label, description, securityNote }: NodePropertyDescriptor) {
  return { label, description, securityNote };
}

/** The first thing the runtime's schema says against a value. */
function issue(error: { issues: ReadonlyArray<{ path: PropertyKey[]; message: string }> }): string {
  const first = error.issues[0]!;
  return first.path.length ? `${first.path.join(".")}: ${first.message}` : first.message;
}

/** The style a node has at one breakpoint. `responsive` wins over `style`, as it does when the page is drawn. */
export function styleAt(node: UIDLNode, field: string, breakpoint: string): unknown {
  const varied = node.responsive?.[field];
  if (isRecord(varied) && varied[breakpoint] !== undefined) return varied[breakpoint];
  const style = (node.style as Record<string, unknown> | undefined)?.[field];
  if (isRecord(style)) return style[breakpoint];
  return breakpoint === "base" ? style : undefined;
}

export function stylesAt(node: UIDLNode, breakpoint: string): Array<{ field: string; value: string }> {
  return (STYLE.allowedKeys ?? []).flatMap((field) => {
    const value = styleAt(node, field, breakpoint);
    return value === undefined ? [] : [{ field, value: String(value) }];
  });
}

/** A style value from text. A field such as `opacity` takes a number, which the runtime's schema decides. */
export function parseStyle(field: string, text: string): Parsed {
  const typed = text.trim();
  if (!typed) return { problem: "Enter a value, or remove the style." };
  const asText = NODE_PROPERTY_SCHEMAS.style.safeParse({ [field]: typed });
  if (asText.success) return { value: typed };
  const number = Number(typed);
  if (Number.isFinite(number) && NODE_PROPERTY_SCHEMAS.style.safeParse({ [field]: number }).success) return { value: number };
  return { problem: issue(asText.error) };
}

/** Set a style at a breakpoint, or take it away with `null`, in the place the node already keeps it. */
export function styleOperation(
  source: string,
  node: UIDLNode,
  { field, breakpoint, value }: { field: string; breakpoint: string; value: unknown },
): DraftOperation {
  const at = { source, node: node.id, field };
  const varied = node.responsive?.[field];
  if (isRecord(varied) && varied[breakpoint] !== undefined) return { op: "uidlSetNodeResponsive", ...at, breakpoint, value };
  const style = (node.style as Record<string, unknown> | undefined)?.[field];
  if (isRecord(style)) {
    const { [breakpoint]: _before, ...rest } = style;
    const next = value === null ? rest : { ...rest, [breakpoint]: value };
    return { op: "uidlSetNodeStyle", ...at, value: Object.keys(next).length ? next : null };
  }
  return breakpoint === "base" ? { op: "uidlSetNodeStyle", ...at, value } : { op: "uidlSetNodeResponsive", ...at, breakpoint, value };
}

function parseJson(text: string): Parsed {
  try {
    return { value: JSON.parse(text) };
  } catch {
    return { problem: "Enter valid JSON for this value." };
  }
}

/** A whole property group from JSON text, checked by the runtime's schema for that group. */
export function parseGroup(group: UidlNodeGroup, text: string): { value: Record<string, unknown> } | { problem: string } {
  const parsed = parseJson(text);
  if ("problem" in parsed) return parsed;
  if (!isRecord(parsed.value)) return { problem: "Enter a JSON object." };
  const checked = NODE_PROPERTY_SCHEMAS[group].safeParse(parsed.value);
  return checked.success ? { value: parsed.value } : { problem: issue(checked.error) };
}

const isBinding = (value: unknown) => isRecord(value) && (typeof value.$bind === "string" || value.$expr !== undefined);

const PROP_TYPES: Record<string, (value: unknown) => boolean> = {
  number: (value) => typeof value === "number" && Number.isFinite(value),
  boolean: (value) => typeof value === "boolean",
  array: Array.isArray,
  object: isRecord,
  node: isRecord,
};

/** True when a prop is edited as JSON: it holds a structure, or a binding in place of a plain value. */
export const editedAsJson = (prop: ComponentPropDescriptor, value: unknown): boolean =>
  prop.type === "array" || prop.type === "object" || prop.type === "node" || isBinding(value);

/** A component prop from text, against the descriptor its component declares. */
export function parseProp(prop: ComponentPropDescriptor, text: string, json = false): Parsed {
  if (!json && prop.type === "string") return { value: text };
  if (!json && prop.type === "enum")
    return prop.values?.includes(text) ? { value: text } : { problem: "Choose one of the declared values." };
  const parsed = parseJson(text);
  if ("problem" in parsed || (json && prop.bindable && isBinding(parsed.value))) return parsed;
  return PROP_TYPES[prop.type]?.(parsed.value) ? parsed : { problem: `Expected a ${prop.type} value.` };
}
