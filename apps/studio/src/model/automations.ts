import type { AutomationInfo, AutomationOperation } from "../../../../packages/studio-server/src/contracts.js";

/**
 * The Automations canvas as a graph (ADR-0053): what starts work without a person (a
 * schedule or a timed transition), the operation it runs, the events that operation emits,
 * the policies that react to them, and the connectors it calls. Read-only: the model source
 * owns every card, and Studio never runs one.
 */

export type AutomationKind = "schedule" | "timer" | "operation" | "event" | "policy" | "connector";
export type LinkKind = "runs" | "fires" | "emits" | "reacts" | "calls";

export interface AutomationNote {
  tone: "warn" | "info";
  text: string;
}

export interface AutomationNode {
  id: string;
  kind: AutomationKind;
  name: string;
  /** One line under the name on the card. */
  detail: string;
  /** The column the card is drawn in: a card sits to the right of everything that leads to it. */
  layer: number;
  row: number;
  pointer: string;
  notes: AutomationNote[];
}

export interface AutomationLink {
  id: string;
  from: string;
  to: string;
  kind: LinkKind;
  label: string;
}

export interface AutomationGraph {
  nodes: AutomationNode[];
  links: AutomationLink[];
  /** The number of cards that carry a warning. */
  warnings: number;
}

export const automationNode = (kind: AutomationKind, name: string): string => `${kind}:${name}`;

const KIND_ORDER: AutomationKind[] = ["schedule", "timer", "policy", "operation", "event", "connector"];

export const KIND_LABEL: Record<AutomationKind, string> = {
  schedule: "Schedule",
  timer: "Timer",
  operation: "Operation",
  event: "Event",
  policy: "Policy",
  connector: "Connector",
};

const OPERATION_DETAIL: Record<AutomationOperation["kind"], string> = {
  transition: "Workflow transition",
  action: "Action",
  crud: "Create, update, or delete",
  missing: "Not in this model",
};

/** Does a policy's `on` select an event? As the engine matches it: `*`, a prefix ending in `*`, the name, or a qualified name. */
export function listensTo(on: string, event: string): boolean {
  if (on === "*" || on === event) return true;
  if (on.endsWith("*")) return event.startsWith(on.slice(0, -1));
  const bare = (name: string) => name.slice(name.lastIndexOf(".") + 1);
  return bare(on) === bare(event);
}

/** A timer's trigger in words: "after P3D in submitted" or "at reminderAt". */
export function timerText(timer: NonNullable<AutomationOperation["timer"]>): string {
  const from = timer.from.length ? ` in ${timer.from.join(" or ")}` : "";
  return timer.at ? `at ${timer.at}${from}` : `after ${timer.after}${from}`;
}

export function buildAutomationGraph(info: AutomationInfo | undefined): AutomationGraph {
  const nodes = new Map<string, AutomationNode>();
  const links: AutomationLink[] = [];
  if (!info) return { nodes: [], links, warnings: 0 };
  const add = (node: Omit<AutomationNode, "layer" | "row" | "notes">) => {
    if (!nodes.has(node.id)) nodes.set(node.id, { ...node, layer: 0, row: 0, notes: [] });
    return nodes.get(node.id)!;
  };
  const link = (from: string, to: string, kind: LinkKind, label: string) => {
    const id = `${kind}:${from}->${to}`;
    if (!links.some((item) => item.id === id)) links.push({ id, from, to, kind, label });
  };

  for (const event of info.events)
    add({
      id: automationNode("event", event.name),
      kind: "event",
      name: event.name,
      detail: event.fields.length ? event.fields.join(", ") : "No payload fields",
      pointer: event.pointer,
    });
  for (const connector of info.connectors)
    add({
      id: automationNode("connector", connector.name),
      kind: "connector",
      name: connector.name,
      detail: connector.mode ? `Runs ${connector.mode}` : "Connector",
      pointer: connector.pointer,
    });

  for (const operation of info.operations) {
    const id = automationNode("operation", operation.id);
    const card = add({ id, kind: "operation", name: operation.id, detail: OPERATION_DETAIL[operation.kind], pointer: operation.pointer });
    if (operation.kind === "missing") card.notes.push({ tone: "warn", text: `${operation.id} is not an operation of this model, so nothing runs.` });
    for (const event of operation.emits) {
      const target = automationNode("event", event);
      if (!nodes.has(target)) {
        add({ id: target, kind: "event", name: event, detail: "Not declared under events", pointer: "" }).notes.push({
          tone: "info",
          text: "Emitted here but not declared under events, so its payload has no declared shape.",
        });
      }
      link(id, target, "emits", "emits");
    }
    for (const connector of operation.calls) {
      const target = automationNode("connector", connector);
      if (!nodes.has(target)) {
        add({ id: target, kind: "connector", name: connector, detail: "Not declared under extensions", pointer: "" }).notes.push({
          tone: "warn",
          text: "Called here but not declared under extensions.",
        });
      }
      link(id, target, "calls", "calls");
    }
    if (operation.timer) {
      const timer = add({
        id: automationNode("timer", operation.id),
        kind: "timer",
        name: operation.id,
        detail: timerText(operation.timer),
        pointer: operation.pointer,
      });
      link(timer.id, id, "fires", "fires");
    }
  }

  const events = [...nodes.values()].filter((node) => node.kind === "event");
  for (const policy of info.policies) {
    const id = automationNode("policy", policy.name);
    const card = add({ id, kind: "policy", name: policy.name, detail: `On ${policy.on}`, pointer: policy.pointer });
    const heard = events.filter((event) => listensTo(policy.on, event.name));
    for (const event of heard) link(event.id, id, "reacts", policy.when ? "when" : "on");
    if (!heard.length)
      card.notes.push({ tone: "warn", text: `Listens for ${policy.on}, which no event of this model declares or emits.` });
    link(id, automationNode("operation", policy.run), "runs", "runs");
  }
  for (const schedule of info.schedules) {
    const id = automationNode("schedule", schedule.entity ? `${schedule.entity}.${schedule.name}` : schedule.name);
    add({ id, kind: "schedule", name: schedule.name, detail: schedule.cron, pointer: schedule.pointer });
    link(id, automationNode("operation", schedule.run), "runs", "runs");
  }

  for (const node of nodes.values()) {
    const incoming = links.some((item) => item.to === node.id);
    const outgoing = links.some((item) => item.from === node.id);
    if (node.kind === "event" && !outgoing) node.notes.push({ tone: "info", text: "No policy in this model reacts to it." });
    if (node.kind === "event" && !incoming && node.pointer) node.notes.push({ tone: "info", text: "No operation of this model emits it." });
    if (node.kind === "connector" && !incoming) node.notes.push({ tone: "info", text: "No operation calls it." });
  }

  const list = [...nodes.values()];
  // A run target past the inspection's bound has no card, so its link is not drawn.
  const drawn = links.filter((item) => nodes.has(item.from) && nodes.has(item.to));
  place(list, drawn);
  return { nodes: list, links: drawn, warnings: list.filter((node) => node.notes.some((note) => note.tone === "warn")).length };
}

/**
 * Columns by the longest path from a starting card, with the edges that close a loop set
 * aside (a policy may run an operation that emits the event it reacts to). A starting card
 * then moves next to the first card it leads to, so a schedule sits beside the operation it
 * runs. Rows follow the cards each one connects to, to keep links from crossing.
 */
function place(nodes: AutomationNode[], links: AutomationLink[]): void {
  const rank = (node: AutomationNode) => KIND_ORDER.indexOf(node.kind);
  const byName = (a: AutomationNode, b: AutomationNode) => rank(a) - rank(b) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
  const out = new Map<string, string[]>(nodes.map((node) => [node.id, []]));
  const into = new Map<string, string[]>(nodes.map((node) => [node.id, []]));
  for (const item of links) {
    out.get(item.from)?.push(item.to);
    into.get(item.to)?.push(item.from);
  }

  const state = new Map<string, "open" | "done">();
  const loop = new Set<string>();
  const finished: string[] = [];
  const visit = (start: string) => {
    // Iterative depth-first walk, so a long chain cannot exhaust the stack.
    const stack: Array<{ id: string; next: number }> = [{ id: start, next: 0 }];
    state.set(start, "open");
    while (stack.length) {
      const top = stack[stack.length - 1]!;
      const targets = out.get(top.id) ?? [];
      if (top.next < targets.length) {
        const target = targets[top.next++]!;
        const seen = state.get(target);
        if (seen === "open") loop.add(`${top.id}->${target}`);
        else if (!seen) {
          state.set(target, "open");
          stack.push({ id: target, next: 0 });
        }
      } else {
        state.set(top.id, "done");
        finished.push(top.id);
        stack.pop();
      }
    }
  };
  const ordered = [...nodes].sort(byName);
  for (const node of ordered) if (!into.get(node.id)!.length && !state.has(node.id)) visit(node.id);
  for (const node of ordered) if (!state.has(node.id)) visit(node.id);

  const layer = new Map<string, number>(nodes.map((node) => [node.id, 0]));
  for (const id of finished.reverse())
    for (const target of out.get(id) ?? [])
      if (!loop.has(`${id}->${target}`)) layer.set(target, Math.max(layer.get(target)!, layer.get(id)! + 1));
  for (const node of nodes) {
    if (into.get(node.id)!.length) continue;
    const next = (out.get(node.id) ?? []).map((target) => layer.get(target)!);
    if (next.length) layer.set(node.id, Math.max(0, Math.min(...next) - 1));
  }

  // Order each column by the mean row of its neighbours: down the columns, back up, and down again.
  const columns = new Map<number, AutomationNode[]>();
  for (const node of ordered) {
    const at = layer.get(node.id)!;
    columns.set(at, [...(columns.get(at) ?? []), node]);
  }
  const row = new Map<string, number>();
  const number = (column: AutomationNode[]) => column.forEach((node, index) => row.set(node.id, index));
  for (const column of columns.values()) number(column);
  const keys = [...columns.keys()].sort((a, b) => a - b);
  const sweep = (order: number[], neighbours: Map<string, string[]>) => {
    for (const at of order) {
      const column = columns.get(at)!;
      const weight = new Map(
        column.map((node) => {
          const rows = neighbours
            .get(node.id)!
            .filter((other) => layer.get(other) !== at)
            .map((other) => row.get(other)!);
          return [node.id, rows.length ? rows.reduce((sum, value) => sum + value, 0) / rows.length : row.get(node.id)!];
        }),
      );
      column.sort((a, b) => weight.get(a.id)! - weight.get(b.id)! || byName(a, b));
      number(column);
    }
  };
  sweep(keys, into);
  sweep([...keys].reverse(), out);
  sweep(keys, into);

  for (const node of nodes) {
    node.layer = layer.get(node.id)!;
    node.row = row.get(node.id)!;
  }
}
