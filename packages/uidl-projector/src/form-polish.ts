/** What a generated form asks of the form recipe beyond its fields' names. */

import type { KIRDocument } from "@kerangka/compiler";
import type { FieldMeta } from "uidl-runtime/recipes";
import { mapNodes, type UiNode } from "./nodes.js";

type Entity = KIRDocument["entities"][string];

/** The server moves the workflow's state by a transition only, so a form shows it and no more. */
export function withFixedState(field: FieldMeta, entity: Entity): FieldMeta {
  const state = entity.workflow ? (entity.workflow.field ?? "status") : undefined;
  return field.key === state ? { ...field, readOnly: true } : field;
}

/** The order the view lists its actions in; an action it does not list follows, in model order. */
export function inViewOrder<T extends { name: string }>(items: T[], declared: unknown): T[] {
  if (!Array.isArray(declared)) return items;
  const at = (item: T) => {
    const index = declared.indexOf(item.name);
    return index < 0 ? declared.length : index;
  };
  return [...items].sort((a, b) => at(a) - at(b));
}

/** An email field asks the browser for the email keyboard and its own check. */
export function withInputTypes<T extends { root: unknown }>(document: T, entity: Entity): T {
  const emails = new Set(
    Object.entries(entity.fields)
      .filter(([, field]) => field.type === "email")
      .map(([name]) => `state.${name}`),
  );
  if (emails.size === 0) return document;
  const typed = (node: UiNode): UiNode => {
    const bound = (node.props?.value as { $bind?: unknown } | undefined)?.$bind;
    if (node.type !== "TextField" || typeof bound !== "string" || !emails.has(bound)) return node;
    return { ...node, props: { ...node.props, type: "email" } };
  };
  return { ...document, root: mapNodes(document.root as UiNode, typed) };
}
