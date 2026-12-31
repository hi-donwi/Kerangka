import { readFileSync } from "node:fs";

export interface EditorCatalog {
  components: Record<string, {
    category?: string;
    acceptsChildren: boolean;
    slots: string[];
    props: Array<{
      name: string;
      type: string;
      description?: string;
      values?: readonly string[];
      required?: boolean;
      bindable?: boolean;
    }>;
    defaultProps?: Record<string, unknown>;
    propSchema?: Record<string, unknown>;
    events?: string[];
    eventDescriptors?: Array<{ name: string; description?: string; payload?: string }>;
    hideFromPalette?: boolean;
  }>;
  themes: Array<{ id: string; variants: Record<string, string[]> }>;
  /** The runtime's own descriptors of what a node can carry besides its component's props. */
  nodeProperties?: Array<{
    key: string;
    allowedKeys?: readonly string[];
    breakpoints?: readonly string[];
    bounds?: { maxEntries?: number };
  }>;
}

export function loadEditorCatalog(): EditorCatalog | undefined {
  try {
    return JSON.parse(readFileSync(new URL("../dist/public/editor-metadata.json", import.meta.url), "utf8")) as EditorCatalog;
  } catch {
    // Hosts without built editor assets cannot accept theme edits.
    return undefined;
  }
}

export function propertyProblem(catalog: EditorCatalog | undefined, type: string, key: string, value: unknown): string | undefined {
  const descriptor = catalog?.components[type]?.props.find((prop) => prop.name === key);
  if (!descriptor) return undefined; // Advanced source properties remain losslessly editable.
  if (descriptor.bindable && typeof value === "object" && value !== null && !Array.isArray(value)) {
    const binding = value as Record<string, unknown>;
    if (typeof binding.$bind === "string" || binding.$expr !== undefined) return undefined;
  }
  const valid = descriptor.type === "enum" ? typeof value === "string" && descriptor.values?.includes(value)
    : descriptor.type === "string" ? typeof value === "string"
      : descriptor.type === "number" ? typeof value === "number" && Number.isFinite(value)
        : descriptor.type === "boolean" ? typeof value === "boolean"
          : descriptor.type === "array" ? Array.isArray(value)
            : descriptor.type === "object" || descriptor.type === "node" ? typeof value === "object" && value !== null && !Array.isArray(value)
              : true;
  return valid ? undefined : `Property '${key}' expects a declared ${descriptor.type} value.`;
}

/** Why a style field or a breakpoint is not one the runtime draws, or nothing when it is. */
export function styleProblem(catalog: EditorCatalog | undefined, field: string, breakpoint?: string): string | undefined {
  const descriptor = catalog?.nodeProperties?.find((item) => item.key === (breakpoint === undefined ? "style" : "responsive"));
  if (descriptor?.allowedKeys && !descriptor.allowedKeys.includes(field)) return `'${field}' is not a style the runtime draws.`;
  if (breakpoint !== undefined && descriptor?.breakpoints && !descriptor.breakpoints.includes(breakpoint))
    return `'${breakpoint}' is not a breakpoint the runtime has.`;
  return undefined;
}

const RESERVED = new Set(["__proto__", "constructor", "prototype"]);
const MAX_GROUP_CHARACTERS = 16 * 1024;

function reservedKey(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  for (const [key, item] of Object.entries(value)) {
    const found = RESERVED.has(key) ? key : reservedKey(item);
    if (found) return found;
  }
  return undefined;
}

/**
 * Why a whole property group cannot be written, or nothing when it can. This is the host's
 * gate on size and keys; the console checks the value with the runtime's own schema, and the
 * preview checks the document again before it draws it.
 */
export function nodeGroupProblem(
  catalog: EditorCatalog | undefined,
  group: string,
  value: Record<string, unknown> | null,
): string | undefined {
  if (value === null) return undefined;
  if (JSON.stringify(value).length > MAX_GROUP_CHARACTERS) return `The value of '${group}' is larger than Studio writes.`;
  const reserved = reservedKey(value);
  if (reserved) return `'${reserved}' is not a key a node can carry.`;
  const descriptor = catalog?.nodeProperties?.find((item) => item.key === group);
  const unknown = descriptor?.allowedKeys && Object.keys(value).find((key) => !descriptor.allowedKeys!.includes(key));
  if (unknown) return `'${unknown}' is not part of '${group}'.`;
  const most = descriptor?.bounds?.maxEntries;
  if (most !== undefined && Object.keys(value).length > most) return `'${group}' holds at most ${most} entries.`;
  return undefined;
}
