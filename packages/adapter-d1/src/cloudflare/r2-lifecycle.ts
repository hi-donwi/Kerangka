/**
 * What happens to an R2 object after its upload: promotion out of quarantine once scanned, reads
 * gated by the FileRef of the object, and removal of every copy. The bucket stays private.
 * License: Apache-2.0
 */

import { assertFileRefAccessible, type ActorContext, type FileAccessOptions, type FileRef } from "@kerangka/ports";
import { buildScopedR2Key, R2FilesError, type R2BucketLike, type R2KeyScope, type R2StorageStage } from "./r2-files.js";

export type R2ObjectScope = Pick<R2KeyScope, "orgId" | "workspaceId">;

export function stageKey(scope: R2ObjectScope, stage: R2StorageStage, path: string): string {
  return buildScopedR2Key({ orgId: scope.orgId, workspaceId: scope.workspaceId, stage }, path, false);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function readObject(bucket: R2BucketLike, key: string) {
  const object = await bucket.get(key);
  return object ? { object, bytes: new Uint8Array(await object.arrayBuffer()) } : null;
}

/**
 * Moves a scanned object from `quarantine/` to `verified/` and returns its new key. `sha256` is the
 * hash of the bytes the scanner passed: other bytes stay in quarantine. Safe to run again after a
 * stop between the copy and the delete.
 */
export async function promoteR2Object(
  bucket: R2BucketLike,
  scope: R2ObjectScope,
  path: string,
  sha256: string
): Promise<string> {
  const from = stageKey(scope, "quarantine", path);
  const to = stageKey(scope, "verified", path);
  const expected = sha256.toLowerCase();
  const source = await readObject(bucket, from);
  if (!source) {
    const done = await readObject(bucket, to);
    if (done && (await sha256Hex(done.bytes)) === expected) return to;
    throw new R2FilesError("VALIDATION_FAILED", "There is no quarantined object with that content to promote.");
  }
  if ((await sha256Hex(source.bytes)) !== expected) {
    throw new R2FilesError("VALIDATION_FAILED", "The quarantined object is not the content that was scanned.");
  }
  await bucket.put(to, source.bytes, {
    httpMetadata: source.object.httpMetadata,
    customMetadata: { ...source.object.customMetadata, stage: "verified" },
    sha256: expected,
  });
  await bucket.delete(from);
  return to;
}

/**
 * The only read for a user: the FileRef gate (tenant, surface, quarantine status, visibility),
 * then the object's place, size and hash. The caller loads `ref` from its store at request time.
 */
export async function readFileRefFromR2(
  bucket: R2BucketLike,
  ref: FileRef,
  actor: ActorContext,
  options: FileAccessOptions
): Promise<Uint8Array | null> {
  const allowed = assertFileRefAccessible(ref, actor, options);
  if (!allowed.objectKey.startsWith(`verified/${allowed.orgId}/${allowed.workspaceId}/`)) {
    throw new R2FilesError("PERMISSION_DENIED", "A file is read from the verified area of its own workspace only.");
  }
  const found = await readObject(bucket, allowed.objectKey);
  if (!found) return null;
  if (found.bytes.byteLength !== allowed.sizeBytes || (await sha256Hex(found.bytes)) !== allowed.sha256) {
    throw new R2FilesError("VALIDATION_FAILED", "The stored object does not match its FileRef.");
  }
  return found.bytes;
}

/** Removes the object from every stage it may have a copy in. */
export async function purgeR2Object(bucket: R2BucketLike, scope: R2ObjectScope, path: string): Promise<void> {
  await bucket.delete([stageKey(scope, "quarantine", path), stageKey(scope, "verified", path)]);
}
