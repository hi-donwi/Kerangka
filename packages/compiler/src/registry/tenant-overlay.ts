/**
 * What one tenant adds to a model that all tenants share (ADR-0031): a title, descriptions and
 * optional fields. An overlay is data. It never holds a role, a rule, an action or a filter, and
 * its result is served only where every difference from the shared model is known to be safe.
 * License: Apache-2.0
 */

import { parseModelText } from "../parse-document.js";
import { normalizeField } from "../shorthand.js";
import type { CompilerDiagnostic, RawKerangkaDocument } from "../types.js";
import { isRecord, own } from "./gates.js";
import { evaluatePublication } from "./publish.js";
import type { CompiledModel, ImpactFinding, ModelSubmission } from "./types.js";
import { validateModel, type ValidateModelOptions } from "./validate.js";

/** Every field of a tenant starts so, and no field of a shared model may, so that the two never meet. */
export const TENANT_FIELD_PREFIX = "x_";
export const MAX_TENANT_FIELDS = 50;

export interface TenantEntityOverlay {
  /** New texts for fields that the shared model has. */
  descriptions?: Record<string, string>;
  /** New optional fields, such as `{ "x_color": "enum(red, blue)" }`. */
  fields?: Record<string, string | { type: string; description?: string }>;
}

export interface TenantOverlay {
  /** `identity.key` of the shared model that the overlay was written for. */
  base: string;
  title?: string;
  entities?: Record<string, TenantEntityOverlay>;
}

export interface TenantOverlayRequest extends ValidateModelOptions {
  /** The shared model, as its author submitted it. */
  base: ModelSubmission;
  /** Untrusted. */
  overlay: unknown;
}

export interface TenantOverlayDecision {
  ok: boolean;
  /** `identity.key` of the shared model, where that is valid. */
  base: string | null;
  /** What the tenant is served. Present only where `ok`. */
  model?: CompiledModel;
  findings: ImpactFinding[];
  diagnostics: CompilerDiagnostic[];
}

const FIELD_NAME = new RegExp(`^${TENANT_FIELD_PREFIX}[a-z][a-z0-9_]{0,47}$`);
type Declared = Record<string, unknown>;

class OverlayError extends Error {
  constructor(readonly path: string, message: string) {
    super(message);
  }
}

function refuse(path: string, message: string): never {
  throw new OverlayError(path, message);
}

/** The value at a path as a map that holds nothing but the keys it may have. */
function mapAt(value: unknown, path: string, keys?: readonly string[]): Declared {
  if (value === undefined) return {};
  if (!isRecord(value)) return refuse(path, "Expected an object.");
  const unknown = keys && Object.keys(value).find((key) => !keys.includes(key));
  return unknown === undefined ? value : refuse(path ? `${path}.${unknown}` : unknown, "An overlay cannot change this.");
}

function textAt(value: unknown, path: string): string {
  return typeof value === "string" && value.trim() !== "" ? value : refuse(path, "Expected a text.");
}

/** A field in its long form, so that a description can stand beside a shorthand. */
const longForm = (field: unknown): Declared => (typeof field === "string" ? { ...normalizeField(field) } : { ...(field as object) });

function describe(fields: Declared, texts: unknown, path: string): Declared {
  const described = Object.entries(mapAt(texts, path)).map(([name, text]) => {
    const field = own(fields, name) ?? refuse(`${path}.${name}`, "The shared model has no such field.");
    return [name, { ...longForm(field), description: textAt(text, `${path}.${name}`) }];
  });
  return { ...fields, ...Object.fromEntries(described) };
}

function addFields(fields: Declared, added: unknown, path: string): Declared {
  const declared = Object.entries(mapAt(added, path));
  if (declared.length > MAX_TENANT_FIELDS) refuse(path, `An entity takes at most ${MAX_TENANT_FIELDS} fields of a tenant.`);
  const entries = declared.map(([name, field]) => {
    const at = `${path}.${name}`;
    if (!FIELD_NAME.test(name)) refuse(at, `The name of a tenant's field starts with '${TENANT_FIELD_PREFIX}'.`);
    if (typeof field === "string") return [name, field];
    const { type, description } = mapAt(field, at, ["type", "description"]);
    const text = description === undefined ? {} : { description: textAt(description, `${at}.description`) };
    return [name, { ...longForm(textAt(type, `${at}.type`)), ...text }];
  });
  return { ...fields, ...Object.fromEntries(entries) };
}

function overlayEntity(entity: unknown, overlay: unknown, path: string): Declared {
  if (!isRecord(entity)) return refuse(path, "The shared model has no such entity.");
  const { descriptions, fields } = mapAt(overlay, path, ["descriptions", "fields"]);
  const shared = isRecord(entity.fields) ? entity.fields : {};
  const taken = Object.keys(shared).find((name) => name.startsWith(TENANT_FIELD_PREFIX));
  if (taken) refuse(`${path}.fields.${taken}`, `The shared model uses the prefix '${TENANT_FIELD_PREFIX}'.`);
  return { ...entity, fields: addFields(describe(shared, descriptions, `${path}.descriptions`), fields, `${path}.fields`) };
}

function merge(document: RawKerangkaDocument, baseKey: string, overlay: unknown): Declared {
  const { base, title, entities } = mapAt(overlay ?? refuse("", "Expected an object."), "", ["base", "title", "entities"]);
  if (base !== baseKey) refuse("base", "The overlay was written for another version of the shared model.");
  const shared = mapAt(document.entities, "entities");
  const changed = Object.entries(mapAt(entities, "entities"))
    .map(([name, entity]) => [name, overlayEntity(own(shared, name), entity, `entities.${name}`)]);
  const meta = title === undefined ? document.meta : { ...document.meta, title: textAt(title, "title") };
  return { ...document, ...(meta ? { meta } : {}), entities: { ...shared, ...Object.fromEntries(changed) } };
}

/**
 * Decides whether a tenant may be served the shared model with its overlay. Nobody can approve a
 * difference that is not safe. When the shared model changes, the host evaluates each overlay
 * again with the new `base` before that tenant moves.
 */
export function evaluateTenantOverlay(request: TenantOverlayRequest): TenantOverlayDecision {
  const { maxBytes } = request;
  const shared = validateModel(request.base, { maxBytes });
  const { model: published } = shared;
  if (!published) return { ok: false, base: null, findings: [], diagnostics: shared.diagnostics };
  const base = published.identity.key;
  try {
    const document = typeof request.base === "string" ? parseModelText(request.base) : request.base;
    const model = merge(document as RawKerangkaDocument, base, request.overlay);
    const { candidate, findings, diagnostics, status } = evaluatePublication({ model, published, maxBytes });
    const ok = status === "unchanged" || (status === "safe" && findings.every((one) => one.level === "safe"));
    return { ok, base, ...(ok && candidate ? { model: candidate } : {}), findings, diagnostics };
  } catch (error) {
    const path = error instanceof OverlayError ? error.path : "";
    const message = `The overlay is refused: ${(error as Error).message}`;
    return { ok: false, base, findings: [], diagnostics: [{ severity: "error", code: "SCHEMA_INVALID", message, path }] };
  }
}
