import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { loadEditorCatalog } from "./editor-catalog.js";
import { isUidlNodeGroup } from "./uidl-property-edit.js";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  PROJECT_BYTES,
  SOURCE_BYTES,
  SOURCE_COUNT,
  StudioError,
  sourcePath,
  type AccessDraftOperation,
  type DraftOperation,
  type EntityDraftOperation,
  type PermissionGrant,
  type JourneyDraftOperation,
  type NavigationEntryInput,
  type UidlDraftOperation,
  type DraftRequest,
  type EditorSaveRequest,
  type FieldDefinitionInput,
  type InspectionResult,
  type SaveRequest,
  type SourceSnapshot,
  type SourceText,
  type StudioBundle,
  type StudioResponse,
} from "./contracts.js";
import { openProject } from "./project.js";
import { inspectProject } from "./inspection.js";
import { applyDraftOperations, changedSources, overlaySources } from "./draft.js";
import { ENTITY_OPERATIONS } from "./entity-edit.js";
import { ACCESS_OPERATIONS } from "./access-edit.js";
import { sourceRevision } from "./revision.js";
import { saveSources } from "./save.js";
import { runScenario } from "./scenario.js";
import { exportBundle, parseImportedBundle } from "./export.js";
import { fileLimit, projectLimit } from "./limits.js";
import { EDITOR_BYTES, parseEditorPositions, readEditorState, saveEditorState } from "./editor-state.js";
import { serveAsset } from "./assets.js";

export interface StudioOptions {
  target: string;
  port?: number;
  token?: string;
  prefix?: string;
  /** Mount the compare-and-swap save endpoint. Off means Studio is read-only on disk. */
  writable?: boolean;
}
export interface StudioHost {
  origin: string;
  token: string;
  url: string;
  close(): Promise<void>;
}

function json(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  if (Buffer.byteLength(body) > PROJECT_BYTES) throw projectLimit("response");
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(body);
}

const DISCARD_BYTES = 4 * PROJECT_BYTES;
const DRAFT_OPERATIONS = 32;
const DRAFT_DEFINITION = 4096;

async function readScenarioBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    size += buffer.length;
    if (size > 64 * 1024) {
      request.destroy();
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Read a body that carries sources, capped at the project budget: an export is never larger
 * than that, so whatever this host exported it can also import.
 *
 * An oversized body is discarded rather than cut off. Closing the socket while the caller is
 * still sending would lose the answer, and the caller would see a network failure instead of
 * the reason. Past `DISCARD_BYTES` the connection is dropped after all.
 */
async function readSourcesBody(request: IncomingMessage, overBudget: StudioError): Promise<string> {
  let chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    size += buffer.length;
    if (size <= PROJECT_BYTES) chunks.push(buffer);
    else chunks = [];
    if (size > DISCARD_BYTES) {
      request.destroy();
      break;
    }
  }
  if (size > PROJECT_BYTES) throw overBudget;
  return Buffer.concat(chunks).toString("utf8");
}

/** Parse and strictly bound an untrusted draft request into the engine's shape. */
/**
 * Read one journey operation from the request.
 *
 * The console proposes the change; the server checks the shape and the bounds, and the
 * journey contract checks the meaning. Nothing is trusted because it came from the
 * browser.
 */
function parseJourneyOperation(entry: Record<string, unknown>): JourneyDraftOperation {
  const journey = entry.journey;
  if (typeof journey !== "string" || journey.length < 1 || journey.length > 240)
    throw new StudioError("STUDIO_DRAFT_REQUEST");
  if (entry.op === "journeyAddStep" || entry.op === "journeyAddLink") {
    const value = entry.op === "journeyAddStep" ? entry.step : entry.link;
    if (typeof value !== "object" || value === null || Array.isArray(value))
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    const record = value as Record<string, unknown>;
    const id = record.id;
    if (typeof id !== "string" || id.length < 1 || id.length > 64)
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    if (entry.op === "journeyAddStep") {
      const kind = record.kind;
      if (kind !== "page" && kind !== "operation") throw new StudioError("STUDIO_DRAFT_REQUEST");
      const page = record.page;
      const operation = record.operation;
      if (kind === "page" && (typeof page !== "string" || page.length < 1 || page.length > 64))
        throw new StudioError("STUDIO_DRAFT_REQUEST");
      if (kind === "operation" && (typeof operation !== "string" || operation.length < 1 || operation.length > 128))
        throw new StudioError("STUDIO_DRAFT_REQUEST");
      return {
        op: "journeyAddStep",
        journey,
        step: {
          id,
          kind,
          ...(typeof page === "string" ? { page } : {}),
          ...(typeof operation === "string" ? { operation } : {}),
          ...(typeof record.label === "string" && record.label.length <= 128 ? { label: record.label } : {}),
        },
      };
    }
    const from = record.from;
    const to = record.to;
    const kind = record.kind;
    if (typeof from !== "string" || typeof to !== "string" || typeof kind !== "string")
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    if (from.length > 64 || to.length > 64 || kind.length > 32) throw new StudioError("STUDIO_DRAFT_REQUEST");
    const pointer = record.pointer;
    if (pointer !== undefined && (typeof pointer !== "string" || pointer.length > 512))
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    return {
      op: "journeyAddLink",
      journey,
      link: {
        id,
        from,
        to,
        kind,
        ...(typeof pointer === "string" ? { pointer } : {}),
        ...(typeof record.label === "string" && record.label.length <= 128 ? { label: record.label } : {}),
      },
    };
  }
  const target = entry.op === "journeyRemoveStep" ? entry.step : entry.link;
  if (typeof target !== "string" || target.length < 1 || target.length > 64)
    throw new StudioError("STUDIO_DRAFT_REQUEST");
  return entry.op === "journeyRemoveStep"
    ? { op: "journeyRemoveStep", journey, step: target }
    : { op: "journeyRemoveLink", journey, link: target };
}

/** Read one UIDL operation from the request. */
function parseUidlOperation(entry: Record<string, unknown>): UidlDraftOperation {
  const source = entry.source;
  if (typeof source !== "string" || source.length < 1 || source.length > 240)
    throw new StudioError("STUDIO_DRAFT_REQUEST");
  if (entry.op === "uidlSetTheme") {
    if (typeof entry.theme !== "string" || entry.theme.length < 1 || entry.theme.length > 128)
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    return { op: entry.op, source, theme: entry.theme };
  }
  if (entry.op === "uidlSetNodeThemeRef") {
    if (typeof entry.node !== "string" || !entry.node || entry.node.length > 256 ||
        typeof entry.themeRef !== "string" || entry.themeRef.length > 128)
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    return { op: entry.op, source, node: entry.node, themeRef: entry.themeRef };
  }
  if (entry.op === "uidlSetNodeProp") {
    const prop = entry.prop;
    if (typeof prop !== "object" || prop === null || Array.isArray(prop))
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    const record = prop as Record<string, unknown>;
    if (typeof record.key !== "string" || record.key.length < 1 || record.key.length > 64)
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    const node = entry.node;
    if (typeof node !== "string" || node.length < 1 || node.length > 64)
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    return {
      op: "uidlSetNodeProp",
      source,
      node,
      prop: { key: record.key, value: record.value },
    };
  }
  if (entry.op === "uidlSetNodeStyle" || entry.op === "uidlSetNodeResponsive") {
    const node = entry.node;
    const field = entry.field;
    if (typeof node !== "string" || node.length < 1 || node.length > 64)
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    if (typeof field !== "string" || field.length < 1 || field.length > 64)
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    if (entry.op === "uidlSetNodeStyle") {
      return { op: "uidlSetNodeStyle", source, node, field, value: entry.value };
    }
    const breakpoint = entry.breakpoint;
    if (typeof breakpoint !== "string" || breakpoint.length < 1 || breakpoint.length > 16)
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    return { op: "uidlSetNodeResponsive", source, node, field, breakpoint, value: entry.value };
  }
  if (entry.op === "uidlSetNodeGroup") {
    const { node, group, value } = entry;
    if (typeof node !== "string" || node.length < 1 || node.length > 64 || !isUidlNodeGroup(group))
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    if (value !== null && (typeof value !== "object" || Array.isArray(value))) throw new StudioError("STUDIO_DRAFT_REQUEST");
    return { op: "uidlSetNodeGroup", source, node, group, value: value as Record<string, unknown> | null };
  }
  if (entry.op === "uidlCopyNode") {
    const node = entry.node;
    const parent = entry.parent;
    const index = entry.index;
    if (typeof node !== "string" || node.length < 1 || node.length > 64)
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    if (typeof parent !== "string" || parent.length < 1 || parent.length > 64)
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index > 10000)
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    return { op: "uidlCopyNode", source, node, parent, index };
  }
  if (entry.op === "uidlMoveNode") {
    const node = entry.node;
    const parent = entry.parent;
    const index = entry.index;
    if (typeof node !== "string" || node.length < 1 || node.length > 64)
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    if (typeof parent !== "string" || parent.length < 1 || parent.length > 64)
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index > 10000)
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    if (entry.slot !== undefined && (typeof entry.slot !== "string" || !entry.slot || entry.slot.length > 128))
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    return { op: "uidlMoveNode", source, node, parent, index, ...(typeof entry.slot === "string" ? { slot: entry.slot } : {}) };
  }
  if (entry.op === "uidlAddDefinition") {
    const name = entry.name;
    const node = entry.node;
    if (typeof name !== "string" || name.length < 1 || name.length > 64)
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    if (typeof node !== "object" || node === null || Array.isArray(node))
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    const record = node as Record<string, unknown>;
    if (typeof record.id !== "string" || record.id.length < 1 || record.id.length > 64)
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    if (typeof record.type !== "string" || record.type.length < 1 || record.type.length > 64)
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    return { op: "uidlAddDefinition", source, name, node: { id: record.id, type: record.type } };
  }
  if (entry.op === "uidlUseDefinition") {
    const node = entry.node;
    const definition = entry.definition;
    if (typeof node !== "string" || node.length < 1 || node.length > 64)
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    if (typeof definition !== "string" || definition.length < 1 || definition.length > 64)
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    return { op: "uidlUseDefinition", source, node, definition };
  }
  if (entry.op === "uidlAddNode") {
    const node = entry.node;
    if (typeof node !== "object" || node === null || Array.isArray(node))
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    const record = node as Record<string, unknown>;
    if (typeof record.id !== "string" || record.id.length < 1 || record.id.length > 64)
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    if (typeof record.type !== "string" || record.type.length < 1 || record.type.length > 64)
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    const parent = entry.parent;
    if (typeof parent !== "string" || parent.length < 1 || parent.length > 64)
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    return { op: "uidlAddNode", source, parent, node: { id: record.id, type: record.type } };
  }
  if (entry.op !== "uidlRemoveNode") throw new StudioError("STUDIO_DRAFT_REQUEST");
  const node = entry.node;
  if (typeof node !== "string" || node.length < 1 || node.length > 64)
    throw new StudioError("STUDIO_DRAFT_REQUEST");
  return { op: "uidlRemoveNode", source, node };
}

const boundedString = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length >= 1 && value.length <= max;

function fieldDefinitionInput(value: unknown): FieldDefinitionInput {
  if (typeof value === "string" && value.length <= DRAFT_DEFINITION) return value;
  if (typeof value === "object" && value !== null && !Array.isArray(value) && JSON.stringify(value).length <= DRAFT_DEFINITION)
    return value as Record<string, unknown>;
  throw new StudioError("STUDIO_DRAFT_REQUEST");
}

/**
 * Read one table, column, rule, or access operation from the request.
 *
 * Only the shape and the bounds are checked here. Whether the edit makes sense is the
 * compiler's call, and it answers with diagnostics on the draft.
 */
function parseEntityOperation(entry: Record<string, unknown>): EntityDraftOperation {
  const entity = entry.entity;
  if (!boundedString(entity, 128)) throw new StudioError("STUDIO_DRAFT_REQUEST");
  if (entry.op === "addEntity") {
    const fields = entry.fields;
    if (typeof fields !== "object" || fields === null || Array.isArray(fields)) throw new StudioError("STUDIO_DRAFT_REQUEST");
    const names = Object.keys(fields);
    if (names.length < 1 || names.length > 64) throw new StudioError("STUDIO_DRAFT_REQUEST");
    const parsed: Record<string, FieldDefinitionInput> = {};
    for (const name of names) {
      if (!boundedString(name, 128)) throw new StudioError("STUDIO_DRAFT_REQUEST");
      parsed[name] = fieldDefinitionInput((fields as Record<string, unknown>)[name]);
    }
    return { op: "addEntity", entity, fields: parsed };
  }
  if (entry.op === "removeEntityField") {
    if (!boundedString(entry.field, 128)) throw new StudioError("STUDIO_DRAFT_REQUEST");
    return { op: "removeEntityField", entity, field: entry.field };
  }
  if (entry.op === "removeEntityRule") {
    if (!boundedString(entry.rule, 64)) throw new StudioError("STUDIO_DRAFT_REQUEST");
    return { op: "removeEntityRule", entity, rule: entry.rule };
  }
  if (entry.op === "setEntityRule") {
    const rule = entry.rule;
    if (typeof rule !== "object" || rule === null || Array.isArray(rule)) throw new StudioError("STUDIO_DRAFT_REQUEST");
    const { id, field, check, message } = rule as Record<string, unknown>;
    if (!boundedString(id, 64) || !/^[A-Za-z0-9_-]+$/.test(id)) throw new StudioError("STUDIO_DRAFT_REQUEST");
    if (!boundedString(check, 2048) || !boundedString(message, 512)) throw new StudioError("STUDIO_DRAFT_REQUEST");
    if (field !== undefined && !boundedString(field, 128)) throw new StudioError("STUDIO_DRAFT_REQUEST");
    return { op: "setEntityRule", entity, rule: field === undefined ? { id, check, message } : { id, field, check, message } };
  }
  if (entry.op !== "setEntityPermission") throw new StudioError("STUDIO_DRAFT_REQUEST");
  const operation = entry.operation;
  if (operation !== "create" && operation !== "read" && operation !== "update" && operation !== "delete")
    throw new StudioError("STUDIO_DRAFT_REQUEST");
  return { op: "setEntityPermission", entity, operation, grant: parseGrant(entry.grant) };
}

// A grant names at most this many roles, well over what a matrix is read with.
const GRANT_ROLES = 128;

function parseRoleList(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > GRANT_ROLES || !value.every((role) => boundedString(role, 64)))
    throw new StudioError("STUDIO_DRAFT_REQUEST");
  return [...value] as string[];
}

function parseGrant(grant: unknown): PermissionGrant {
  if (grant === "everyone") return grant;
  if (Array.isArray(grant)) return parseRoleList(grant);
  if (typeof grant !== "object" || grant === null) throw new StudioError("STUDIO_DRAFT_REQUEST");
  const conditions = Object.entries(grant as Record<string, unknown>);
  if (conditions.length > GRANT_ROLES) throw new StudioError("STUDIO_DRAFT_REQUEST");
  const parsed: Record<string, string> = {};
  for (const [role, condition] of conditions) {
    if (!boundedString(role, 64) || !boundedString(condition, 2048)) throw new StudioError("STUDIO_DRAFT_REQUEST");
    parsed[role] = condition;
  }
  return parsed;
}

/** Read one role, grant or access mode operation. Only the shape and the bounds are checked here. */
function parseAccessOperation(entry: Record<string, unknown>): AccessDraftOperation {
  const text = (value: unknown, limit = 128): string => {
    if (!boundedString(value, limit)) throw new StudioError("STUDIO_DRAFT_REQUEST");
    return value;
  };
  const operation = (allowed: readonly string[]) => {
    if (!allowed.includes(entry.operation as string)) throw new StudioError("STUDIO_DRAFT_REQUEST");
    return entry.operation as "create" | "read" | "update" | "delete";
  };
  const description = () => {
    const value = entry.description;
    if (typeof value !== "string" || value.length > 512) throw new StudioError("STUDIO_DRAFT_REQUEST");
    return value;
  };
  switch (entry.op) {
    case "setTraitPermission":
      return { op: entry.op, trait: text(entry.trait), operation: operation(["create", "read", "update", "delete"]), grant: parseGrant(entry.grant) };
    case "setFieldPermission": {
      if ((entry.entity === undefined) === (entry.trait === undefined)) throw new StudioError("STUDIO_DRAFT_REQUEST");
      const owner = entry.trait === undefined ? { entity: text(entry.entity) } : { trait: text(entry.trait) };
      return { op: entry.op, ...owner, field: text(entry.field), operation: operation(["create", "read", "update"]), grant: parseGrant(entry.grant) };
    }
    case "setRunRoles": {
      const kind = entry.kind;
      if (kind !== "action" && kind !== "transition") throw new StudioError("STUDIO_DRAFT_REQUEST");
      const roles = entry.roles === "everyone" ? entry.roles : parseRoleList(entry.roles);
      return { op: entry.op, entity: text(entry.entity), kind, name: text(entry.name), roles };
    }
    case "addRole":
      return {
        op: entry.op,
        role: text(entry.role, 64),
        ...(entry.description === undefined ? {} : { description: description() }),
        ...(entry.includes === undefined ? {} : { includes: parseRoleList(entry.includes) }),
      };
    case "setRole":
      return { op: entry.op, role: text(entry.role, 64), description: description(), includes: parseRoleList(entry.includes) };
    case "renameRole":
      return { op: entry.op, role: text(entry.role, 64), to: text(entry.to, 64) };
    case "deleteRole":
      if (entry.remove !== undefined && typeof entry.remove !== "boolean") throw new StudioError("STUDIO_DRAFT_REQUEST");
      return { op: entry.op, role: text(entry.role, 64), ...(entry.remove ? { remove: true } : {}) };
    case "setAccessMode":
      if (typeof entry.closed !== "boolean") throw new StudioError("STUDIO_DRAFT_REQUEST");
      return { op: entry.op, closed: entry.closed };
    default:
      throw new StudioError("STUDIO_DRAFT_REQUEST");
  }
}

/**
 * Read a whole `navigation` list (ADR-0052). Only the shape and the bounds are checked here;
 * whether each view and role exists is the compiler's call, answered on the draft.
 */
function parseNavigation(entry: Record<string, unknown>): DraftOperation {
  const entries = entry.entries;
  if (!Array.isArray(entries) || entries.length > 64) throw new StudioError("STUDIO_DRAFT_REQUEST");
  const parsed: NavigationEntryInput[] = [];
  for (const item of entries) {
    if (boundedString(item, 128)) {
      parsed.push(item);
      continue;
    }
    if (typeof item !== "object" || item === null || Array.isArray(item)) throw new StudioError("STUDIO_DRAFT_REQUEST");
    const { view, roles, ...rest } = item as Record<string, unknown>;
    if (Object.keys(rest).length > 0 || !boundedString(view, 128)) throw new StudioError("STUDIO_DRAFT_REQUEST");
    if (roles === undefined) {
      parsed.push({ view });
      continue;
    }
    if (!Array.isArray(roles) || roles.length < 1 || roles.length > 32 || !roles.every((role) => boundedString(role, 64)))
      throw new StudioError("STUDIO_DRAFT_REQUEST");
    parsed.push({ view, roles: [...roles] as string[] });
  }
  return { op: "setNavigation", entries: parsed };
}

function parseDraftRequest(raw: string): DraftRequest {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new StudioError("STUDIO_DRAFT_REQUEST");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new StudioError("STUDIO_DRAFT_REQUEST");
  const candidate = value as Record<string, unknown>;
  const expectedRevision = candidate.expectedRevision;
  if (typeof expectedRevision !== "string" || expectedRevision.length < 1 || expectedRevision.length > 200)
    throw new StudioError("STUDIO_DRAFT_REQUEST");
  const items = candidate.operations;
  const sources = candidate.sources === undefined ? undefined : parseSourceMap(candidate.sources, "STUDIO_DRAFT_REQUEST");
  if (!Array.isArray(items) || items.length > 32) throw new StudioError("STUDIO_DRAFT_REQUEST");
  if (items.length < 1 && !sources) throw new StudioError("STUDIO_DRAFT_REQUEST");
  const operations: DraftOperation[] = [];
  for (const item of items) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) throw new StudioError("STUDIO_DRAFT_REQUEST");
    const entry = item as Record<string, unknown>;
    if (entry.op === "setFormSections") {
      operations.push(parseFormSections(entry));
      continue;
    }
    if (entry.op === "setTransition") {
      operations.push(parseTransition(entry));
      continue;
    }
    if (typeof entry.op === "string" && ACCESS_OPERATIONS.has(entry.op as AccessDraftOperation["op"])) {
      operations.push(parseAccessOperation(entry));
      continue;
    }
    if (entry.op === "setNavigation") {
      operations.push(parseNavigation(entry));
      continue;
    }
    if (entry.op === "setListColumns" || entry.op === "setListOpen") {
      operations.push(parseListLayout(entry));
      continue;
    }
    if (typeof entry.op === "string" && entry.op.startsWith("uidl")) {
      operations.push(parseUidlOperation(entry));
      continue;
    }
    if (typeof entry.op === "string" && entry.op.startsWith("journey")) {
      operations.push(parseJourneyOperation(entry));
      continue;
    }
    if (typeof entry.op === "string" && ENTITY_OPERATIONS.has(entry.op as EntityDraftOperation["op"])) {
      operations.push(parseEntityOperation(entry));
      continue;
    }
    if (entry.op !== "addEntityField" && entry.op !== "setEntityField") throw new StudioError("STUDIO_DRAFT_REQUEST");
    const { entity, field } = entry;
    if (typeof entity !== "string" || entity.length < 1 || entity.length > 128) throw new StudioError("STUDIO_DRAFT_REQUEST");
    if (typeof field !== "string" || field.length < 1 || field.length > 128) throw new StudioError("STUDIO_DRAFT_REQUEST");
    const definition = entry.definition;
    const stringDefinition = typeof definition === "string" && definition.length <= 4096;
    const objectDefinition =
      typeof definition === "object" &&
      definition !== null &&
      !Array.isArray(definition) &&
      JSON.stringify(definition).length <= 4096;
    if (!stringDefinition && !objectDefinition) throw new StudioError("STUDIO_DRAFT_REQUEST");
    operations.push({ op: entry.op, entity, field, definition: definition as FieldDefinitionInput });
  }
  return sources ? { expectedRevision, operations, sources } : { expectedRevision, operations };
}

const VIEW_ID = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const COLUMN = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;

/** A list recipe's columns or the form its rows open in. An empty list or null restores the default. */
function parseListLayout(entry: Record<string, unknown>): DraftOperation {
  const { op, view } = entry;
  if (!boundedString(view, 128) || !VIEW_ID.test(view)) throw new StudioError("STUDIO_DRAFT_REQUEST");
  if (op === "setListColumns") {
    const columns = entry.columns;
    if (!Array.isArray(columns) || columns.length > 32) throw new StudioError("STUDIO_DRAFT_REQUEST");
    if (!columns.every((column) => boundedString(column, 128) && COLUMN.test(column))) throw new StudioError("STUDIO_DRAFT_REQUEST");
    if (new Set(columns).size !== columns.length) throw new StudioError("STUDIO_DRAFT_REQUEST");
    return { op, view, columns: [...columns] as string[] };
  }
  const open = entry.open;
  if (open !== null && (!boundedString(open, 128) || !VIEW_ID.test(open))) throw new StudioError("STUDIO_DRAFT_REQUEST");
  return { op: "setListOpen", view, open };
}

function parseFormSections(entry: Record<string, unknown>): DraftOperation {
  const view = entry.view;
  const sections = entry.sections;
  const sectionTitles = entry.sectionTitles;
  if (typeof view !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(view) || view.length > 128)
    throw new StudioError("STUDIO_DRAFT_REQUEST");
  // No sections at all returns the form to its default layout: every field in model order.
  if (!Array.isArray(sections) || sections.length > 8) throw new StudioError("STUDIO_DRAFT_REQUEST");
  if (!Array.isArray(sectionTitles) || sectionTitles.length !== sections.length) throw new StudioError("STUDIO_DRAFT_REQUEST");
  const seen = new Set<string>();
  const titles = new Set<string>();
  const parsed: string[][] = [];
  for (const section of sections) {
    if (!Array.isArray(section) || section.length < 1 || section.length > 16) throw new StudioError("STUDIO_DRAFT_REQUEST");
    const names: string[] = [];
    for (const name of section) {
      if (typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || name.length > 64)
        throw new StudioError("STUDIO_DRAFT_REQUEST");
      if (seen.has(name)) throw new StudioError("STUDIO_DRAFT_REQUEST");
      seen.add(name);
      names.push(name);
    }
    parsed.push(names);
  }
  const parsedTitles: string[] = [];
  for (const title of sectionTitles) {
    if (typeof title !== "string" || title.trim().length < 1 || title.length > 64) throw new StudioError("STUDIO_DRAFT_REQUEST");
    if (titles.has(title)) throw new StudioError("STUDIO_DRAFT_REQUEST");
    titles.add(title);
    parsedTitles.push(title);
  }
  return { op: "setFormSections", view, sections: parsed, sectionTitles: parsedTitles };
}

function parseTransition(entry: Record<string, unknown>): DraftOperation {
  const entity = entry.entity;
  const transition = entry.transition;
  const from = entry.from;
  const to = entry.to;
  const roles = entry.roles;
  const when = entry.when;
  if (typeof entity !== "string" || entity.length < 1 || entity.length > 128) throw new StudioError("STUDIO_DRAFT_REQUEST");
  if (typeof transition !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(transition) || transition.length > 64)
    throw new StudioError("STUDIO_DRAFT_REQUEST");
  if (!Array.isArray(from) || from.length < 1 || from.length > 16 || !from.every((item) => typeof item === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(item)))
    throw new StudioError("STUDIO_DRAFT_REQUEST");
  if (typeof to !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(to)) throw new StudioError("STUDIO_DRAFT_REQUEST");
  if (roles !== undefined && roles !== "everyone" && (!Array.isArray(roles) || !roles.every((item) => typeof item === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(item))))
    throw new StudioError("STUDIO_DRAFT_REQUEST");
  if (when !== undefined && (typeof when !== "string" || when.length > 512)) throw new StudioError("STUDIO_DRAFT_REQUEST");
  return { op: "setTransition", entity, transition, from, to, ...(roles ? { roles: roles as string[] | "everyone" } : {}), ...(when ? { when } : {}) };
}

function parseSourceMap(map: unknown, code: "STUDIO_DRAFT_REQUEST" | "STUDIO_SAVE_REQUEST"): Record<string, SourceText> {
  if (typeof map !== "object" || map === null || Array.isArray(map)) throw new StudioError(code);
  const entries = Object.entries(map as Record<string, unknown>);
  if (entries.length < 1) throw new StudioError(code);
  if (entries.length > SOURCE_COUNT) throw new StudioError(code, projectLimit("count").message);
  const sources: Record<string, SourceText> = Object.create(null) as Record<string, SourceText>;
  let total = 0;
  for (const [path, raw] of entries) {
    if (!sourcePath(path) || typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new StudioError(code);
    const source = raw as Record<string, unknown>;
    const { format, text } = source;
    if (format !== "json" && format !== "yaml") throw new StudioError(code);
    if (typeof text !== "string") throw new StudioError(code);
    if (Buffer.byteLength(text) > SOURCE_BYTES) throw new StudioError(code, fileLimit(path).message);
    total += Buffer.byteLength(text);
    if (total > PROJECT_BYTES) throw new StudioError(code, projectLimit("total").message);
    sources[path] = { format, text };
  }
  return sources;
}

/** Read an untrusted save body, bounded by the whole-project budget. */
async function readSaveBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    size += buffer.length;
    if (size > PROJECT_BYTES) {
      request.destroy();
      throw new StudioError("STUDIO_SAVE_REQUEST");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Read an editor-layout body, capped at the sidecar budget rather than the project budget. */
async function readEditorBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    size += buffer.length;
    if (size > EDITOR_BYTES) {
      request.destroy();
      throw new StudioError("STUDIO_EDITOR_REQUEST");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Parse and strictly bound an untrusted editor-layout request. */
function parseEditorRequest(raw: string): EditorSaveRequest {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new StudioError("STUDIO_EDITOR_REQUEST");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new StudioError("STUDIO_EDITOR_REQUEST");
  const candidate = value as Record<string, unknown>;
  if (Object.keys(candidate).some((key) => key !== "expectedRevision" && key !== "positions"))
    throw new StudioError("STUDIO_EDITOR_REQUEST");
  const expectedRevision = candidate.expectedRevision;
  if (typeof expectedRevision !== "string" || expectedRevision.length < 1 || expectedRevision.length > 200)
    throw new StudioError("STUDIO_EDITOR_REQUEST");
  return { expectedRevision, positions: parseEditorPositions(candidate.positions) };
}

/** Parse and strictly bound an untrusted save request into the engine's shape. */
function parseSaveRequest(raw: string): SaveRequest {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new StudioError("STUDIO_SAVE_REQUEST");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new StudioError("STUDIO_SAVE_REQUEST");
  const candidate = value as Record<string, unknown>;
  const expectedRevision = candidate.expectedRevision;
  if (typeof expectedRevision !== "string" || expectedRevision.length < 1 || expectedRevision.length > 200)
    throw new StudioError("STUDIO_SAVE_REQUEST");
  return { expectedRevision, sources: parseSourceMap(candidate.sources, "STUDIO_SAVE_REQUEST") };
}

/** Project a source snapshot plus its inspection into the client bundle shape. */
function assemble(
  snapshot: SourceSnapshot,
  prefix: string,
  result: InspectionResult,
  writable: boolean,
): StudioResponse {
  const diagnostics = [...result.diagnostics];
  const pages: StudioBundle["application"]["pages"] = Object.create(null) as StudioBundle["application"]["pages"];
  const routes: StudioBundle["application"]["routes"] = [];
  for (const screen of result.inspection?.screens ?? []) {
    if (screen.kind === "authored") pages[screen.id] = { mode: "authored", source: screen.source };
    else if (screen.label.length > 0 && screen.label.length <= 128)
      pages[screen.id] = { mode: "recipe", view: screen.label };
    const reserved = [prefix, "/api", "/screens", "/uidl"].some(
      (path) => screen.route === path || screen.route.startsWith(`${path}/`),
    );
    const canonical =
      /^(?:\/|\/(?:[A-Za-z0-9_-]+|:[A-Za-z][A-Za-z0-9_]*)(?:\/(?:[A-Za-z0-9_-]+|:[A-Za-z][A-Za-z0-9_]*))*)$/.test(
        screen.route,
      );
    if (pages[screen.id] && canonical && !reserved && !routes.some((route) => route.path === screen.route)) {
      routes.push({ id: `route-${screen.id}`, path: screen.route, page: screen.id, access: "session" });
    } else if (screen.kind !== "authored") {
      diagnostics.push({
        severity: "warning",
        code: "STUDIO_ROUTE_UNSUPPORTED",
        source: screen.source,
        path: screen.pointer,
        message: "This derived route is not installed by the read-only Studio host. Inspect its source.",
      });
    }
  }
  return {
    bundle: {
      kind: "kerangka.studio.source",
      version: "0.1",
      revision: snapshot.revision,
      entry: snapshot.entry,
      sources: snapshot.sources,
      application: { pages, routes, preview: { profile: "read", data: "synthetic" } },
    },
    excluded: snapshot.excluded,
    writable,
    ...result,
    diagnostics: diagnostics.slice(0, 100),
  };
}

function dedupeDiagnostics(diagnostics: StudioResponse["diagnostics"]): StudioResponse["diagnostics"] {
  const seen = new Set<string>();
  return diagnostics.filter((item) => {
    const key = `${item.severity}|${item.code}|${item.source}|${item.path ?? ""}|${item.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export async function startStudio(options: StudioOptions): Promise<StudioHost> {
  const catalog = loadEditorCatalog();
  const project = await openProject(options.target);
  const token = options.token ?? randomBytes(32).toString("base64url");
  if (token.length < 32 || token.length > 128) throw new StudioError("STUDIO_FORBIDDEN");
  const prefix = options.prefix ?? "/studio";
  if (!/^\/[a-z][a-z0-9-]{0,47}$/.test(prefix) || ["/api", "/screens", "/uidl"].includes(prefix))
    throw new StudioError("STUDIO_FORBIDDEN");
  let origin = "";
  let cached: { revision: string; result: InspectionResult } | undefined;
  let pending: Promise<StudioResponse> | undefined;
  const writable = options.writable === true;
  const load = (): Promise<StudioResponse> => {
    // Coalesce refreshes instead of running multiple untrusted jobs for one project.
    pending ??= (async (): Promise<StudioResponse> => {
      const snapshot = await project.read();
      const result = cached?.revision === snapshot.revision ? cached.result : await inspectProject(snapshot);
      cached = { revision: snapshot.revision, result };
      return assemble(snapshot, prefix, result, writable);
    })().finally(() => {
      pending = undefined;
    });
    return pending;
  };
  const handleDraft = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const draftRequest = parseDraftRequest(await readSourcesBody(request, projectLimit("request")));
    const snapshot = await project.read();
    if (draftRequest.expectedRevision !== snapshot.revision) {
      json(response, 409, {
        code: "STUDIO_REVISION_CONFLICT",
        message: "The draft changed since it was opened. Refresh and retry.",
        revision: snapshot.revision,
      });
      return;
    }
    // A draft never touches disk; the compiler check runs once, in the inspection job.
    const overlaid = overlaySources(snapshot.sources, draftRequest.sources);
    const base: SourceSnapshot = {
      entry: snapshot.entry,
      revision: snapshot.revision,
      sources: overlaid,
      excluded: snapshot.excluded,
    };
    const draft = draftRequest.operations.length
      ? applyDraftOperations(base, { expectedRevision: snapshot.revision, operations: draftRequest.operations }, { validate: () => [], catalog })
      : {
          revision: sourceRevision(overlaid),
          sources: overlaid,
          applied: changedSources(snapshot.sources, overlaid).map((path) => `setSource ${path}`),
          diagnostics: [],
        };
    const edited: SourceSnapshot = {
      entry: snapshot.entry,
      revision: draft.revision,
      sources: draft.sources,
      excluded: snapshot.excluded,
    };
    const assembled = assemble(edited, prefix, await inspectProject(edited), writable);
    json(response, 200, {
      ...assembled,
      applied: draft.applied,
      diagnostics: dedupeDiagnostics([...draft.diagnostics, ...assembled.diagnostics]).slice(0, 100),
    });
  };
  const handleSave = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const saveRequest = parseSaveRequest(await readSaveBody(request));
    const outcome = await saveSources(project, saveRequest);
    if (outcome.status === "conflict") {
      // Ship only the paths the operator tried to change, so both versions are recoverable
      // without returning the whole project.
      const sources: Record<string, SourceText> = Object.create(null) as Record<string, SourceText>;
      for (const path of Object.keys(saveRequest.sources)) {
        const source = outcome.snapshot.sources[path];
        if (source) sources[path] = source;
      }
      json(response, 409, {
        code: "STUDIO_REVISION_CONFLICT",
        message: "The model changed on disk since this draft was opened. Both versions are still available.",
        revision: outcome.snapshot.revision,
        sources,
      });
      return;
    }
    if (outcome.status === "invalid") {
      json(response, 422, {
        code: "STUDIO_SAVE_INVALID",
        message: "The edited model does not compile; nothing was written.",
        revision: outcome.snapshot.revision,
        diagnostics: outcome.diagnostics.slice(0, 100),
      });
      return;
    }
    const result = await inspectProject(outcome.snapshot);
    json(response, 200, {
      ...assemble(outcome.snapshot, prefix, result, writable),
      revision: outcome.snapshot.revision,
      saved: outcome.saved,
    });
  };
  const server = createServer(
    { maxHeaderSize: 8192, requestTimeout: 5000, headersTimeout: 5000 },
    (request, response) => {
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("X-Content-Type-Options", "nosniff");
      response.setHeader("Referrer-Policy", "no-referrer");
      response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
      response.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
      void (async () => {
        const hostCount = request.rawHeaders.filter((name, i) => i % 2 === 0 && name.toLowerCase() === "host").length;
        if (hostCount !== 1 || request.headers.host !== origin.slice(7)) throw new StudioError("STUDIO_FORBIDDEN");
        if (await serveAsset(request, response, prefix, origin)) return;
        if (request.headers.origin !== undefined && request.headers.origin !== origin)
          throw new StudioError("STUDIO_FORBIDDEN");
        if (request.headers["sec-fetch-site"] === "cross-site") throw new StudioError("STUDIO_FORBIDDEN");
        const authorization = request.headers.authorization ?? "";
        const supplied = Buffer.from(authorization.startsWith("Bearer ") ? authorization.slice(7) : "");
        const expected = Buffer.from(token);
        if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
          throw new StudioError("STUDIO_FORBIDDEN");
        if (request.url === `${prefix}/api/draft`) {
          if (request.method !== "POST") {
            response.setHeader("Allow", "POST");
            response.setHeader("Connection", "close");
            json(response, 405, { code: "STUDIO_READ_ONLY", message: "Studio accepts POST for drafts only." });
            return;
          }
          const contentType = request.headers["content-type"] ?? "";
          if (!contentType.startsWith("application/json")) throw new StudioError("STUDIO_DRAFT_REQUEST");
          await handleDraft(request, response);
          return;
        }
        if (request.url === `${prefix}/api/export`) {
          if (request.method !== "GET") {
            response.setHeader("Allow", "GET");
            response.setHeader("Connection", "close");
            json(response, 405, { code: "STUDIO_READ_ONLY", message: "Studio accepts GET for export only." });
            return;
          }
          const snapshot = await project.read();
          json(response, 200, exportBundle(snapshot));
          return;
        }
        if (request.url === `${prefix}/api/import`) {
          if (request.method !== "POST") {
            response.setHeader("Allow", "POST");
            response.setHeader("Connection", "close");
            json(response, 405, { code: "STUDIO_READ_ONLY", message: "Studio accepts POST for import only." });
            return;
          }
          const body = await readSourcesBody(request, new StudioError("STUDIO_IMPORT_LIMIT"));
          let value: unknown;
          try { value = JSON.parse(body); } catch { value = undefined; }
          const imported = parseImportedBundle(value);
          json(response, 200, { entry: imported.entry, sources: imported.sources, imported: true });
          return;
        }
        if (request.url === `${prefix}/api/scenario`) {
          if (request.method !== "POST") {
            response.setHeader("Allow", "POST");
            response.setHeader("Connection", "close");
            json(response, 405, { code: "STUDIO_READ_ONLY", message: "Studio accepts POST for scenarios only." });
            return;
          }
          const contentType = request.headers["content-type"] ?? "";
          if (!contentType.startsWith("application/json")) throw new StudioError("STUDIO_DRAFT_REQUEST");
          const raw = await readScenarioBody(request);
          let value: unknown;
          try { value = JSON.parse(raw); } catch { throw new StudioError("STUDIO_DRAFT_REQUEST"); }
          if (typeof value !== "object" || value === null || Array.isArray(value)) throw new StudioError("STUDIO_DRAFT_REQUEST");
          const candidate = value as Record<string, unknown>;
          const source = candidate.source;
          const entity = candidate.entity;
          const operation = candidate.operation;
          const record = candidate.record;
          if (typeof source !== "string" || source.length < 1 || source.length > 512 * 1024) throw new StudioError("STUDIO_DRAFT_REQUEST");
          if (typeof entity !== "string" || entity.length < 1 || entity.length > 128) throw new StudioError("STUDIO_DRAFT_REQUEST");
          if (typeof operation !== "string" || operation.length < 1 || operation.length > 128) throw new StudioError("STUDIO_DRAFT_REQUEST");
          if (typeof record !== "object" || record === null || Array.isArray(record)) throw new StudioError("STUDIO_DRAFT_REQUEST");
          const actor = candidate.actor;
          if (actor !== undefined && (typeof actor !== "object" || actor === null || Array.isArray(actor))) throw new StudioError("STUDIO_DRAFT_REQUEST");
          const now = candidate.now;
          if (now !== undefined && typeof now !== "string") throw new StudioError("STUDIO_DRAFT_REQUEST");
          json(response, 200, runScenario(source, entity, operation, record as Record<string, unknown>, actor as Record<string, unknown> | undefined, now as string | undefined));
          return;
        }
        if (request.url === `${prefix}/api/save`) {
          if (request.method !== "POST") {
            response.setHeader("Allow", "POST");
            response.setHeader("Connection", "close");
            json(response, 405, { code: "STUDIO_READ_ONLY", message: "Studio accepts POST for saves only." });
            return;
          }
          if (options.writable !== true) {
            json(response, 501, {
              code: "STUDIO_SAVE_UNAVAILABLE",
              message: "Saving is not enabled for this Studio session.",
            });
            return;
          }
          const contentType = request.headers["content-type"] ?? "";
          if (!contentType.startsWith("application/json")) throw new StudioError("STUDIO_SAVE_REQUEST");
          await handleSave(request, response);
          return;
        }
        if (request.url === `${prefix}/api/editor`) {
          if (request.method === "GET") {
            json(response, 200, await readEditorState(project.root));
            return;
          }
          if (request.method !== "POST") {
            response.setHeader("Allow", "GET, POST");
            response.setHeader("Connection", "close");
            json(response, 405, {
              code: "STUDIO_READ_ONLY",
              message: "Studio accepts GET or POST for editor layout only.",
            });
            return;
          }
          if (options.writable !== true) {
            json(response, 501, {
              code: "STUDIO_SAVE_UNAVAILABLE",
              message: "Saving is not enabled for this Studio session.",
            });
            return;
          }
          const contentType = request.headers["content-type"] ?? "";
          if (!contentType.startsWith("application/json")) throw new StudioError("STUDIO_EDITOR_REQUEST");
          const editorRequest = parseEditorRequest(await readEditorBody(request));
          const outcome = await saveEditorState(project.root, editorRequest);
          if (outcome.status === "conflict") {
            json(response, 409, {
              code: "STUDIO_EDITOR_CONFLICT",
              message: "The canvas layout changed since it was opened. Refresh and retry.",
              revision: outcome.state.revision,
              positions: outcome.state.positions,
            });
            return;
          }
          json(response, 200, outcome.state);
          return;
        }
        if (request.url !== `${prefix}/api/project`) throw new StudioError("STUDIO_NOT_FOUND");
        if (request.method !== "GET") {
          response.setHeader("Allow", "GET");
          response.setHeader("Connection", "close");
          json(response, 405, { code: "STUDIO_READ_ONLY", message: "Studio accepts read-only requests only." });
          return;
        }
        json(response, 200, await load());
      })().catch((error: unknown) => {
        const safe = error instanceof StudioError ? error : new StudioError("STUDIO_PROJECT_UNAVAILABLE");
        const status = safe.code === "STUDIO_FORBIDDEN" ? 403 : safe.code === "STUDIO_NOT_FOUND" ? 404 : 422;
        if (!response.headersSent) json(response, status, { code: safe.code, message: safe.message });
        else response.destroy();
      });
    },
  );
  server.maxConnections = 16;
  server.on("clientError", (_error, socket) => {
    socket.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 8080, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new StudioError("STUDIO_PROJECT_UNAVAILABLE");
  origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    token,
    url: `${origin}${prefix}/#token=${encodeURIComponent(token)}`,
    async close() {
      if (!server.listening) return;
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    },
  };
}
