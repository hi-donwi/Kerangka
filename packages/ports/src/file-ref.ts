/**
 * Tenant-scoped file/list<file> reference contract and fail-closed quarantine gate (M2-K06).
 * Zero Node imports; safe for Cloudflare Workers and browser bundles.
 * License: Apache-2.0
 */

import { ActorContextError, assertActorSurface, validateActorContext, type ActorContext, type ActorSurface } from "./actor-context.js";

export const FILE_QUARANTINE_STATUSES = ["pending_scan", "quarantined", "clean", "rejected"] as const;
export type FileQuarantineStatus = (typeof FILE_QUARANTINE_STATUSES)[number];
export const FILE_VISIBILITIES = ["private", "public"] as const;
export type FileVisibility = (typeof FILE_VISIBILITIES)[number];
export type FileAccessSurface = ActorSurface | "public";

export interface FileRef {
  readonly id: string;
  readonly orgId: string;
  readonly workspaceId: string;
  readonly objectKey: string;
  readonly filename: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly quarantineStatus: FileQuarantineStatus;
  readonly visibility: FileVisibility;
  readonly uploadedAt: string;
  readonly scannedAt?: string;
  readonly createdBy: string;
}

export interface FileRefListOptions {
  readonly maxItems?: number;
  readonly maxTotalBytes?: number;
  readonly allowedContentTypes?: readonly string[];
}

export interface FileAccessOptions {
  readonly surface: FileAccessSurface;
}

/**
 * Request-scoped verifier for model fields that hold FilesPort object IDs. It returns true only
 * when the current actor may use the canonical, clean FileRef; false does not reveal why access failed.
 */
export interface FileRefVerifier {
  verifyFileRef(id: string): boolean;
}

const QUARANTINE_SET: ReadonlySet<string> = new Set(FILE_QUARANTINE_STATUSES);
const VISIBILITY_SET: ReadonlySet<string> = new Set(FILE_VISIBILITIES);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const ENCODED_TRAVERSAL_RE = /%2e|%2f|%5c/i;
const SHA256_RE = /^[0-9a-fA-F]{64}$/;
const MEDIA_TYPE_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;
const MAX_OBJECT_KEY_LEN = 1024;
const MAX_FILENAME_LEN = 255;

function fail(code: "VALIDATION_FAILED" | "TENANT_REQUIRED" | "PERMISSION_DENIED", message: string, field?: string): never {
  throw new ActorContextError(code, message, field);
}

function assertCleanText(value: unknown, field: string, code: "VALIDATION_FAILED" | "TENANT_REQUIRED" = "VALIDATION_FAILED"): string {
  if (typeof value !== "string" || value.trim().length === 0) fail(code, `FileRef field '${field}' must be a non-empty string.`, field);
  const trimmed = value.trim();
  if (CONTROL_CHAR_RE.test(trimmed)) fail(code, `FileRef field '${field}' contains disallowed control characters.`, field);
  return trimmed;
}

function assertTenantSegment(value: unknown, field: "orgId" | "workspaceId"): string {
  const segment = assertCleanText(value, field, "TENANT_REQUIRED");
  const bad = segment.includes("/") || segment.includes("\\") || segment === "." || segment === ".." || ENCODED_TRAVERSAL_RE.test(segment);
  if (bad) fail("TENANT_REQUIRED", `FileRef field '${field}' contains invalid path characters.`, field);
  return segment;
}

function assertObjectKey(value: unknown): string {
  const key = assertCleanText(value, "objectKey");
  if (key.length > MAX_OBJECT_KEY_LEN || key.startsWith("/") || key.includes("\\") || ENCODED_TRAVERSAL_RE.test(key)) {
    fail("VALIDATION_FAILED", "FileRef field 'objectKey' is not a safe relative object key.", "objectKey");
  }
  if (key.split("/").some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
    fail("VALIDATION_FAILED", "FileRef field 'objectKey' must not contain empty or traversal segments.", "objectKey");
  }
  return key;
}

function assertFilename(value: unknown): string {
  const name = assertCleanText(value, "filename");
  if (name.length > MAX_FILENAME_LEN || name.includes("/") || name.includes("\\") || name === "." || name === "..") {
    fail("VALIDATION_FAILED", "FileRef field 'filename' must be a single safe file name.", "filename");
  }
  return name;
}

function baseMediaType(value: string): string {
  return value.split(";", 1)[0]!.trim().toLowerCase();
}

function assertContentType(value: unknown): string {
  const base = baseMediaType(assertCleanText(value, "contentType"));
  if (!MEDIA_TYPE_RE.test(base)) fail("VALIDATION_FAILED", "FileRef field 'contentType' must be a valid MIME media type.", "contentType");
  return base;
}

function assertIsoTimestamp(value: unknown, field: "uploadedAt" | "scannedAt"): string {
  const raw = assertCleanText(value, field);
  if (Number.isNaN(Date.parse(raw))) fail("VALIDATION_FAILED", `FileRef field '${field}' must be a valid ISO timestamp.`, field);
  return raw;
}

/** Validates an untrusted FileRef record fail-closed and returns a frozen copy. */
export function validateFileRef(input: unknown): FileRef {
  if (input === null || typeof input !== "object" || Array.isArray(input)) fail("VALIDATION_FAILED", "FileRef must be a non-null object.");
  const rec = input as Record<string, unknown>;
  const sizeBytes = rec.sizeBytes;
  if (typeof sizeBytes !== "number" || !Number.isInteger(sizeBytes) || sizeBytes < 0) {
    fail("VALIDATION_FAILED", "FileRef field 'sizeBytes' must be a non-negative integer.", "sizeBytes");
  }
  const sha256 = assertCleanText(rec.sha256, "sha256");
  if (!SHA256_RE.test(sha256)) fail("VALIDATION_FAILED", "FileRef field 'sha256' must be a 64-character hexadecimal string.", "sha256");
  if (typeof rec.quarantineStatus !== "string" || !QUARANTINE_SET.has(rec.quarantineStatus)) {
    fail("VALIDATION_FAILED", `FileRef field 'quarantineStatus' must be one of: ${FILE_QUARANTINE_STATUSES.join(", ")}.`, "quarantineStatus");
  }
  if (typeof rec.visibility !== "string" || !VISIBILITY_SET.has(rec.visibility)) {
    fail("VALIDATION_FAILED", `FileRef field 'visibility' must be one of: ${FILE_VISIBILITIES.join(", ")}.`, "visibility");
  }
  const scannedAt = rec.scannedAt !== undefined ? assertIsoTimestamp(rec.scannedAt, "scannedAt") : undefined;
  return Object.freeze({
    id: assertCleanText(rec.id, "id"),
    orgId: assertTenantSegment(rec.orgId, "orgId"),
    workspaceId: assertTenantSegment(rec.workspaceId, "workspaceId"),
    objectKey: assertObjectKey(rec.objectKey),
    filename: assertFilename(rec.filename),
    contentType: assertContentType(rec.contentType),
    sizeBytes,
    sha256: sha256.toLowerCase(),
    quarantineStatus: rec.quarantineStatus as FileQuarantineStatus,
    visibility: rec.visibility as FileVisibility,
    uploadedAt: assertIsoTimestamp(rec.uploadedAt, "uploadedAt"),
    ...(scannedAt !== undefined ? { scannedAt } : {}),
    createdBy: assertCleanText(rec.createdBy, "createdBy"),
  });
}

function assertListConstraints(refs: readonly FileRef[], options: FileRefListOptions): void {
  const allowed = options.allowedContentTypes ? new Set(options.allowedContentTypes.map(baseMediaType)) : undefined;
  const seenIds = new Set<string>();
  const scope = refs[0];
  let totalBytes = 0;
  for (const ref of refs) {
    if (seenIds.has(ref.id)) fail("VALIDATION_FAILED", `Duplicate FileRef id '${ref.id}'.`, "id");
    seenIds.add(ref.id);
    if (scope && (ref.orgId !== scope.orgId || ref.workspaceId !== scope.workspaceId)) {
      fail("TENANT_REQUIRED", "All items in a FileRef list must share the same orgId and workspaceId.");
    }
    if (allowed && !allowed.has(ref.contentType)) fail("VALIDATION_FAILED", `FileRef content type '${ref.contentType}' is not allowed.`, "contentType");
    totalBytes += ref.sizeBytes;
  }
  if (options.maxTotalBytes !== undefined && totalBytes > options.maxTotalBytes) {
    fail("VALIDATION_FAILED", `FileRef list exceeds maxTotalBytes (${options.maxTotalBytes}).`, "sizeBytes");
  }
}

/** Validates a list<file> value against item count, total size, content type, and tenant uniformity. */
export function validateFileRefList(input: unknown, options: FileRefListOptions = {}): readonly FileRef[] {
  if (!Array.isArray(input)) fail("VALIDATION_FAILED", "FileRef list must be an array.");
  if (options.maxItems !== undefined && input.length > options.maxItems) fail("VALIDATION_FAILED", `FileRef list exceeds maxItems (${options.maxItems}).`);
  const refs = input.map((item) => validateFileRef(item));
  assertListConstraints(refs, options);
  return Object.freeze(refs);
}

/**
 * Fail-closed quarantine and visibility gate for file access/downloads.
 * Blocks pending_scan, quarantined, and rejected files on every surface.
 * Public/anonymous access additionally requires visibility === "public".
 */
export function assertFileRefAccessible(ref: FileRef, actor: ActorContext, options: FileAccessOptions): FileRef {
  const validRef = validateFileRef(ref);
  const surface = options?.surface;
  if (surface !== "workforce" && surface !== "portal" && surface !== "public") {
    fail("PERMISSION_DENIED", `Unknown file access surface '${String(surface)}'.`, "surface");
  }
  const targetSurface: ActorSurface = surface === "workforce" ? "workforce" : "portal";
  const validActor = assertActorSurface(validateActorContext(actor), targetSurface);
  if (validActor.orgId !== validRef.orgId || validActor.workspaceId !== validRef.workspaceId) {
    fail("TENANT_REQUIRED", "Actor scope does not match FileRef tenant scope.");
  }
  if (validRef.quarantineStatus !== "clean") {
    fail("PERMISSION_DENIED", `File '${validRef.id}' is blocked while quarantineStatus is '${validRef.quarantineStatus}'.`, "quarantineStatus");
  }
  if ((surface === "public" || validActor.actorKind === "anonymous") && validRef.visibility !== "public") {
    fail("PERMISSION_DENIED", `File '${validRef.id}' is not publicly visible.`, "visibility");
  }
  return validRef;
}
