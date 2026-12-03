import type { AutomationInfo, AutomationOperation } from "./contracts.js";

/**
 * Read what makes a model act on its own (ADR-0053) from the authored document: the same
 * keys the engine reads, never run. Expressions stay as their authored text.
 */

type Json = Record<string, unknown>;
const record = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const pointer = (...keys: string[]) => keys.map((key) => `/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`).join("");
const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : value === undefined || value === null ? undefined : JSON.stringify(value);
const entries = (value: unknown): Array<[string, unknown]> => (record(value) ? Object.entries(value) : []);
const keys = (value: unknown): string[] => (record(value) ? Object.keys(value) : []);
const list = (value: unknown): string[] =>
  typeof value === "string" ? [value] : Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

/** The bound on each list, so a large model keeps the inspection small. */
const LIMIT = 500;

/** The event name an `emit` entry or statement names. */
function emitted(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (record(value)) return text(value.event ?? value.name);
  return undefined;
}

/** Walk statements (`then`, `do`, and the branches of an `if`) for emits and connector calls. */
function statements(value: unknown, found: { emits: string[]; calls: string[] }, depth = 0): void {
  if (!Array.isArray(value) || depth > 8) return;
  for (const statement of value) {
    if (!record(statement)) continue;
    if (statement.emit !== undefined) {
      const name = emitted(statement.emit);
      if (name) found.emits.push(name);
    }
    if (typeof statement.call === "string") found.calls.push(statement.call);
    for (const nested of Object.values(statement)) if (Array.isArray(nested)) statements(nested, found, depth + 1);
  }
}

const unique = (items: string[]) => [...new Set(items)];
const CRUD = new Set(["create", "update", "delete"]);

export function readAutomations(document: Json): AutomationInfo {
  const operations = new Map<string, AutomationOperation>();
  const entities = record(document.entities) ? document.entities : {};

  for (const [entity, definition] of entries(entities)) {
    if (!record(definition)) continue;
    const workflow = record(definition.workflow) ? definition.workflow : {};
    for (const [name, transition] of entries(workflow.transitions)) {
      if (!record(transition)) continue;
      const found = { emits: Array.isArray(transition.emit) ? transition.emit.map(emitted).filter((item): item is string => !!item) : [], calls: [] as string[] };
      statements(transition.then, found);
      statements(transition.do, found);
      const timer = record(transition.timer) ? transition.timer : undefined;
      const after = text(transition.after) ?? (typeof transition.timer === "string" ? transition.timer : text(timer?.after));
      const at = text(timer?.at);
      if (!found.emits.length && !found.calls.length && !after && !at) continue;
      operations.set(`${entity}.${name}`, {
        id: `${entity}.${name}`,
        entity,
        operation: name,
        kind: "transition",
        pointer: pointer("entities", entity, "workflow", "transitions", name),
        emits: unique(found.emits),
        calls: unique(found.calls),
        ...(after || at ? { timer: { from: list(transition.from), ...(after ? { after } : {}), ...(at ? { at } : {}) } } : {}),
      });
    }
    for (const [name, action] of entries(definition.actions)) {
      if (!record(action)) continue;
      const found = { emits: Array.isArray(action.emit) ? action.emit.map(emitted).filter((item): item is string => !!item) : [], calls: [] as string[] };
      statements(action.then, found);
      statements(action.do, found);
      if (!found.emits.length && !found.calls.length) continue;
      operations.set(`${entity}.${name}`, {
        id: `${entity}.${name}`,
        entity,
        operation: name,
        kind: "action",
        pointer: pointer("entities", entity, "actions", name),
        emits: unique(found.emits),
        calls: unique(found.calls),
      });
    }
  }

  // An operation a policy or a schedule runs is drawn even when it emits nothing.
  const target = (run: string) => {
    if (operations.has(run)) return;
    const at = run.indexOf(".");
    const entity = at > 0 ? run.slice(0, at) : run;
    const operation = at > 0 ? run.slice(at + 1) : "";
    const definition = record(entities[entity]) ? (entities[entity] as Json) : undefined;
    const workflow = definition && record(definition.workflow) ? definition.workflow : undefined;
    const kind: AutomationOperation["kind"] =
      definition && record(workflow?.transitions) && operation in workflow.transitions
        ? "transition"
        : definition && record(definition.actions) && operation in definition.actions
          ? "action"
          : definition && CRUD.has(operation)
            ? "crud"
            : "missing";
    operations.set(run, {
      id: run,
      entity,
      operation,
      kind,
      pointer:
        kind === "transition"
          ? pointer("entities", entity, "workflow", "transitions", operation)
          : kind === "action"
            ? pointer("entities", entity, "actions", operation)
            : definition
              ? pointer("entities", entity)
              : "",
      emits: [],
      calls: [],
    });
  };

  const policies = entries(document.policies)
    .filter(([, policy]) => record(policy) && typeof policy.on === "string" && typeof policy.run === "string")
    .slice(0, LIMIT)
    .map(([name, value]) => {
      const policy = value as Json;
      const when = text(policy.when);
      const targetText = text(policy.target);
      target(policy.run as string);
      return {
        name,
        pointer: pointer("policies", name),
        on: policy.on as string,
        run: policy.run as string,
        ...(when ? { when } : {}),
        ...(targetText ? { target: targetText } : {}),
        with: keys(policy.with ?? policy.input),
      };
    });

  const schedules: AutomationInfo["schedules"] = [];
  const schedule = (name: string, value: unknown, base: string[], entity?: string) => {
    if (!record(value) || typeof value.cron !== "string") return;
    const run = text(value.run ?? value.action) ?? `${entity ?? ""}.${name}`;
    target(run);
    const forText = text(value.for);
    schedules.push({ name, pointer: pointer(...base, name), cron: value.cron, run, ...(entity ? { entity } : {}), ...(forText ? { for: forText } : {}) });
  };
  for (const [entity, definition] of entries(entities))
    if (record(definition)) for (const [name, value] of entries(definition.schedules)) schedule(name, value, ["entities", entity, "schedules"], entity);
  for (const [name, value] of entries(document.schedules)) schedule(name, value, ["schedules"]);

  return {
    events: entries(document.events)
      .slice(0, LIMIT)
      .map(([name, fields]) => ({ name, pointer: pointer("events", name), fields: keys(fields) })),
    operations: [...operations.values()].slice(0, LIMIT),
    policies,
    schedules: schedules.slice(0, LIMIT),
    connectors: entries(document.extensions)
      .slice(0, LIMIT)
      .map(([name, value]) => {
        const mode = record(value) ? text(value.mode) : undefined;
        return { name, pointer: pointer("extensions", name), ...(mode ? { mode } : {}), input: record(value) ? keys(value.input) : [] };
      }),
  };
}
