/**
 * Every place of a model document that takes an expression
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 *
 * `defs` are resolved on the document, before anything reads it (ADR-0067), so this is the one
 * list of those places. A new place that takes an expression is added here.
 */

import { pointer } from "./diagnostics.js";
import { normalizeField } from "./shorthand.js";
import { isTemplateInstance } from "./templates.js";
import type { FieldDefinition } from "./types.js";

/**
 * How a string is read where it stands:
 * - `expression`: always an expression;
 * - `cell`: an expression when it reads as one, else text (spec/semantics/cells.md);
 * - `value`: a field default or a policy value, where a bare word is that word.
 */
export type SiteKind = "expression" | "cell" | "value";

export type Fields = Record<string, FieldDefinition>;

export interface Site {
  path: string;
  kind: SiteKind;
  /** The record that bare names refer to; undefined where there is none to check against. */
  record?: { label: string; fields: Fields };
  /** Names that stand for themselves here, besides the fields and the built-in roots. */
  extra?: readonly string[];
  /** The model validator reports unknown names here; elsewhere only those a def brings are checked. */
  validated?: boolean;
  /** A bare word here can be the value itself, so it is never read as a def. */
  textual?: boolean;
  /** Words the target takes as values, such as the values of an enum. */
  words?: readonly string[];
}

/** Returns the text to put at the site, or undefined to leave what is written. */
export type Visit = (text: string, site: Site) => { value: unknown } | undefined;

type Obj = Record<string, unknown>;

const isObject = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const entries = (value: unknown): [string, unknown][] => (isObject(value) ? Object.entries(value) : []);
const items = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

const TEXT_TYPES = new Set(["string", "text", "email", "url", "uuid", "enum", "json", "time"]);

function canBeText(field: FieldDefinition | undefined): boolean {
  return field === undefined || TEXT_TYPES.has(field.type);
}

function fieldOf(value: unknown): FieldDefinition | undefined {
  if (typeof value !== "string" && !isObject(value)) return undefined;
  try {
    return normalizeField(value as FieldDefinition | string);
  } catch {
    // The compiler reports what cannot be read.
    return undefined;
  }
}

/** What a model may name besides its entities. */
export interface Shared {
  traits: Obj;
  /** The types of packages, by every name they have. Those of the model are in the document. */
  types: Obj;
}

/** The definition of a named type, unless an entity has the name. */
function typeNamed(name: string, doc: Obj, shared: Shared): unknown {
  if (isObject(doc.entities) && Object.hasOwn(doc.entities, name)) return undefined;
  return [doc.types, shared.types].find((types) => isObject(types) && Object.hasOwn(types, name))?.[name as never];
}

/** A field of a named scalar type as a field of the base type, which says what values it takes. */
function basedOn(field: FieldDefinition, doc: Obj, shared: Shared): FieldDefinition {
  let result = field;
  for (let depth = 0; depth < 16; depth++) {
    const type = typeNamed(result.type, doc, shared);
    if (type === undefined || (isObject(type) && "fields" in type)) return result;
    const base = fieldOf(type);
    if (!base) return result;
    result = { ...result, type: base.type, values: result.values ?? base.values };
  }
  return result;
}

/** The traits an entity names, by the names the compiler looks them up with. */
export function traitsOf(entity: Obj, traits: Obj): { name: string; excluded: Set<string> }[] {
  return [...items(entity.traits), ...items(entity.uses)].flatMap((use) => {
    const written = typeof use === "string" ? use : isObject(use) ? String(use.trait ?? use.name ?? "") : "";
    const bare = written.startsWith("std:") ? written.slice(4) : `std:${written}`;
    const name = traits[written] ? written : traits[bare] ? bare : undefined;
    if (name === undefined) return [];
    const excluded = [...items(entity.exclude), ...items(isObject(use) ? use.exclude : undefined)];
    return [{ name, excluded: new Set(excluded.map(String)) }];
  });
}

/** The fields that bare names refer to: those of an entity with its traits, or those of an object type. */
export function recordFields(entity: unknown, doc: Obj, shared: Shared): Fields {
  if (!isObject(entity)) return {};
  const fields: Fields = {};
  const add = (declared: unknown, excluded: ReadonlySet<string> = new Set()) => {
    for (const [name, value] of entries(declared)) {
      const field = fieldOf(value);
      if (field && !excluded.has(name)) fields[name] = basedOn(field, doc, shared);
    }
  };
  for (const use of traitsOf(entity, shared.traits)) {
    add((shared.traits[use.name] as Obj).fields, use.excluded);
  }
  add(entity.fields);
  return fields;
}

/** The object types that the model declares, and those of packages that something in it may name. */
export function objectTypes(doc: Obj, shared: Shared): [string, Obj][] {
  const found = new Map<string, Obj>();
  const read = (name: string, type: unknown): void => {
    if (isObject(type) && isObject(type.fields) && !found.has(name)) found.set(name, type);
  };
  for (const [name, type] of entries(doc.types)) read(name, type);
  // A type of a package may itself name another one.
  for (let size = -1; size !== found.size; ) {
    size = found.size;
    const model = JSON.stringify([doc, shared.traits, [...found.values()]]);
    for (const [name, type] of entries(shared.types)) {
      if (model.includes(name) && typeNamed(name, doc, shared) === type) read(name, type);
    }
  }
  return [...found];
}

/** Call `visit` for every expression, and put back what it answers. The arguments are changed in place. */
export function visitExpressions(doc: Obj, shared: Shared, visit: Visit): void {
  const { traits } = shared;
  const fieldsByEntity = new Map<string, Fields>(
    entries(doc.entities).map(([name, entity]) => [name, recordFields(entity, doc, shared)])
  );
  const recordOf = (name: string) => {
    const fields = fieldsByEntity.get(name);
    return fields ? { label: name, fields } : undefined;
  };

  const at = (holder: unknown, key: string | number, site: Site): void => {
    const target = holder as Record<string, unknown>;
    const text = target?.[key];
    if (typeof text !== "string") return;
    const answer = visit(text, site);
    if (answer) target[key] = answer.value;
  };

  /** A field written in full or in shorthand: what it computes and what it starts with. */
  const field = (holder: Obj, name: string, path: string, record: Site["record"]): void => {
    const declared = holder[name];
    const written = fieldOf(declared);
    const read = written && basedOn(written, doc, shared);
    if (typeof declared === "string") {
      const split = declared.indexOf(" = ");
      if (split < 0) return;
      const answer = visit(declared.slice(split + 3).trim(), { path, kind: "value", record, textual: canBeText(read) });
      if (answer) holder[name] = `${declared.slice(0, split)} = ${String(answer.value)}`;
      return;
    }
    if (!isObject(declared)) return;
    at(declared, "compute", { path: `${path}/compute`, kind: "expression", record, validated: true });
    at(declared, "default", { path: `${path}/default`, kind: "value", record, textual: canBeText(read) });
  };

  const rules = (holder: Obj, key: "rules" | "invariants", base: string, record: Site["record"]): void => {
    const property = key === "rules" ? "check" : "assert";
    items(holder[key]).forEach((rule, index) => {
      const path = `${base}/${key}/${index}`;
      const expression: Omit<Site, "path"> = { kind: "expression", record, validated: true };
      if (typeof rule === "string") return at(holder[key], index, { path: `${path}/${property}`, ...expression });
      at(rule, property, { path: `${path}/${property}`, ...expression });
      items(isObject(rule) ? rule.versions : undefined).forEach((version, v) => {
        at(version, "check", { path: `${path}/versions/${v}/check`, ...expression });
      });
    });
  };

  const permissions = (holder: Obj, base: string, record: Site["record"]): void => {
    for (const [operation, roles] of entries(holder.permissions)) {
      if (!isObject(roles)) continue;
      for (const role of Object.keys(roles)) {
        at(roles, role, { path: `${base}/permissions/${operation}/${role}`, kind: "expression", record, validated: true });
      }
    }
  };

  /** A field of an entity or a trait, which may also say who may read and set it. */
  const entityField = (holder: Obj, name: string, base: string, record: Site["record"]): void => {
    const path = `${base}${pointer("fields", name)}`;
    field(holder, name, path, record);
    if (isObject(holder[name])) permissions(holder[name], path, record);
  };

  /** One cell: a string, or an operation or a structure with strings in it (spec/semantics/cells.md). */
  const cell = (holder: unknown, key: string | number, site: Site): void => {
    const value = (holder as Record<string, unknown>)?.[key];
    if (typeof value === "string") return at(holder, key, site);
    if (isObject(value) && ("literal" in value || "$expr" in value || "$bind" in value)) return;
    const inner: Site = { ...site, textual: false, words: undefined };
    if (Array.isArray(value)) value.forEach((_, i) => cell(value, i, { ...inner, path: `${site.path}/${i}` }));
    else if (isObject(value)) {
      for (const name of Object.keys(value)) {
        if (name !== "operator") cell(value, name, { ...inner, path: `${site.path}${pointer(name)}` });
      }
    }
  };

  const assignments = (values: unknown, path: string, record: Site["record"], target: Fields, extra: readonly string[]) => {
    for (const name of Object.keys(isObject(values) ? values : {})) {
      const declared = target[name];
      cell(values, name, { path: `${path}${pointer(name)}`, kind: "cell", record, extra, words: declared?.values });
    }
  };

  const statements = (list: unknown, path: string, record: Site["record"], extra: readonly string[]): void => {
    items(list).forEach((statement, index) => {
      if (!isObject(statement)) return;
      const here = `${path}/${index}`;
      const site = (key: string): Site => ({ path: `${here}/${key}`, kind: "cell", record, extra });
      const own = record?.fields ?? {};
      cell(statement, "if", site("if"));
      assignments(statement.set, `${here}/set`, record, own, extra);
      for (const verb of ["append", "remove"] as const) {
        assignments(statement[verb], `${here}/${verb}`, record, {}, extra);
      }
      if (isObject(statement.create)) {
        const created = fieldsByEntity.get(String(statement.create.entity)) ?? {};
        assignments(statement.create.values, `${here}/create/values`, record, created, extra);
      }
      cell(statement, "data", site("data"));
      cell(statement, "with", site("with"));
      cell(statement, "input", site("input"));
      statements(statement.then, `${here}/then`, record, extra);
      statements(statement.else, `${here}/else`, record, extra);
    });
  };

  const emitted = (list: unknown, path: string, record: Site["record"]): void => {
    items(list).forEach((entry, index) => {
      if (isObject(entry)) cell(entry, "data", { path: `${path}/${index}/data`, kind: "cell", record });
    });
  };

  for (const [name, type] of entries(doc.types)) {
    if (!isObject(type) || !("fields" in type)) field(doc.types as Obj, name, pointer("types", name), undefined);
  }
  const seen = new Set<unknown>();
  for (const [name, type] of objectTypes(doc, shared)) {
    // A package gives one type under two names.
    if (seen.has(type)) continue;
    seen.add(type);
    const base = pointer("types", name);
    const record = { label: name, fields: recordFields(type, doc, shared) };
    for (const key of Object.keys(type.fields as Obj)) {
      field(type.fields as Obj, key, `${base}${pointer("fields", key)}`, record);
    }
    rules(type, "rules", base, record);
    rules(type, "invariants", base, record);
  }

  const usedBy = new Map<string, Fields>();
  for (const [entityName, entity] of entries(doc.entities)) {
    if (!isObject(entity) || isTemplateInstance(entity)) continue;
    const base = pointer("entities", entityName);
    const record = recordOf(entityName)!;
    for (const use of traitsOf(entity, traits)) {
      usedBy.set(use.name, { ...(usedBy.get(use.name) ?? {}), ...record.fields });
    }

    for (const name of Object.keys(isObject(entity.fields) ? entity.fields : {})) {
      entityField(entity.fields as Obj, name, base, record);
    }
    rules(entity, "rules", base, record);
    rules(entity, "invariants", base, record);
    at(entity, "readFilter", { path: `${base}/readFilter`, kind: "expression", record, validated: true });
    permissions(entity, base, record);

    for (const [actionName, action] of entries(entity.actions)) {
      if (!isObject(action)) continue;
      const path = `${base}${pointer("actions", actionName)}`;
      at(action, "when", { path: `${path}/when`, kind: "expression", record, validated: true });
      for (const name of Object.keys(isObject(action.input) ? action.input : {})) {
        field(action.input as Obj, name, `${path}${pointer("input", name)}`, record);
      }
      for (const name of Object.keys(isObject(action.run) ? action.run : {})) {
        const declared = record.fields[name];
        at(action.run, name, { path: `${path}${pointer("run", name)}`, kind: "cell", record, validated: true, words: declared?.values });
      }
      for (const key of ["do", "then"] as const) statements(action[key], `${path}/${key}`, record, []);
      emitted(action.emit, `${path}/emit`, record);
    }

    const transitions = isObject(entity.workflow) ? entity.workflow.transitions : undefined;
    for (const [transitionName, transition] of entries(transitions)) {
      if (!isObject(transition)) continue;
      const path = `${base}${pointer("workflow", "transitions", transitionName)}`;
      at(transition, "when", { path: `${path}/when`, kind: "expression", record, validated: true });
      statements(transition.then, `${path}/then`, record, []);
      emitted(transition.emit, `${path}/emit`, record);
    }
  }

  // A trait is written once and inlined into each entity that uses it.
  for (const [traitName, fields] of usedBy) {
    const trait = traits[traitName] as Obj;
    const base = pointer("traits", traitName);
    const record = { label: `the entities that use trait '${traitName}'`, fields };
    for (const name of Object.keys(isObject(trait.fields) ? trait.fields : {})) {
      entityField(trait.fields as Obj, name, base, record);
    }
    for (const name of Object.keys(isObject(trait.defaults) ? trait.defaults : {})) {
      at(trait.defaults, name, { path: `${base}${pointer("defaults", name)}`, kind: "value", record, textual: canBeText(fields[name]) });
    }
    rules(trait, "rules", base, record);
    rules(trait, "invariants", base, record);
    at(trait, "readFilter", { path: `${base}/readFilter`, kind: "expression", record, validated: true });
    permissions(trait, base, record);
  }

  for (const [name, query] of entries(doc.queries)) {
    if (!isObject(query)) continue;
    at(query, "where", { path: pointer("queries", name, "where"), kind: "expression", record: recordOf(String(query.from)), validated: true });
  }

  const event = { label: "a policy, which reads `event`", fields: {} };
  for (const [name, policy] of entries(doc.policies)) {
    if (!isObject(policy)) continue;
    const path = (key: string) => `${pointer("policies", name)}/${key}`;
    at(policy, "when", { path: path("when"), kind: "expression", record: event, validated: true });
    at(policy, "target", { path: path("target"), kind: "value", record: event, textual: true });
    for (const key of ["with", "input"] as const) {
      for (const input of Object.keys(isObject(policy[key]) ? policy[key] : {})) {
        at(policy[key], input, { path: `${path(key)}${pointer(input)}`, kind: "value", record: event, textual: true });
      }
    }
  }

  for (const [name, schedule] of entries(doc.schedules)) {
    if (!isObject(schedule)) continue;
    const target = String(schedule.run ?? schedule.action ?? "").split(".")[0]!;
    at(schedule, "for", { path: pointer("schedules", name, "for"), kind: "expression", record: recordOf(target), validated: true });
  }

  for (const [name, table] of entries(doc.decisions)) {
    if (!isObject(table)) continue;
    const columns = new Map<string, FieldDefinition | undefined>();
    for (const key of ["inputs", "outputs"] as const) {
      for (const column of items(table[key])) {
        if (isObject(column)) columns.set(String(column.name), fieldOf({ type: column.type ?? "string" }));
      }
    }
    const record = {
      label: `the columns of table '${name}'`,
      fields: Object.fromEntries([...columns].filter(([, type]) => type)) as Fields,
    };
    const outputs = items(table.outputs).map((column) => (isObject(column) ? String(column.name) : ""));
    const rows = (list: unknown, path: string) => {
      items(list).forEach((row, index) => {
        if (!isObject(row)) return;
        for (const output of outputs) {
          cell(row, output, {
            path: `${path}/${index}${pointer(output)}`,
            kind: "cell",
            record,
            extra: ["cell", "value"],
            textual: canBeText(columns.get(output)),
          });
        }
      });
    };
    rows(table.rows, pointer("decisions", name, "rows"));
    items(table.versions).forEach((version, v) => {
      if (isObject(version)) rows(version.rows, pointer("decisions", name, "versions", v, "rows"));
    });
  }

  for (const [name, view] of entries(doc.views)) {
    if (!isObject(view)) continue;
    items(view.dashboard).forEach((kpi, index) => {
      if (!isObject(kpi)) return;
      const counted = String(kpi.count ?? kpi.sum ?? kpi.avg ?? "").split(".")[0]!;
      at(kpi, "where", { path: pointer("views", name, "dashboard", index, "where"), kind: "expression", record: recordOf(counted) });
    });
  }
}
