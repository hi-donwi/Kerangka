/**
 * Portable Cloudflare R2 adapter implementing Kerangka's FilesPort.
 * Uses structural bindings (zero Cloudflare SDK runtime dependency) and enforces
 * tenant-scoped, quarantine-first object keys with fail-closed validation.
 * License: Apache-2.0
 */

import type { FileDescriptor, FilesPort, FileUploadOptions } from "@kerangka/ports";

export interface R2HttpMetadata {
  contentType?: string;
}

export interface R2PutOptions {
  httpMetadata?: R2HttpMetadata;
  customMetadata?: Record<string, string>;
  /** Hex digest that R2 checks the received bytes against. */
  sha256?: string;
}

export interface R2ObjectLike {
  key: string;
  size: number;
  uploaded?: Date;
  httpMetadata?: R2HttpMetadata;
  customMetadata?: Record<string, string>;
}

export interface R2ObjectBodyLike extends R2ObjectLike {
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** Structural subset of a Cloudflare `R2Bucket` binding. */
export interface R2BucketLike {
  put(key: string, value: ArrayBuffer | Uint8Array | string, options?: R2PutOptions): Promise<R2ObjectLike | null>;
  get(key: string): Promise<R2ObjectBodyLike | null>;
  delete(keys: string | string[]): Promise<void>;
}

export type R2StorageStage = "quarantine" | "verified";

export interface R2KeyScope {
  readonly orgId: string;
  readonly workspaceId: string;
  readonly stage?: R2StorageStage;
}

export interface R2FilesAdapterOptions {
  readonly bucket: R2BucketLike;
  readonly scope: R2KeyScope;
  /** Defaults to true so untrusted uploads stay in the quarantine prefix until scanned. */
  readonly quarantineByDefault?: boolean;
  /** Base URL used only for non-quarantined objects uploaded with `isPublic: true`. */
  readonly publicUrlBase?: string;
}

export type R2FilesErrorCode = "TENANT_REQUIRED" | "VALIDATION_FAILED" | "PERMISSION_DENIED";

export class R2FilesError extends Error {
  readonly code: R2FilesErrorCode;

  constructor(code: R2FilesErrorCode, message: string) {
    super(message);
    this.name = "R2FilesError";
    this.code = code;
  }
}

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const ENCODED_TRAVERSAL_PATTERN = /%2e%2e|%2f|%5c/i;
const encoder = new TextEncoder();

function assertScopeSegment(value: unknown, field: "orgId" | "workspaceId"): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new R2FilesError("TENANT_REQUIRED", `R2 scope field '${field}' must be a non-empty string.`);
  }
  const trimmed = value.trim();
  if (
    CONTROL_CHAR_PATTERN.test(trimmed) ||
    ENCODED_TRAVERSAL_PATTERN.test(trimmed) ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed === "." ||
    trimmed === ".."
  ) {
    throw new R2FilesError("VALIDATION_FAILED", `R2 scope field '${field}' contains forbidden characters.`);
  }
  return trimmed;
}

function normalizeRelativePath(rawPath: string): string {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    throw new R2FilesError("VALIDATION_FAILED", "Object path must be a non-empty string.");
  }
  if (rawPath.startsWith("/") || rawPath.endsWith("/") || rawPath.includes("\\")) {
    throw new R2FilesError("VALIDATION_FAILED", "Object path must be relative with forward slashes only.");
  }
  if (CONTROL_CHAR_PATTERN.test(rawPath) || ENCODED_TRAVERSAL_PATTERN.test(rawPath)) {
    throw new R2FilesError("VALIDATION_FAILED", "Object path contains forbidden control or encoded characters.");
  }
  const segments = rawPath.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      throw new R2FilesError("VALIDATION_FAILED", "Object path must not contain empty or traversal segments.");
    }
  }
  return segments.join("/");
}

function contentByteLength(content: Uint8Array | ArrayBuffer | string): number {
  if (typeof content === "string") return encoder.encode(content).byteLength;
  return content.byteLength;
}

/** Builds a validated, tenant-scoped R2 object key with quarantine-first default. */
export function buildScopedR2Key(scope: R2KeyScope, relativePath: string, quarantineByDefault = true): string {
  const orgId = assertScopeSegment(scope.orgId, "orgId");
  const workspaceId = assertScopeSegment(scope.workspaceId, "workspaceId");
  const stage: R2StorageStage = quarantineByDefault ? "quarantine" : (scope.stage ?? "quarantine");
  const normalized = normalizeRelativePath(relativePath);
  return `${stage}/${orgId}/${workspaceId}/${normalized}`;
}

export class R2FilesAdapter implements FilesPort {
  private readonly bucket: R2BucketLike;
  private readonly scope: R2KeyScope;
  private readonly quarantineByDefault: boolean;
  private readonly stage: R2StorageStage;
  private readonly publicUrlBase?: string;

  constructor(options: R2FilesAdapterOptions) {
    this.bucket = options.bucket;
    this.quarantineByDefault = options.quarantineByDefault ?? true;
    const orgId = assertScopeSegment(options.scope.orgId, "orgId");
    const workspaceId = assertScopeSegment(options.scope.workspaceId, "workspaceId");
    this.stage = this.quarantineByDefault ? "quarantine" : (options.scope.stage ?? "quarantine");
    this.scope = { orgId, workspaceId, stage: this.stage };
    this.publicUrlBase = options.publicUrlBase?.replace(/\/+$/, "");
  }

  private resolveKey(path: string): string {
    return buildScopedR2Key(this.scope, path, this.quarantineByDefault);
  }

  private descriptorUrl(key: string, isPublic?: boolean): string {
    if (isPublic === true && this.stage === "verified" && this.publicUrlBase) {
      return `${this.publicUrlBase}/${key}`;
    }
    return `r2://${key}`;
  }

  async upload(
    path: string,
    content: Uint8Array | ArrayBuffer | string,
    options?: FileUploadOptions
  ): Promise<FileDescriptor> {
    if (options?.isPublic === true && this.stage === "quarantine") {
      throw new R2FilesError("PERMISSION_DENIED", "Quarantined objects cannot be uploaded as public.");
    }
    const key = this.resolveKey(path);
    const putOptions: R2PutOptions = {
      httpMetadata: options?.contentType ? { contentType: options.contentType } : undefined,
      customMetadata: {
        ...options?.metadata,
        orgId: this.scope.orgId,
        workspaceId: this.scope.workspaceId,
        stage: this.stage,
      },
    };
    const stored = await this.bucket.put(key, content, putOptions);
    const updatedAt = stored?.uploaded ? stored.uploaded.toISOString() : new Date().toISOString();
    return {
      path: key,
      url: this.descriptorUrl(key, options?.isPublic),
      size: stored?.size ?? contentByteLength(content),
      contentType: options?.contentType,
      updatedAt,
    };
  }

  async download(path: string): Promise<Uint8Array | null> {
    const key = this.resolveKey(path);
    const object = await this.bucket.get(key);
    if (!object) return null;
    const buffer = await object.arrayBuffer();
    return new Uint8Array(buffer);
  }

  async delete(path: string): Promise<void> {
    const key = this.resolveKey(path);
    await this.bucket.delete(key);
  }
}
