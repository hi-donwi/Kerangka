/**
 * The columns the generated list really draws, read from its document. Which columns those are
 * is the projector's decision, so Studio asks the document and keeps no rule of its own.
 */

import type { ScreenInfo } from "../../../../packages/studio-server/src/contracts.js";
import { flowScreenId } from "./frontend.js";

/** What the generated list of one screen draws. */
export function screenColumns(screens: readonly ScreenInfo[] | undefined, screenId: string): string[] | undefined {
  return drawnColumns(screens?.find((screen) => flowScreenId(screen) === screenId)?.document);
}

/** The row keys of the list's table, or `undefined` when the document holds none. */
export function drawnColumns(document: unknown): string[] | undefined {
  if (Array.isArray(document)) return firstOf(document);
  if (typeof document !== "object" || document === null) return undefined;
  const node = document as { type?: unknown; props?: { columns?: unknown } };
  if (node.type === "DataTable" && Array.isArray(node.props?.columns)) {
    return node.props.columns.map((column) => String((column as { key?: unknown }).key));
  }
  return firstOf(Object.values(document));
}

function firstOf(values: unknown[]): string[] | undefined {
  for (const value of values) {
    const found = drawnColumns(value);
    if (found) return found;
  }
  return undefined;
}

/** A reference is drawn under its target's naming field: `customer` as `customer.name`. */
export function isDrawn(column: string, drawn: readonly string[]): boolean {
  return drawn.includes(column) || (!column.includes(".") && drawn.some((key) => key.startsWith(`${column}.`)));
}
