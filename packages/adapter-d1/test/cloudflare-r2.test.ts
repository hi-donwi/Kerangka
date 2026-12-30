/**
 * Acceptance U40, the object storage part: promotion out of quarantine, gated reads, the state of
 * each object against its metadata, and removal of all copies. Runs on an in-memory bucket.
 */

import { type ActorContext, type FileRef } from "@kerangka/ports";
import { describe, expect, it } from "vitest";
import {
  promoteR2Object,
  purgeR2Object,
  R2FilesAdapter,
  readFileRefFromR2,
  reconcileR2Scope,
} from "../src/index.js";
import { fakeBucket } from "./fake-cloudflare.js";

const scope = { orgId: "org-1", workspaceId: "ws-a" };
const HELLO = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
const actor: ActorContext = {
  orgId: "org-1",
  workspaceId: "ws-a",
  actorKind: "workforce",
  principalId: "user-1",
  portalTenantId: null,
  portalAppId: null,
  linkedPartyId: null,
  roles: ["Staff"],
  unitIds: [],
  policyVersion: "1",
  permissions: [],
};
const workforce = { surface: "workforce" } as const;

function ref(objectKey: string, over: Partial<FileRef> = {}): FileRef {
  return {
    id: "file-1",
    ...scope,
    objectKey,
    filename: "a.txt",
    contentType: "text/plain",
    sizeBytes: 5,
    sha256: HELLO,
    quarantineStatus: "clean",
    visibility: "private",
    uploadedAt: "2026-12-30T00:00:00.000Z",
    createdBy: "user-1",
    ...over,
  };
}

async function uploaded() {
  const fake = fakeBucket();
  const files = new R2FilesAdapter({ bucket: fake.bucket, scope });
  const { path } = await files.upload("a.txt", "hello", { contentType: "text/plain" });
  return { ...fake, quarantinePath: path };
}

describe("promoteR2Object", () => {
  it("moves the scanned bytes to the verified area, and can be run again", async () => {
    const { bucket, objects } = await uploaded();
    const key = await promoteR2Object(bucket, scope, "a.txt", HELLO.toUpperCase());
    expect(key).toBe("verified/org-1/ws-a/a.txt");
    expect([...objects.keys()]).toEqual([key]);
    expect(objects.get(key)!.meta).toMatchObject({
      httpMetadata: { contentType: "text/plain" },
      customMetadata: { orgId: "org-1", stage: "verified" },
    });
    expect(await promoteR2Object(bucket, scope, "a.txt", HELLO)).toBe(key);
  });

  it("finishes after a stop between the copy and the delete", async () => {
    const { bucket, objects } = await uploaded();
    const stopping = { ...bucket, delete: async () => Promise.reject(new Error("worker stopped")) };
    await expect(promoteR2Object(stopping, scope, "a.txt", HELLO)).rejects.toThrow("worker stopped");
    expect(objects.size).toBe(2);
    await promoteR2Object(bucket, scope, "a.txt", HELLO);
    expect([...objects.keys()]).toEqual(["verified/org-1/ws-a/a.txt"]);
  });

  it("leaves bytes that are not the scanned ones in quarantine", async () => {
    const { bucket, objects } = await uploaded();
    const failed = { code: "VALIDATION_FAILED" };
    await expect(promoteR2Object(bucket, scope, "a.txt", "0".repeat(64))).rejects.toMatchObject(failed);
    await expect(promoteR2Object(bucket, scope, "missing.txt", HELLO)).rejects.toMatchObject(failed);
    expect([...objects.keys()]).toEqual(["quarantine/org-1/ws-a/a.txt"]);
  });
});

describe("readFileRefFromR2", () => {
  it("reads a clean file of the actor's own workspace", async () => {
    const { bucket } = await uploaded();
    const key = await promoteR2Object(bucket, scope, "a.txt", HELLO);
    const bytes = await readFileRefFromR2(bucket, ref(key), actor, workforce);
    expect(new TextDecoder().decode(bytes!)).toBe("hello");
  });

  it("refuses another tenant, a withdrawn status and a public read of a private file", async () => {
    const { bucket } = await uploaded();
    const key = await promoteR2Object(bucket, scope, "a.txt", HELLO);
    const read = (file: FileRef, who: ActorContext) => readFileRefFromR2(bucket, file, who, workforce);
    const foreign = read(ref(key), { ...actor, workspaceId: "ws-b" });
    await expect(foreign).rejects.toMatchObject({ code: "TENANT_REQUIRED" });
    const withdrawn = read(ref(key, { quarantineStatus: "rejected" }), actor);
    await expect(withdrawn).rejects.toMatchObject({ code: "PERMISSION_DENIED", field: "quarantineStatus" });
    const visitor: ActorContext = { ...actor, actorKind: "anonymous", portalAppId: "app-1" };
    const open = readFileRefFromR2(bucket, ref(key), visitor, { surface: "public" });
    await expect(open).rejects.toMatchObject({ code: "PERMISSION_DENIED", field: "visibility" });
  });

  it("refuses a reference to the quarantine area or to another workspace", async () => {
    const { bucket, quarantinePath } = await uploaded();
    const denied = { code: "PERMISSION_DENIED" };
    await expect(readFileRefFromR2(bucket, ref(quarantinePath), actor, workforce)).rejects.toMatchObject(denied);
    const foreign = ref("verified/org-1/ws-b/a.txt");
    await expect(readFileRefFromR2(bucket, foreign, actor, workforce)).rejects.toMatchObject(denied);
  });

  it("refuses bytes that differ from the metadata, and returns null when they are gone", async () => {
    const { bucket } = await uploaded();
    const key = await promoteR2Object(bucket, scope, "a.txt", HELLO);
    await bucket.put(key, "HELLO");
    await expect(readFileRefFromR2(bucket, ref(key), actor, workforce)).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    await purgeR2Object(bucket, scope, "a.txt");
    expect(await readFileRefFromR2(bucket, ref(key), actor, workforce)).toBeNull();
  });
});

describe("reconcileR2Scope and purgeR2Object", () => {
  const at = (stage: string, name: string) => `${stage}/org-1/ws-a/${name}`;

  it("names the state of every object and every reference, over several pages", async () => {
    const { bucket, objects } = fakeBucket(2);
    for (const name of ["good", "short", "early", "orphan", "copy"]) await bucket.put(at("verified", name), "hello");
    await bucket.put(at("quarantine", "copy"), "hello");
    await bucket.put("verified/org-1/ws-b/other", "hello");
    const refs = [
      ref(at("verified", "good"), { id: "good" }),
      ref(at("verified", "short"), { id: "short", sizeBytes: 9 }),
      ref(at("verified", "early"), { id: "early", quarantineStatus: "pending_scan" }),
      ref(at("verified", "copy"), { id: "copy" }),
      ref(at("quarantine", "lost"), { id: "lost", quarantineStatus: "pending_scan" }),
    ];
    const findings = await reconcileR2Scope(bucket, scope, refs);
    expect(Object.fromEntries(findings.map((each) => [each.key, each.state]))).toEqual({
      [at("verified", "good")]: "consistent",
      [at("verified", "short")]: "size_mismatch",
      [at("verified", "early")]: "stage_mismatch",
      [at("verified", "copy")]: "consistent",
      [at("quarantine", "lost")]: "missing_object",
      [at("verified", "orphan")]: "orphan_object",
      [at("quarantine", "copy")]: "extra_copy",
    });
    expect(objects.size).toBe(7);
    await purgeR2Object(bucket, scope, "copy");
    expect([...objects.keys()].filter((key) => key.endsWith("/copy"))).toEqual([]);
  });

  it("refuses a reference of another workspace", async () => {
    const { bucket } = fakeBucket();
    const foreign = ref("verified/org-1/ws-b/a", { workspaceId: "ws-b" });
    await expect(reconcileR2Scope(bucket, scope, [foreign])).rejects.toMatchObject({ code: "TENANT_REQUIRED" });
  });
});
