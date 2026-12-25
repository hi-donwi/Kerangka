/**
 * Template Instances in a Model Document
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 *
 * A template from a package (PLAN.md §7.5) stands in a document as an instance:
 *
 *     "workflow": { "use": "std:approval", "with": { "submitter": "employee", "approver": "manager" } }
 *
 * at an entity's `workflow`, at one entry of an entity's `actions`, at one entry of `views` or
 * `policies`, or as a whole entry of `entities`.
 * The compiler replaces each instance with its expansion before anything reads the document,
 * so the IR never holds a template (ADR-0011) and every later stage sees an ordinary model.
 *
 * Keys written beside `use` are merged into the expansion one level deep: a transition the
 * template does not define can be added, but a key or entry defined by both is an error. A
 * template is never overridden silently, for the same reason a trait is not.
 */

import { expandTemplate, TEMPLATE_KINDS, type StdTemplate, type TemplateKind } from "@kerangka/std";
import { pointer, suggestion } from "./diagnostics.js";
import { TEMPLATE_INSTANCE_KEYS } from "./meta-schema.js";
import type { RawKerangkaDocument } from "./types.js";

export interface TemplateDiagnostic {
  code: string;
  message: string;
  path: string;
  hint?: string;
}

/** Where an instance stood, and which template replaced it. */
export interface ExpandedInstance {
  path: string;
  template: string;
}

export interface DocumentExpansion {
  /** A copy of the document with every instance replaced; the input is never mutated. */
  document: RawKerangkaDocument;
  instances: ExpandedInstance[];
  diagnostics: TemplateDiagnostic[];
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** An object standing where a declaration goes, naming a template with `use`. */
export function isTemplateInstance(value: unknown): value is Record<string, unknown> & { use: unknown } {
  return isPlainObject(value) && Object.prototype.hasOwnProperty.call(value, "use");
}

const KIND_POSITIONS: Record<TemplateKind, string> = {
  workflow: "an entity's 'workflow'",
  action: "an entry of an entity's 'actions'",
  view: "an entry of 'views'",
  entity: "an entry of 'entities'",
  policy: "an entry of 'policies'",
};

/** The bare names that more than one package offers. */
type Ambiguous = Readonly<Record<string, string[]>>;

/** Replace every template instance in the document with its expansion. */
export function expandDocumentTemplates(
  doc: RawKerangkaDocument,
  templates: Record<string, StdTemplate>,
  ambiguous: Ambiguous = {}
): DocumentExpansion {
  const diagnostics: TemplateDiagnostic[] = [];
  const instances: ExpandedInstance[] = [];

  const expand = (instance: Record<string, unknown>, kind: TemplateKind, at: string) => {
    const result = expandInstance(instance, kind, at, templates, ambiguous, diagnostics);
    if (result) instances.push({ path: at, template: String(instance.use) });
    return result;
  };

  let entities = doc.entities;
  if (isPlainObject(doc.entities)) {
    const copy: Record<string, unknown> = {};
    for (const [entityName, entity] of Object.entries(doc.entities)) {
      if (!isPlainObject(entity)) {
        copy[entityName] = entity;
        continue;
      }
      // An entity template first; its result, with the keys written beside `use` merged in,
      // may then carry workflow or action instances of its own, which expand next. That is how
      // `{ "use": "identity:member", "workflow": { "use": "std:approval" } }` composes without
      // a template ever containing another.
      let declaration: Record<string, unknown> | undefined = entity;
      if (isTemplateInstance(entity)) {
        declaration = expand(entity, "entity", pointer("entities", entityName));
        if (!declaration) continue;
      }
      copy[entityName] = expandEntity(entityName, declaration, expand);
    }
    entities = copy as RawKerangkaDocument["entities"];
  }

  let views = doc.views;
  if (isPlainObject(doc.views)) {
    const copy: Record<string, unknown> = {};
    for (const [viewName, view] of Object.entries(doc.views)) {
      if (!isTemplateInstance(view)) {
        copy[viewName] = view;
        continue;
      }
      const expanded = expand(view, "view", pointer("views", viewName));
      if (expanded) copy[viewName] = expanded;
    }
    views = copy as RawKerangkaDocument["views"];
  }

  let policies = doc.policies;
  if (isPlainObject(doc.policies)) {
    const taken = expandPolicies(doc.policies, pointer("policies"), templates, ambiguous);
    policies = taken.policies;
    instances.push(...taken.instances);
    diagnostics.push(...taken.diagnostics);
  }

  return {
    document: {
      ...doc,
      ...(policies !== undefined ? { policies } : {}),
      ...(entities !== undefined ? { entities } : {}),
      ...(views !== undefined ? { views } : {}),
    },
    instances,
    diagnostics,
  };
}

/** Replace the policy instances of one `policies` map, of the document or of a context. */
export function expandPolicies(
  policies: Record<string, unknown>,
  at: string,
  templates: Record<string, StdTemplate>,
  ambiguous: Ambiguous = {}
): { policies: Record<string, unknown>; instances: ExpandedInstance[]; diagnostics: TemplateDiagnostic[] } {
  const out: Record<string, unknown> = {};
  const instances: ExpandedInstance[] = [];
  const diagnostics: TemplateDiagnostic[] = [];
  for (const [name, policy] of Object.entries(policies)) {
    if (!isTemplateInstance(policy)) {
      out[name] = policy;
      continue;
    }
    const path = `${at}${pointer(name)}`;
    const expanded = expandInstance(policy, "policy", path, templates, ambiguous, diagnostics);
    if (!expanded) continue;
    out[name] = expanded;
    instances.push({ path, template: String(policy.use) });
  }
  return { policies: out, instances, diagnostics };
}

function expandEntity(
  entityName: string,
  entity: Record<string, unknown>,
  expand: (instance: Record<string, unknown>, kind: TemplateKind, at: string) => Record<string, unknown> | undefined
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...entity };

  if (isTemplateInstance(entity.workflow)) {
    const expanded = expand(entity.workflow, "workflow", pointer("entities", entityName, "workflow"));
    if (expanded) out.workflow = expanded;
    else delete out.workflow;
  }

  if (isPlainObject(entity.actions)) {
    const actions: Record<string, unknown> = {};
    for (const [actionName, action] of Object.entries(entity.actions)) {
      if (!isTemplateInstance(action)) {
        actions[actionName] = action;
        continue;
      }
      const expanded = expand(action, "action", pointer("entities", entityName, "actions", actionName));
      if (expanded) actions[actionName] = expanded;
    }
    out.actions = actions;
  }

  return out;
}

/**
 * Expand one instance, or report why it cannot be expanded and return nothing.
 * A failed instance is dropped rather than left in place, so nothing downstream reads it.
 */
function expandInstance(
  instance: Record<string, unknown>,
  kind: TemplateKind,
  at: string,
  templates: Record<string, StdTemplate>,
  ambiguous: Ambiguous,
  diagnostics: TemplateDiagnostic[]
): Record<string, unknown> | undefined {
  const name = instance.use;
  if (typeof name !== "string" || name.length === 0) {
    diagnostics.push({
      code: "TEMPLATE_INVALID",
      message: `'use' must name a template, not ${JSON.stringify(name)}.`,
      path: `${at}/use`,
      hint: 'Write "use": "std:approval".',
    });
    return undefined;
  }

  const args = instance.with ?? {};
  if (!isPlainObject(args)) {
    diagnostics.push({
      code: "SCHEMA_INVALID",
      message: `'with' must be an object of template arguments, not ${JSON.stringify(args)?.slice(0, 40)}.`,
      path: `${at}/with`,
      hint: 'Write "with": { "parameter": "value" }.',
    });
    return undefined;
  }

  // A policy acts on its own, so which one is meant is never left to the order of `packages`.
  if (kind === "policy" && Object.hasOwn(ambiguous, name)) {
    const owners = ambiguous[name]!;
    diagnostics.push({
      code: "TEMPLATE_AMBIGUOUS",
      message: `Template '${name}' is offered by more than one package: ${owners.join(", ")}.`,
      path: `${at}/use`,
      hint: `Name its package, such as "${owners[0]}:${name}".`,
    });
    return undefined;
  }

  const template = templates[name] as Record<string, unknown> | undefined;
  if (!template) {
    diagnostics.push({
      code: "TEMPLATE_UNKNOWN",
      message: `Template '${name}' is not defined by any package this document uses.`,
      path: `${at}/use`,
      hint: suggestion(name, Object.keys(templates).filter((key) => key.includes(":")), "templates"),
    });
    return undefined;
  }

  const templateKind = template.type;
  if (!(TEMPLATE_KINDS as readonly unknown[]).includes(templateKind)) {
    diagnostics.push({
      code: "TEMPLATE_INVALID",
      message: `Template '${name}' declares type ${JSON.stringify(templateKind)}; a template is a ${TEMPLATE_KINDS.join(", a ")}.`,
      path: `${at}/use`,
      hint: "Fix the template's 'type' in its package.",
    });
    return undefined;
  }
  if (templateKind !== kind) {
    diagnostics.push({
      code: "TEMPLATE_KIND_MISMATCH",
      message: `Template '${name}' is a ${String(templateKind)} template and cannot stand at ${KIND_POSITIONS[kind]}.`,
      path: `${at}/use`,
      hint: `Use it at ${KIND_POSITIONS[templateKind as TemplateKind]}.`,
    });
    return undefined;
  }

  if (kind === "entity") {
    const nested = nestedInstance(template);
    if (nested) {
      diagnostics.push({
        code: "TEMPLATE_INVALID",
        message: `Template '${name}' contains a template instance at '${nested}'; templates do not nest.`,
        path: `${at}/use`,
        hint: "Write the declaration out in the template, or put the instance beside 'use' in the document.",
      });
      return undefined;
    }
  }

  const expansion = expandTemplate(template, args, name);
  for (const problem of expansion.problems) {
    diagnostics.push({
      code: problem.code,
      message: problem.message,
      path: `${at}${problem.path}`,
      ...(problem.hint ? { hint: problem.hint } : {}),
    });
  }
  if (!expansion.value) return undefined;

  return mergeLocalKeys(expansion.value, instance, name, at, diagnostics);
}

/** Where an entity template's body holds an instance, if anywhere: its workflow or an action. */
function nestedInstance(template: Record<string, unknown>): string | undefined {
  if (isTemplateInstance(template.workflow)) return "/workflow";
  if (isPlainObject(template.actions)) {
    for (const [name, action] of Object.entries(template.actions)) {
      if (isTemplateInstance(action)) return pointer("actions", name);
    }
  }
  return undefined;
}

/** Merge the keys written beside `use` into the expansion; a collision is an error. */
function mergeLocalKeys(
  expanded: Record<string, unknown>,
  instance: Record<string, unknown>,
  name: string,
  at: string,
  diagnostics: TemplateDiagnostic[]
): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = { ...expanded };
  let conflicted = false;
  const conflict = (path: string, label: string) => {
    conflicted = true;
    diagnostics.push({
      code: "TEMPLATE_KEY_CONFLICT",
      message: `'${label}' is defined by template '${name}' and again beside 'use'; a template is never overridden silently.`,
      path,
      hint: "Remove or rename the local definition, or write the declaration out in full ('kerangka expand' prints the expansion).",
    });
  };

  for (const [key, value] of Object.entries(instance)) {
    if ((TEMPLATE_INSTANCE_KEYS as readonly string[]).includes(key)) continue;
    if (!Object.prototype.hasOwnProperty.call(out, key)) {
      out[key] = value;
      continue;
    }
    const base = out[key];
    if (!isPlainObject(base) || !isPlainObject(value)) {
      conflict(`${at}${pointer(key)}`, key);
      continue;
    }
    const merged: Record<string, unknown> = { ...base };
    for (const [entry, entryValue] of Object.entries(value)) {
      if (Object.prototype.hasOwnProperty.call(merged, entry)) {
        conflict(`${at}${pointer(key, entry)}`, `${key}.${entry}`);
        continue;
      }
      merged[entry] = entryValue;
    }
    out[key] = merged;
  }

  return conflicted ? undefined : out;
}
