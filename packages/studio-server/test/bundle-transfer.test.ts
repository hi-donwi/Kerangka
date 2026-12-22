import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startStudio, type StudioHost } from "../src/index.js";
import { PROJECT_BYTES } from "../src/contracts.js";

// A project the host exports must be one it can import again, and a bundle it cannot take
// must be answered, not dropped.
let root: string;
let host: StudioHost;
const token = "synthetic-test-capability-01234567890123456789";
const authorization = `Bearer ${token}`;

const importBundle = (body: string) =>
  fetch(`${host.origin}/studio/api/import`, {
    method: "POST",
    headers: { authorization, "content-type": "application/json" },
    body,
  });

/** A UIDL page of roughly `bytes`, made of short text nodes like an authored one. */
const page = (id: string, bytes: number) => {
  const text = "Synthetic paragraph. ".repeat(20);
  return JSON.stringify({
    version: "1.0",
    id,
    name: id,
    root: {
      id: "root",
      type: "Container",
      children: Array.from({ length: Math.ceil(bytes / (text.length + 60)) }, (_, i) => ({
        id: `text-${i}`,
        type: "Text",
        props: { value: text },
      })),
    },
  });
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "kerangka-studio-transfer-"));
  await writeFile(join(root, "app.kerangka.json"), '{"kerangka":"0.1","app":"synthetic","entities":{}}');
  host = await startStudio({ target: root, port: 0, token });
});
afterEach(async () => {
  await host?.close();
  await rm(root, { recursive: true, force: true });
});

describe("bundle export and import", () => {
  it.each([
    { label: "just over the old 64 KiB cap", pages: 1, bytes: 84 * 1024 },
    { label: "several large pages", pages: 5, bytes: 480 * 1024 },
  ])("imports what it exported: $label", async ({ pages, bytes }) => {
    for (let i = 0; i < pages; i++) await writeFile(join(root, `page-${i}.uidl.json`), page(`page-${i}`, bytes));
    const exported = await fetch(`${host.origin}/studio/api/export`, { headers: { authorization } });
    expect(exported.status).toBe(200);
    const body = await exported.text();
    expect(Buffer.byteLength(body)).toBeGreaterThan(64 * 1024);

    const response = await importBundle(body);
    expect(response.status).toBe(200);
    const bundle = JSON.parse(body);
    expect(await response.json()).toEqual({ entry: bundle.entry, sources: bundle.sources, imported: true });
  });

  it("imports what it exported from a model file with the longest name Studio opens", async () => {
    const entry = `${"a".repeat(240 - ".kerangka.json".length)}.kerangka.json`;
    const long = await mkdtemp(join(tmpdir(), "kerangka-studio-transfer-"));
    await writeFile(join(long, entry), '{"kerangka":"0.1","app":"synthetic","entities":{}}');
    const other = await startStudio({ target: long, port: 0, token });
    try {
      const exported = await fetch(`${other.origin}/studio/api/export`, { headers: { authorization } });
      expect(exported.status).toBe(200);
      const response = await importBundle(await exported.text());
      expect(response.status).toBe(200);
      expect((await response.json()).entry).toBe(entry);
    } finally {
      await other.close();
      await rm(long, { recursive: true, force: true });
    }
  });

  it("imports what it exported from a project with an empty page file", async () => {
    await writeFile(join(root, "empty.uidl.json"), "");
    const exported = await fetch(`${host.origin}/studio/api/export`, { headers: { authorization } });
    expect(exported.status).toBe(200);
    const response = await importBundle(await exported.text());
    expect(response.status).toBe(200);
    expect((await response.json()).sources["empty.uidl.json"]).toEqual({ format: "json", text: "" });
  });

  it("refuses a source without text", async () => {
    const sources = { "app.kerangka.json": { format: "json" } };
    const response = await importBundle(JSON.stringify({ kind: "kerangka.studio.bundle", version: "0.1", entry: "app.kerangka.json", sources }));
    expect(response.status).toBe(422);
    expect((await response.json()).code).toBe("STUDIO_DRAFT_REQUEST");
  });

  it.each([
    { label: "another JSON file", body: { kerangka: "0.1", app: "synthetic", entities: {} } },
    { label: "a bundle without its model file", body: { sources: {} } },
    { label: "a path no project can have", body: { sources: { "app.kerangka.json": { format: "json", text: "{}" }, "../out.uidl.json": { format: "json", text: "{}" } } } },
  ])("says that a file is not a bundle: $label", async ({ body }) => {
    const envelope = "sources" in body ? { kind: "kerangka.studio.bundle", version: "0.1", entry: "app.kerangka.json" } : {};
    const response = await importBundle(JSON.stringify({ ...envelope, ...body }));
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({
      code: "STUDIO_DRAFT_REQUEST",
      message: "This file is not a bundle that Studio exported.",
    });
  });

  it.each([
    { label: "one character too long", entry: `${"a".repeat(241 - ".kerangka.json".length)}.kerangka.json` },
    { label: "outside the project", entry: "../app.kerangka.json" },
    { label: "empty", entry: "" },
  ])("refuses a model file name no project can have: $label", async ({ entry }) => {
    const response = await importBundle(JSON.stringify({ kind: "kerangka.studio.bundle", version: "0.1", entry, sources: {} }));
    expect(response.status).toBe(422);
    expect((await response.json()).code).toBe("STUDIO_DRAFT_REQUEST");
  });

  it("answers a bundle over the project budget with the reason", async () => {
    const response = await importBundle("x".repeat(PROJECT_BYTES + 1));
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      code: "STUDIO_IMPORT_LIMIT",
      message: "The imported bundle exceeds the 4 MiB project budget.",
    });
    // The host keeps serving after it.
    expect((await fetch(`${host.origin}/studio/api/project`, { headers: { authorization } })).status).toBe(200);
  });

  it("answers a draft over the project budget with the reason", async () => {
    const response = await fetch(`${host.origin}/studio/api/draft`, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: "x".repeat(PROJECT_BYTES + 1),
    });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({
      code: "STUDIO_SOURCE_LIMIT",
      message: expect.stringContaining("With this change, the project takes more than 4 MiB to send to Studio."),
    });
  });

  it("takes a body of exactly the budget and refuses its content instead of its size", async () => {
    const response = await importBundle("x".repeat(PROJECT_BYTES));
    expect(response.status).toBe(422);
    expect((await response.json()).code).toBe("STUDIO_DRAFT_REQUEST");
  });

  it("drops a sender that keeps going far past the budget", async () => {
    await expect(importBundle("x".repeat(PROJECT_BYTES * 5))).rejects.toThrow();
  });
});
