/**
 * Edits of roles, grants and the access mode (ADR-0079).
 *
 * Each edit splices the spans it owns and leaves every other byte as the author wrote it. An
 * edit that would stop the model from compiling is refused: the matrix it was made on would be
 * gone, and a role left behind in a place that Studio cannot rewrite would grant nothing.
 */

import { compile, CompilerError, parseFieldShorthand, type KIRDocument } from "@kerangka/compiler";
import type { AccessDraftOperation, SourceText, StudioDiagnostic } from "./contracts.js";
import { writeGrant } from "./entity-edit.js";
import { findPath, insertArrayItem, insertEntry, parseJson, removeArrayItem, removeEntry, setValue, type JsonNode } from "./json-edit.js";
import { blockingUsages, findUsages, isRecord, rewriteRoleExpression, type Segments, type Usage } from "./usages.js";

export const ACCESS_OPERATIONS = new Set<AccessDraftOperation["op"]>([
  "setTraitPermission",
  "setFieldPermission",
  "setRunRoles",
  "addRole",
  "setRole",
  "renameRole",
  "deleteRole",
  "setAccessMode",
]);

export function isAccessOperation(operation: { op: string }): operation is AccessDraftOperation {
  return ACCESS_OPERATIONS.has(operation.op as AccessDraftOperation["op"]);
}

/** The label an applied operation is reported under. */
export function accessOperationLabel(operation: AccessDraftOperation): string {
  switch (operation.op) {
    case "setTraitPermission":
      return `setTraitPermission ${operation.trait}.${operation.operation}`;
    case "setFieldPermission":
      return `setFieldPermission ${operation.entity ?? operation.trait}.${operation.field}.${operation.operation}`;
    case "setRunRoles":
      return `setRunRoles ${operation.entity}.${operation.name}`;
    case "renameRole":
      return `renameRole ${operation.role} ${operation.to}`;
    case "setAccessMode":
      return `setAccessMode ${operation.closed ? "closed" : "open"}`;
    default:
      return `${operation.op} ${operation.role}`;
  }
}

const NEW_ROLE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
/** Words that are no role: the compiler's `everyone`, and names that an object already has. */
const RESERVED = new Set(["everyone", "__proto__", "constructor", "prototype"]);
/** The role the host runs timers, schedules and policies with. It needs no declaration. */
const HOST_ROLE = "system";

class Refusal extends Error {
  constructor(readonly code: string, message: string, readonly path?: string) {
    super(message);
  }
}

const valueOf = (text: string, node: JsonNode): unknown => JSON.parse(text.slice(node.start, node.end));

function compiled(text: string, entry: string): KIRDocument | CompilerError {
  try {
    return compile(text, { sourceFile: entry });
  } catch (error) {
    if (error instanceof CompilerError) return error;
    throw error;
  }
}

/** The declared roles in the order of the source. */
function declared(document: unknown): string[] {
  const roles = isRecord(document) ? document.roles : undefined;
  if (Array.isArray(roles)) return roles.filter((role): role is string => typeof role === "string");
  return isRecord(roles) ? Object.keys(roles) : [];
}

const json = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(json).join(", ")}]`;
  if (!isRecord(value)) return JSON.stringify(value);
  const entries = Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${json(item)}`);
  return entries.length ? `{ ${entries.join(", ")} }` : "{}";
};

/** Set, add or remove one key of the object at `path`. */
function setKey(text: string, path: Segments, key: string, value: string | undefined): string {
  const holder = findPath(parseJson(text), path);
  if (!holder || holder.kind !== "object") throw new Refusal("STUDIO_OPERATION_TARGET", "The model has no such object.");
  const existing = findPath(holder, [key]);
  if (value === undefined) return existing ? removeEntry(text, holder, key) : text;
  return existing ? setValue(text, existing, value) : insertEntry(text, holder, key, value);
}

/** Turn a list of names into the map form, which a description or an include needs. One role on a line. */
function rolesAsMap(text: string): string {
  const root = parseJson(text);
  const roles = findPath(root, ["roles"]);
  if (!roles || roles.kind !== "array") return text;
  const names = roles.items.map((item) => valueOf(text, item) as string);
  const entry = root.kind === "object" ? root.entries.find((item) => item.key === "roles")! : undefined;
  const lead = text.slice(text.lastIndexOf("\n", entry!.start - 1) + 1, entry!.start);
  const indented = /^[ \t]+$/.test(lead);
  const unit = lead.includes("\t") ? "\t" : "  ";
  const members = names.map((name) => `${JSON.stringify(name)}: {}`);
  const value = !members.length
    ? "{}"
    : indented
      ? `{\n${members.map((member) => `${lead}${unit}${member}`).join(",\n")}\n${lead}}`
      : `{ ${members.join(", ")} }`;
  return setValue(text, roles, value);
}

/** The definition of a role: its description and what it includes. Other bytes of it stay. */
function writeRole(text: string, role: string, description: string | undefined, includes: string[] | undefined): string {
  const current = findPath(parseJson(text), ["roles"]);
  if (current?.kind === "array" && !description && !includes?.length) return text;
  let out = rolesAsMap(text);
  if (description !== undefined) out = setKey(out, ["roles", role], "description", description ? JSON.stringify(description) : undefined);
  if (includes !== undefined) out = setKey(out, ["roles", role], "includes", includes.length ? json(includes) : undefined);
  return out;
}

function addRole(text: string, role: string): string {
  const root = parseJson(text);
  const roles = findPath(root, ["roles"]);
  if (!roles) return insertEntry(text, root, "roles", json([role]));
  if (roles.kind === "array") return insertArrayItem(text, roles, JSON.stringify(role));
  return insertEntry(text, roles, role, "{}");
}

/** Rewrite one usage in place, to the new name. */
function renameUsage(text: string, usage: Usage, role: string, to: string): string {
  const root = parseJson(text);
  if (usage.at === "key") {
    const holder = findPath(root, usage.segments.slice(0, -1));
    const entry = holder?.kind === "object" ? holder.entries.find((item) => item.key === role) : undefined;
    if (!entry) return text;
    return `${text.slice(0, entry.keyStart)}${JSON.stringify(to)}${text.slice(entry.keyEnd)}`;
  }
  const node = findPath(root, usage.segments);
  if (!node || node.kind !== "string") return text;
  if (usage.at !== "expression") return setValue(text, node, JSON.stringify(to));
  const rewritten = rewriteRoleExpression(valueOf(text, node) as string, role, to);
  return rewritten === undefined ? text : setValue(text, node, JSON.stringify(rewritten));
}

/** Take one usage away. The document is read again after each, so the paths are always current. */
function removeUsage(text: string, usage: Usage): string {
  const root = parseJson(text);
  const holderPath = usage.segments.slice(0, -1);
  const holder = findPath(root, holderPath)!;
  if (usage.at === "key") {
    const out = removeEntry(text, holder, String(usage.segments[usage.segments.length - 1]));
    // A map without a role is nobody, which a list says more plainly.
    const left = findPath(parseJson(out), holderPath)!;
    return left.kind === "object" && !left.entries.length ? setValue(out, left, "[]") : out;
  }
  const alone = holder.kind === "array" && holder.items.length === 1;
  // An entry of `navigation` without roles is shown to every role, and a list of none is refused.
  if (alone && usage.segments[0] === "navigation") {
    return removeArrayItem(text, findPath(root, ["navigation"])!, usage.segments[1] as number);
  }
  if (alone && holderPath[holderPath.length - 1] === "includes") return setKey(text, holderPath.slice(0, -1), "includes", undefined);
  return removeArrayItem(text, holder, usage.segments[usage.segments.length - 1] as number);
}

function removeRole(text: string, role: string): string {
  const root = parseJson(text);
  const roles = findPath(root, ["roles"]);
  if (roles?.kind === "array") {
    const index = roles.items.findIndex((item) => valueOf(text, item) === role);
    return index < 0 ? text : removeArrayItem(text, roles, index);
  }
  return roles?.kind === "object" && findPath(roles, [role]) ? removeEntry(text, roles, role) : text;
}

/** A field written as text has no place for `permissions`, so it becomes the object the compiler reads it as. */
function expandField(text: string, path: Segments): string {
  const field = findPath(parseJson(text), path);
  if (field?.kind !== "string") return text;
  const { required, ...definition } = parseFieldShorthand(valueOf(text, field) as string);
  return setValue(text, field, json({ ...definition, ...(required ? { required } : {}) }));
}

/** The files a role may be named in besides the model: authored pages. Other models are not this one. */
const otherSources = (sources: Record<string, SourceText>, entry: string) =>
  Object.keys(sources).filter((path) => path !== entry && path.endsWith(".uidl.json") && sources[path]!.format === "json");

const places = (usages: readonly Usage[]) =>
  `${usages.slice(0, 3).map((usage) => usage.label).join("; ")}${usages.length > 3 ? `; and ${usages.length - 3} more` : ""}`;

/** A role that the compiled model still names, though no place that Studio knows of does. */
function refuseLeftover(kir: KIRDocument, role: string): void {
  const left = findUsages(kir, { kind: "role", name: role }, "");
  if (left.length) {
    throw new Refusal(
      "STUDIO_ROLE_ELSEWHERE",
      `The model would still name '${role}' through a def, a template or a package: ${places(left)}. Change it in the source first.`,
    );
  }
}

function edit(entry: string, sources: Record<string, SourceText>, operation: AccessDraftOperation): Record<string, string> {
  const source = sources[entry]!;
  if (source.format !== "json") throw new Refusal("STUDIO_WRITE_UNSUPPORTED", "Only JSON sources accept visual writes in this version.");
  const original = source.text;
  let root: JsonNode;
  try {
    root = parseJson(original);
  } catch (error) {
    throw new Refusal("STUDIO_DRAFT_PARSE", error instanceof Error ? error.message : "The source is not valid JSON.");
  }
  if (root.kind !== "object") throw new Refusal("STUDIO_OPERATION_TARGET", "The model is not a JSON object.");
  const document = valueOf(original, root);
  const changed: Record<string, string> = {};
  const roles = declared(document);
  const usagesOf = (role: string) =>
    [entry, ...otherSources(sources, entry)].flatMap((path) => {
      try {
        return findUsages(JSON.parse(sources[path]!.text), { kind: "role", name: role }, path);
      } catch {
        return [];
      }
    });
  const checkNew = (role: string) => {
    if (!NEW_ROLE.test(role) || RESERVED.has(role)) {
      throw new Refusal("STUDIO_ROLE_NAME", `'${role}' is not a role name Studio writes. Use letters, digits, dashes and underscores.`);
    }
    if (roles.includes(role)) throw new Refusal("STUDIO_ROLE_EXISTS", `A role named '${role}' already exists.`);
  };
  const checkIncludes = (role: string, includes: readonly string[]) => {
    const unknown = includes.find((name) => name === role || !roles.includes(name));
    if (unknown !== undefined) throw new Refusal("STUDIO_ROLE_UNKNOWN", `'${role}' cannot include '${unknown}'.`);
  };

  let text = original;
  let gone: string | undefined;
  switch (operation.op) {
    case "setTraitPermission":
    case "setFieldPermission": {
      const owner: Segments = operation.trait !== undefined ? ["traits", operation.trait] : ["entities", (operation as { entity?: string }).entity!];
      const path = operation.op === "setFieldPermission" ? [...owner, "fields", operation.field] : owner;
      if (operation.op === "setFieldPermission") text = expandField(text, path);
      const holder = findPath(parseJson(text), path);
      const written = holder?.kind === "object" ? writeGrant(text, holder, operation.operation, operation.grant) : undefined;
      if (written === undefined) throw new Refusal("STUDIO_OPERATION_TARGET", "The model has no place for this permission.");
      text = written;
      break;
    }
    case "setRunRoles": {
      const path = operation.kind === "action"
        ? ["entities", operation.entity, "actions", operation.name]
        : ["entities", operation.entity, "workflow", "transitions", operation.name];
      text = setKey(text, path, "roles", json(operation.roles));
      break;
    }
    case "addRole": {
      checkNew(operation.role);
      const includes = [...new Set(operation.includes ?? [])];
      checkIncludes(operation.role, includes);
      text = addRole(text, operation.role);
      text = writeRole(text, operation.role, operation.description?.trim() || undefined, includes.length ? includes : undefined);
      break;
    }
    case "setRole": {
      if (!roles.includes(operation.role)) throw new Refusal("STUDIO_ROLE_UNKNOWN", `The model declares no role named '${operation.role}'.`);
      const includes = [...new Set(operation.includes)];
      checkIncludes(operation.role, includes);
      text = writeRole(text, operation.role, operation.description.trim(), includes);
      break;
    }
    case "renameRole": {
      const { role, to } = operation;
      checkNew(to);
      if (role === HOST_ROLE) throw new Refusal("STUDIO_ROLE_NAME", "'system' is the role of the host itself and keeps its name.");
      const usages = usagesOf(role);
      if (!roles.includes(role) && !usages.length) throw new Refusal("STUDIO_ROLE_UNKNOWN", `The model names no role '${role}'.`);
      // The two would become one, with the grants of both.
      if (usagesOf(to).length) throw new Refusal("STUDIO_ROLE_EXISTS", `The model already names '${to}'.`);
      const given = usages.filter((usage) => usage.at === "value" || (usage.at === "literal" && usage.source !== entry));
      if (given.some((usage) => usage.source !== entry)) throw new Refusal("STUDIO_ROLE_ELSEWHERE", `Change these in the source first: ${places(given)}.`);
      // Keys last: the paths below a key name it.
      for (const usage of [...usages].sort((a, b) => Number(a.at === "key") - Number(b.at === "key"))) {
        const before = usage.source === entry ? text : (changed[usage.source] ?? sources[usage.source]!.text);
        const after = renameUsage(before, usage, role, to);
        if (usage.source === entry) text = after;
        else changed[usage.source] = after;
      }
      const list = findPath(parseJson(text), ["roles"]);
      if (list?.kind === "array") {
        const index = list.items.findIndex((item) => valueOf(text, item) === role);
        if (index >= 0) text = setValue(text, list.items[index]!, JSON.stringify(to));
      } else if (list?.kind === "object") {
        const definition = list.entries.find((item) => item.key === role);
        if (definition) text = `${text.slice(0, definition.keyStart)}${JSON.stringify(to)}${text.slice(definition.keyEnd)}`;
      }
      gone = role;
      break;
    }
    case "deleteRole": {
      const { role } = operation;
      if (role === HOST_ROLE) throw new Refusal("STUDIO_ROLE_NAME", "'system' is the role of the host itself and is not deleted here.");
      const usages = usagesOf(role);
      if (!roles.includes(role) && !usages.length) throw new Refusal("STUDIO_ROLE_UNKNOWN", `The model names no role '${role}'.`);
      if (usages.length && !operation.remove) {
        throw new Refusal("STUDIO_ROLE_IN_USE", `'${role}' is used in ${usages.length} place${usages.length === 1 ? "" : "s"}: ${places(usages)}.`);
      }
      const blocking = blockingUsages(usages);
      if (blocking.length) {
        throw new Refusal("STUDIO_ROLE_IN_CONDITION", `Change these first, since removing a role cannot rewrite them: ${places(blocking)}.`, blocking[0]!.pointer);
      }
      for (const path of [entry, ...otherSources(sources, entry)]) {
        let current = path === entry ? text : sources[path]!.text;
        for (;;) {
          let next: Usage | undefined;
          try {
            next = findUsages(JSON.parse(current), { kind: "role", name: role }, path).find((usage) => usage.removal !== undefined);
          } catch {
            break;
          }
          if (!next) break;
          const after = removeUsage(current, next);
          if (after === current) break;
          current = after;
        }
        if (path === entry) text = current;
        else if (current !== sources[path]!.text) changed[path] = current;
      }
      text = removeRole(text, role);
      gone = role;
      break;
    }
    case "setAccessMode": {
      const current = findPath(root, ["access"]);
      if (operation.closed) text = setKey(text, [], "access", JSON.stringify("closed"));
      else if (current) text = removeEntry(text, root, "access");
      break;
    }
  }

  if (text !== original) changed[entry] = text;
  if (!Object.keys(changed).length) throw new Refusal("STUDIO_NO_CHANGE", "The model already says this.");

  const after = compiled(text, entry);
  if (after instanceof CompilerError) {
    // A model that did not compile before may stay so: the edit can be a part of its repair.
    if (!(compiled(original, entry) instanceof CompilerError)) {
      const first = after.diagnostics.find((item) => item.severity === "error") ?? after.diagnostics[0];
      throw new Refusal("STUDIO_DRAFT_INVALID", `Not applied, the model would not compile. ${first?.message ?? ""}`.trim(), first?.path);
    }
  } else if (gone !== undefined) refuseLeftover(after, gone);
  return changed;
}

/** The new text of each source that the operation changes, or undefined when it is refused. */
export function applyAccessOperation(
  entry: string,
  sources: Record<string, SourceText>,
  operation: AccessDraftOperation,
  diagnostics: StudioDiagnostic[],
): Record<string, string> | undefined {
  try {
    return edit(entry, sources, operation);
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    diagnostics.push({
      severity: "error",
      code: error.code,
      source: entry,
      message: error.message,
      ...(error.path ? { path: error.path } : {}),
    });
    return undefined;
  }
}
