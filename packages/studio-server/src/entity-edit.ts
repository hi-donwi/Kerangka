import type { EntityDraftOperation, PermissionGrant, RuleInput, SourceText, StudioDiagnostic } from "./contracts.js";
import { findPath, insertArrayItem, insertEntry, parseJson, removeArrayItem, removeEntry, setValue, type JsonNode } from "./json-edit.js";

const pointer = (key: string) => key.replace(/~/g, "~0").replace(/\//g, "~1");
const RESERVED = new Set(["__proto__", "constructor", "prototype"]);

export const ENTITY_OPERATIONS = new Set<EntityDraftOperation["op"]>([
  "addEntity",
  "removeEntityField",
  "setEntityRule",
  "removeEntityRule",
  "setEntityPermission",
]);

export function isEntityOperation(operation: { op: string }): operation is EntityDraftOperation {
  return ENTITY_OPERATIONS.has(operation.op as EntityDraftOperation["op"]);
}

/** The label an applied operation is reported under. */
export function entityOperationLabel(operation: EntityDraftOperation): string {
  switch (operation.op) {
    case "addEntity":
      return `addEntity ${operation.entity}`;
    case "removeEntityField":
      return `removeEntityField ${operation.entity}.${operation.field}`;
    case "setEntityRule":
      return `setEntityRule ${operation.entity}.${operation.rule.id}`;
    case "removeEntityRule":
      return `removeEntityRule ${operation.entity}.${operation.rule}`;
    case "setEntityPermission":
      return `setEntityPermission ${operation.entity}.${operation.operation}`;
  }
}

/** The whitespace a line starts with, or undefined when the position is not at a line start. */
function lineIndent(text: string, position: number): string | undefined {
  const lineStart = text.lastIndexOf("\n", position - 1) + 1;
  const lead = text.slice(lineStart, position);
  return /^[ \t]*$/.test(lead) && lineStart > 0 ? lead : undefined;
}

/** Pretty JSON indented to sit under a key at `indent`, or one line when the container is inline. */
function blockJson(value: unknown, indent: string | undefined): string {
  if (indent === undefined) return JSON.stringify(value);
  return JSON.stringify(value, null, 2).replace(/\n/g, `\n${indent}`);
}

/** A grant as the model writes it: a role that always may is `true`, and not a condition that a list cannot apply. */
function grantValue(grant: PermissionGrant): string | string[] | Record<string, string | boolean> {
  if (typeof grant === "string" || Array.isArray(grant)) return grant;
  const plain: Record<string, boolean> = { true: true, false: false };
  return Object.fromEntries(Object.entries(grant).map(([role, condition]) => [role, plain[condition] ?? condition]));
}

/** A flat object on one line, the way the reference models write rules and grants. */
function inlineJson(value: Record<string, unknown> | unknown[]): string {
  if (Array.isArray(value)) return `[${value.map((item) => JSON.stringify(item)).join(", ")}]`;
  const entries = Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${JSON.stringify(item)}`);
  return entries.length ? `{ ${entries.join(", ")} }` : "{}";
}

/**
 * Set who may do one operation in the `permissions` of an entity, a trait or a field. Undefined
 * when `permissions` of the holder is not an object.
 */
export function writeGrant(text: string, holder: JsonNode, operation: string, next: PermissionGrant): string | undefined {
  const permissions = findPath(holder, ["permissions"]);
  const value = grantValue(next);
  const grant = typeof value === "string" ? JSON.stringify(value) : inlineJson(value);
  if (!permissions) return insertEntry(text, holder, "permissions", inlineJson({ [operation]: value }));
  if (permissions.kind !== "object") return undefined;
  const existing = findPath(permissions, [operation]);
  return existing ? setValue(text, existing, grant) : insertEntry(text, permissions, operation, grant);
}

function containerIndent(text: string, node: JsonNode): string | undefined {
  if (node.kind !== "object" || node.entries.length === 0) return undefined;
  return lineIndent(text, node.entries[0]!.start);
}

function ruleJson(rule: RuleInput): string {
  const value: Record<string, string> = { id: rule.id };
  if (rule.field) value.field = rule.field;
  value.check = rule.check;
  value.message = rule.message;
  return inlineJson(value);
}

function ruleIndex(text: string, rules: JsonNode, id: string): number {
  if (rules.kind !== "array") return -1;
  return rules.items.findIndex((item) => {
    const node = findPath(item, ["id"]);
    if (!node || node.kind !== "string") return false;
    try {
      return JSON.parse(text.slice(node.start, node.end)) === id;
    } catch {
      return false;
    }
  });
}

/**
 * Apply one table, column, rule, or access edit to the model source.
 *
 * Each edit touches only the span it owns. The compiler then checks the whole model,
 * so an edit that leaves a dangling reference comes back as a diagnostic instead of
 * a silent change.
 */
export function applyEntityOperation(
  entry: string,
  source: SourceText,
  operation: EntityDraftOperation,
  diagnostics: StudioDiagnostic[],
): string | undefined {
  const entityPath = `/entities/${pointer(operation.entity)}`;
  const refuse = (code: string, message: string, path = entityPath): undefined => {
    diagnostics.push({ severity: "error", code, source: entry, path, message });
    return undefined;
  };
  if (source.format !== "json") {
    return refuse("STUDIO_WRITE_UNSUPPORTED", "Only JSON sources accept visual writes in this version.");
  }
  let root: JsonNode;
  try {
    root = parseJson(source.text);
  } catch (error) {
    return refuse("STUDIO_DRAFT_PARSE", error instanceof Error ? error.message : "The source is not valid JSON.");
  }
  const text = source.text;

  if (operation.op === "addEntity") {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(operation.entity) || RESERVED.has(operation.entity)) {
      return refuse("STUDIO_ENTITY_NAME", `'${operation.entity}' is not a supported table name.`);
    }
    const badField = Object.keys(operation.fields).find((name) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || RESERVED.has(name));
    if (badField !== undefined) return refuse("STUDIO_FIELD_NAME", `'${badField}' is not a supported field name.`);
    if (root.kind !== "object") return refuse("STUDIO_OPERATION_TARGET", "The model is not a JSON object.");
    const entities = findPath(root, ["entities"]);
    const definition = { fields: operation.fields };
    if (!entities) {
      const indent = containerIndent(text, root);
      return insertEntry(text, root, "entities", blockJson({ [operation.entity]: definition }, indent));
    }
    if (entities.kind !== "object") return refuse("STUDIO_OPERATION_TARGET", "The model's entities are not an object.", "/entities");
    if (entities.entries.some((item) => item.key === operation.entity)) {
      return refuse("STUDIO_ENTITY_EXISTS", `A table named '${operation.entity}' already exists.`);
    }
    return insertEntry(text, entities, operation.entity, blockJson(definition, containerIndent(text, entities)));
  }

  const entity = findPath(root, ["entities", operation.entity]);
  if (!entity || entity.kind !== "object") {
    return refuse("STUDIO_OPERATION_TARGET", `Table '${operation.entity}' is not in this model.`);
  }

  if (operation.op === "removeEntityField") {
    const fields = findPath(entity, ["fields"]);
    const member = `${entityPath}/fields/${pointer(operation.field)}`;
    if (!fields || fields.kind !== "object" || !fields.entries.some((item) => item.key === operation.field)) {
      return refuse("STUDIO_FIELD_MISSING", `Field '${operation.field}' does not exist on '${operation.entity}'.`, member);
    }
    return removeEntry(text, fields, operation.field);
  }

  if (operation.op === "setEntityRule") {
    const rules = findPath(entity, ["rules"]);
    const value = ruleJson(operation.rule);
    if (!rules) return insertEntry(text, entity, "rules", `[${value}]`);
    if (rules.kind !== "array") return refuse("STUDIO_OPERATION_TARGET", `The rules of '${operation.entity}' are not a list.`, `${entityPath}/rules`);
    const index = ruleIndex(text, rules, operation.rule.id);
    return index >= 0 ? setValue(text, rules.items[index]!, value) : insertArrayItem(text, rules, value);
  }

  if (operation.op === "removeEntityRule") {
    const rules = findPath(entity, ["rules"]);
    const index = rules ? ruleIndex(text, rules, operation.rule) : -1;
    if (!rules || index < 0) {
      return refuse("STUDIO_RULE_MISSING", `Rule '${operation.rule}' is not on '${operation.entity}'.`, `${entityPath}/rules`);
    }
    return removeArrayItem(text, rules, index);
  }

  const written = writeGrant(text, entity, operation.operation, operation.grant);
  return written ?? refuse("STUDIO_OPERATION_TARGET", `The access block of '${operation.entity}' is not an object.`, `${entityPath}/permissions`);
}
