/** Changes a compiled form makes that the form recipe has no option for. */

import type { RowEditor } from "./project.js";

type TitledNode = { id?: string; type?: string; props?: Record<string, unknown>; children?: TitledNode[] };

type Action = { mutate?: { operation?: string; payload?: Record<string, unknown> } } & Record<string, unknown>;
type ActionNode = TitledNode & { events?: Record<string, Action[]> };

/**
 * Adds an `EmbeddedRows` node for each list of embedded rows to a form, where the model's sections
 * put it (after the last field that comes before it, else at the top), seeds its rows into the
 * state, and makes a create or update send them. The recipe's own form edits fields only.
 *
 * The node is a `custom` one: the host supplies the component named `EmbeddedRows`. A host that
 * does not shows a labelled empty slot, and the form saves as it did without the rows.
 */
export function withEmbeddedRows<T extends { root: unknown; state?: unknown }>(
  document: T,
  editors: RowEditor[],
  order: string[] | undefined,
  data: Record<string, unknown> | undefined,
): T {
  const nodeFor = (editor: RowEditor): TitledNode => ({
    id: `rows-${editor.field}`,
    type: "custom",
    props: {
      component: "EmbeddedRows",
      field: editor.field,
      label: editor.label,
      addLabel: editor.addLabel,
      columns: editor.columns,
      value: { $bind: `state.${editor.field}` },
      errors: { $bind: "state.formErrors" },
    },
  });
  const sends = Object.fromEntries(editors.map((editor) => [editor.field, { $expr: { path: `state.${editor.field}` } }]));
  const send = (action: Action): Action => {
    const mutate = action.mutate;
    if (!mutate?.payload || (mutate.operation !== "create" && mutate.operation !== "update")) return action;
    return { ...action, mutate: { ...mutate, payload: { ...mutate.payload, ...sends } } };
  };
  const place = (children: TitledNode[]): TitledNode[] => {
    const out = [...children];
    for (const editor of editors) {
      const before = order ? order.slice(0, Math.max(order.indexOf(editor.field), 0)) : undefined;
      const anchor = before ? [...before].reverse().map((key) => out.findIndex((child) => child.id === `row-${key}`)).find((i) => i >= 0) : undefined;
      const header = out.findIndex((child) => child.id === "form-header");
      const actions = out.findIndex((child) => child.id === "form-actions");
      const at = anchor !== undefined ? anchor + 1 : order ? header + 1 : actions >= 0 ? actions : out.length;
      out.splice(at, 0, nodeFor(editor));
    }
    return out;
  };
  const visit = (node: ActionNode): ActionNode => {
    const children = node.children?.map(visit);
    const events = node.events
      ? Object.fromEntries(Object.entries(node.events).map(([name, actions]) => [name, actions.map(send)]))
      : undefined;
    const next: ActionNode = { ...node, ...(children ? { children } : {}), ...(events ? { events } : {}) };
    return node.id === "form-shell" && children ? { ...next, children: place(children) } : next;
  };
  const seeded = Object.fromEntries(
    editors.map((editor) => {
      const held = data?.[editor.field];
      return [editor.field, Array.isArray(held) ? structuredClone(held) : []];
    }),
  );
  return {
    ...document,
    state: { ...(document.state as Record<string, unknown> | undefined), ...seeded },
    root: visit(document.root as ActionNode),
  };
}

/**
 * The recipe draws a date as a text box. A `date` field takes the browser's own picker by saying
 * so (`type: "date"`; its value is already `YYYY-MM-DD`). A `datetime` field holds a UTC instant,
 * which no native input shows as it is stored, so the box is wrapped in a `custom` node the host
 * answers with `DateTimeInput` (local time in the picker, the UTC instant in the record). The text
 * box stays inside as the child: a host without that component shows it and types the instant.
 */
export function withDateInputs<T extends { root: unknown }>(document: T, kinds: Map<string, "date" | "datetime">): T {
  const boundKey = (node: TitledNode): string | undefined => {
    const path = (node.props?.value as { $bind?: unknown } | undefined)?.$bind;
    return typeof path === "string" && path.startsWith("state.") ? path.slice("state.".length) : undefined;
  };
  const visit = (node: TitledNode): TitledNode => {
    const key = node.type === "TextField" ? boundKey(node) : undefined;
    const kind = key === undefined ? undefined : kinds.get(key);
    if (key !== undefined && kind === "date") {
      const props: Record<string, unknown> = { ...node.props, type: "date" };
      delete props.placeholder;
      return { ...node, props };
    }
    if (key !== undefined && kind === "datetime") {
      const held = node.props ?? {};
      return {
        id: `${node.id ?? key}-picker`,
        type: "custom",
        props: {
          component: "DateTimeInput",
          field: key,
          label: held["aria-label"],
          value: held.value,
          error: held.error,
          ...(held.readOnly ? { readOnly: true } : {}),
          ...(held.disabled ? { disabled: true } : {}),
        },
        children: [node],
      };
    }
    return node.children ? { ...node, children: node.children.map(visit) } : node;
  };
  return { ...document, root: visit(document.root as TitledNode) };
}

/** The form recipe titles an edit form `Label (id)`, in the page and in its header; this gives both a title a person can read. */
export function withHeaderTitle<T extends { name?: unknown; root: unknown }>(document: T, title: string): T {
  const retitle = (node: TitledNode): TitledNode => {
    if (node.id === "form-header-title") return { ...node, props: { ...node.props, value: title } };
    return node.children ? { ...node, children: node.children.map(retitle) } : node;
  };
  return { ...document, name: title, root: retitle(document.root as TitledNode) };
}
