/**
 * StudioStoragePort contract for multi-user, tenant-scoped Studio drafts, revisions,
 * and editor layouts (M1-K11a, Sync Contract 4).
 *
 * Replaces loopback disk writes (`.kerangka-studio-editor.json`) with compare-and-swap
 * persistence guarded by a validated workforce ActorContext. Zero Node imports.
 *
 * License: Apache-2.0
 */

import { ActorContextError, assertActorSurface, type ActorContext } from "./actor-context.js";

export const STUDIO_READ_PERMISSION = "studio:read";
export const STUDIO_WRITE_PERMISSION = "studio:write";
export const STUDIO_MAX_POSITIONS = 2000;
const STUDIO_COORDINATE_LIMIT = 1_000_000;
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface StudioProjectScope {
  readonly orgId: string;
  readonly workspaceId: string;
  readonly projectId: string;
}

export interface StudioSourceText {
  readonly format: "json" | "yaml";
  readonly text: string;
}

export interface StudioEditorPosition {
  readonly x: number;
  readonly y: number;
}

export interface StudioDraftRecord {
  readonly scope: StudioProjectScope;
  readonly draftId: string;
  readonly baseRevision: string | null;
  readonly sources: Record<string, StudioSourceText>;
  readonly updatedBy: string;
  readonly updatedAt: string;
}

export interface StudioRevisionSummary {
  readonly scope: StudioProjectScope;
  readonly revision: string;
  readonly parentRevision: string | null;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly note?: string;
}

export interface StudioRevisionRecord extends StudioRevisionSummary {
  readonly sources: Record<string, StudioSourceText>;
}

export interface StudioEditorLayoutRecord {
  readonly scope: StudioProjectScope;
  readonly revision: string;
  readonly positions: Record<string, StudioEditorPosition>;
  readonly updatedBy: string;
  readonly updatedAt: string;
}

export type StudioCasResult<T> =
  | { readonly status: "saved"; readonly record: T }
  | {
      readonly status: "conflict";
      readonly code: "VERSION_CONFLICT";
      readonly expectedRevision: string | null;
      readonly currentRevision: string | null;
    };

export interface StudioReadDraftInput {
  readonly actor: ActorContext;
  readonly scope: StudioProjectScope;
  readonly draftId: string;
}

export interface StudioSaveDraftInput {
  readonly actor: ActorContext;
  readonly scope: StudioProjectScope;
  readonly draftId: string;
  readonly baseRevision: string | null;
  readonly sources: Record<string, StudioSourceText>;
}

export interface StudioListRevisionsInput {
  readonly actor: ActorContext;
  readonly scope: StudioProjectScope;
  readonly limit?: number;
}

export interface StudioReadRevisionInput {
  readonly actor: ActorContext;
  readonly scope: StudioProjectScope;
  readonly revision: string;
}

export interface StudioSaveRevisionInput {
  readonly actor: ActorContext;
  readonly scope: StudioProjectScope;
  readonly expectedRevision: string | null;
  readonly newRevision: string;
  readonly sources: Record<string, StudioSourceText>;
  readonly note?: string;
}

export interface StudioReadLayoutInput {
  readonly actor: ActorContext;
  readonly scope: StudioProjectScope;
}

export interface StudioSaveLayoutInput {
  readonly actor: ActorContext;
  readonly scope: StudioProjectScope;
  readonly expectedRevision: string | null;
  readonly newRevision: string;
  readonly positions: Record<string, StudioEditorPosition>;
}

export interface StudioStoragePort {
  readDraft(input: StudioReadDraftInput): Promise<StudioDraftRecord | null>;
  saveDraft(input: StudioSaveDraftInput): Promise<StudioDraftRecord>;
  listRevisions(input: StudioListRevisionsInput): Promise<StudioRevisionSummary[]>;
  readRevision(input: StudioReadRevisionInput): Promise<StudioRevisionRecord | null>;
  saveRevision(input: StudioSaveRevisionInput): Promise<StudioCasResult<StudioRevisionRecord>>;
  readEditorLayout(input: StudioReadLayoutInput): Promise<StudioEditorLayoutRecord | null>;
  saveEditorLayout(input: StudioSaveLayoutInput): Promise<StudioCasResult<StudioEditorLayoutRecord>>;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function hasPermission(permissions: readonly string[], mode: "read" | "write"): boolean {
  if (permissions.includes("*") || permissions.includes("studio:*")) return true;
  if (mode === "write") return permissions.includes(STUDIO_WRITE_PERMISSION);
  return permissions.includes(STUDIO_READ_PERMISSION) || permissions.includes(STUDIO_WRITE_PERMISSION);
}

/** Validates a non-empty tenant+project scope or fails closed with TENANT_REQUIRED. */
export function validateStudioScope(scope: StudioProjectScope | undefined): StudioProjectScope {
  if (!scope || !isNonEmptyString(scope.orgId) || !isNonEmptyString(scope.workspaceId) || !isNonEmptyString(scope.projectId)) {
    throw new ActorContextError("TENANT_REQUIRED", "Studio scope requires non-empty orgId, workspaceId, and projectId.");
  }
  return {
    orgId: scope.orgId.trim(),
    workspaceId: scope.workspaceId.trim(),
    projectId: scope.projectId.trim(),
  };
}

/**
 * Enforces workforce surface, exact orgId/workspaceId match, and explicit Studio permission.
 * Fails closed on missing actor, cross-tenant scope, portal/anonymous actors, or missing grant.
 */
export function assertStudioAccess(
  actor: ActorContext | undefined,
  scope: StudioProjectScope | undefined,
  mode: "read" | "write",
): { actor: ActorContext; scope: StudioProjectScope } {
  const validScope = validateStudioScope(scope);
  const validActor = assertActorSurface(actor as ActorContext, "workforce");
  if (validActor.orgId !== validScope.orgId || validActor.workspaceId !== validScope.workspaceId) {
    throw new ActorContextError("TENANT_REQUIRED", "Actor scope does not match the requested Studio project.");
  }
  if (!hasPermission(validActor.permissions, mode)) {
    const needed = mode === "write" ? STUDIO_WRITE_PERMISSION : STUDIO_READ_PERMISSION;
    throw new ActorContextError("PERMISSION_DENIED", `Actor lacks required permission '${needed}'.`, "permissions");
  }
  return { actor: validActor, scope: validScope };
}

/** Validates a source identifier (non-empty, non-reserved). */
export function assertStudioToken(value: unknown, field: string): string {
  if (!isNonEmptyString(value) || value.length > 256 || RESERVED_KEYS.has(value)) {
    throw new ActorContextError("VALIDATION_FAILED", `Studio field '${field}' must be a non-empty string.`, field);
  }
  return value.trim();
}

/** Validates a map of Studio source texts. */
export function validateStudioSources(sources: Record<string, StudioSourceText>): Record<string, StudioSourceText> {
  if (sources === null || typeof sources !== "object" || Array.isArray(sources)) {
    throw new ActorContextError("VALIDATION_FAILED", "Studio sources must be a non-null object.", "sources");
  }
  const normalized: Record<string, StudioSourceText> = {};
  for (const [path, source] of Object.entries(sources)) {
    if (!isNonEmptyString(path) || path.length > 240 || RESERVED_KEYS.has(path)) {
      throw new ActorContextError("VALIDATION_FAILED", `Invalid Studio source path '${path}'.`, "sources");
    }
    if (!source || (source.format !== "json" && source.format !== "yaml") || typeof source.text !== "string") {
      throw new ActorContextError("VALIDATION_FAILED", `Invalid Studio source entry for '${path}'.`, "sources");
    }
    normalized[path] = { format: source.format, text: source.text };
  }
  return normalized;
}

/** Validates an editor canvas layout position map (bounded coordinates, no prototype keys). */
export function validateStudioPositions(
  positions: Record<string, StudioEditorPosition>,
): Record<string, StudioEditorPosition> {
  if (positions === null || typeof positions !== "object" || Array.isArray(positions)) {
    throw new ActorContextError("VALIDATION_FAILED", "Editor positions must be a non-null object.", "positions");
  }
  const entries = Object.entries(positions);
  if (entries.length > STUDIO_MAX_POSITIONS) {
    throw new ActorContextError("VALIDATION_FAILED", `Editor layout exceeds ${STUDIO_MAX_POSITIONS} positions.`, "positions");
  }
  const normalized: Record<string, StudioEditorPosition> = {};
  for (const [key, pos] of entries) {
    assertStudioToken(key, "positions");
    const validCoord = (n: unknown): n is number =>
      typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= STUDIO_COORDINATE_LIMIT;
    if (!pos || !validCoord(pos.x) || !validCoord(pos.y)) {
      throw new ActorContextError("VALIDATION_FAILED", `Invalid editor coordinates for '${key}'.`, "positions");
    }
    normalized[key] = { x: pos.x, y: pos.y };
  }
  return normalized;
}
