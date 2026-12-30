/**
 * Compares the FileRefs of one workspace with what its bucket prefix holds, and says what state
 * each object is in. It reads only: repairing is the caller's decision.
 * License: Apache-2.0
 */

import { validateFileRef, type FileRef } from "@kerangka/ports";
import { R2FilesError, type R2BucketLike, type R2ObjectLike } from "./r2-files.js";
import { stageKey, type R2ObjectScope } from "./r2-lifecycle.js";

export interface R2ListableBucketLike extends R2BucketLike {
  list(options: { prefix: string; cursor?: string }): Promise<{
    objects: R2ObjectLike[];
    truncated: boolean;
    cursor?: string;
  }>;
}

export type R2ObjectState =
  | "consistent"
  | "missing_object"
  | "orphan_object"
  | "size_mismatch"
  | "stage_mismatch"
  | "extra_copy";

export interface R2Finding {
  readonly key: string;
  readonly refId?: string;
  readonly state: R2ObjectState;
}

/** The sizes of all objects under one stage of a workspace, over as many pages as there are. */
async function listStage(bucket: R2ListableBucketLike, prefix: string): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor });
    for (const object of page.objects) sizes.set(object.key, object.size);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return sizes;
}

function stateOf(ref: FileRef, size: number | undefined): R2ObjectState {
  if (size === undefined) return "missing_object";
  const stage = ref.quarantineStatus === "clean" ? "verified/" : "quarantine/";
  if (!ref.objectKey.startsWith(stage)) return "stage_mismatch";
  return size === ref.sizeBytes ? "consistent" : "size_mismatch";
}

/** `refs` are all the FileRefs of the workspace: an object none of them names is an orphan. */
export async function reconcileR2Scope(
  bucket: R2ListableBucketLike,
  scope: R2ObjectScope,
  refs: readonly FileRef[]
): Promise<R2Finding[]> {
  // The key of a probe object gives the validated prefix of each stage.
  const prefixes = (["quarantine", "verified"] as const).map((stage) => stageKey(scope, stage, "_").slice(0, -1));
  const objects = new Map<string, number>();
  for (const prefix of prefixes) {
    for (const [key, size] of await listStage(bucket, prefix)) objects.set(key, size);
  }
  const findings: R2Finding[] = [];
  const named = new Set<string>();
  const paths = new Map<string, string>();
  for (const ref of refs.map(validateFileRef)) {
    const prefix = prefixes.find((candidate) => ref.objectKey.startsWith(candidate));
    if (!prefix || ref.orgId !== scope.orgId || ref.workspaceId !== scope.workspaceId) {
      throw new R2FilesError("TENANT_REQUIRED", `FileRef '${ref.id}' is not of the workspace being reconciled.`);
    }
    named.add(ref.objectKey);
    paths.set(ref.objectKey.slice(prefix.length), ref.id);
    findings.push({ key: ref.objectKey, refId: ref.id, state: stateOf(ref, objects.get(ref.objectKey)) });
  }
  for (const key of objects.keys()) {
    if (named.has(key)) continue;
    const refId = paths.get(key.slice(prefixes.find((candidate) => key.startsWith(candidate))!.length));
    findings.push(refId === undefined ? { key, state: "orphan_object" } : { key, refId, state: "extra_copy" });
  }
  return findings;
}
