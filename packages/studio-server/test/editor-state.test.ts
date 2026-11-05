import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EDITOR_PATH, editorRevision, startStudio, type StudioHost } from "../src/index.js";

const fixture = fileURLToPath(new URL("../../cli/test/fixtures/studio/approval.kerangka.json", import.meta.url));
const token = "synthetic-test-capability-01234567890123456789";
const entry = "app.kerangka.json";

describe("Studio editor-layout sidecar", () => {
  let root: string;
  let host: StudioHost;

  const headers = (target: StudioHost = host) => ({
    authorization: `Bearer ${target.token}`,
    origin: target.origin,
  });
  const readLayout = (target: StudioHost = host) =>
    fetch(`${target.origin}/studio/api/editor`, { headers: headers(target) });
  const writeLayout = (body: unknown, target: StudioHost = host) =>
    fetch(`${target.origin}/studio/api/editor`, {
      method: "POST",
      headers: { ...headers(target), "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const projectRevision = async (target: StudioHost = host): Promise<string> => {
    const response = await fetch(`${target.origin}/studio/api/project`, { headers: headers(target) });
    return ((await response.json()) as { bundle: { revision: string } }).bundle.revision;
  };
  const sidecar = () => readFile(join(root, EDITOR_PATH), "utf8");
  const strayFiles = async () => (await readdir(root)).filter((name) => name.endsWith(".tmp"));

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "kerangka-studio-editor-"));
    await writeFile(join(root, entry), await readFile(fixture, "utf8"));
    host = await startStudio({ target: root, port: 0, token, writable: true });
  });
  afterEach(async () => {
    await host?.close();
    await rm(root, { recursive: true, force: true });
  });

  it("returns an empty layout and a stable revision before anything is saved", async () => {
    const first = await readLayout();
    expect(first.status).toBe(200);
    const body = (await first.json()) as { revision: string; positions: Record<string, unknown> };
    expect(body.positions).toEqual({});
    expect(body.revision).toBe(editorRevision({}));

    const second = (await (await readLayout()).json()) as { revision: string };
    expect(second.revision).toBe(body.revision);
  });

  it("writes the fixed sidecar, leaves the source revision alone, and never exposes it as a source", async () => {
    const before = await projectRevision();
    const current = (await (await readLayout()).json()) as { revision: string };

    const response = await writeLayout({
      expectedRevision: current.revision,
      positions: { "workflow:Request:draft": { x: 40, y: 80 } },
    });
    expect(response.status).toBe(200);
    const saved = (await response.json()) as { revision: string; positions: Record<string, unknown> };
    expect(saved.positions).toEqual({ "workflow:Request:draft": { x: 40, y: 80 } });
    expect(saved.revision).not.toBe(current.revision);

    const document = JSON.parse(await sidecar()) as Record<string, unknown>;
    expect(document).toMatchObject({ kind: "kerangka.studio.editor", version: "0.1" });
    expect(await strayFiles()).toEqual([]);

    const project = (await (await fetch(`${host.origin}/studio/api/project`, { headers: headers() })).json()) as {
      bundle: { revision: string; sources: Record<string, unknown> };
    };
    expect(project.bundle.revision).toBe(before);
    expect(project.bundle.sources[EDITOR_PATH]).toBeUndefined();

    const reread = (await (await readLayout()).json()) as { revision: string; positions: Record<string, unknown> };
    expect(reread).toEqual(saved);
  });

  it("refuses a stale layout write and keeps the winner on disk", async () => {
    const start = (await (await readLayout()).json()) as { revision: string };
    const first = await writeLayout({ expectedRevision: start.revision, positions: { a: { x: 1, y: 2 } } });
    expect(first.status).toBe(200);

    const stale = await writeLayout({ expectedRevision: start.revision, positions: { a: { x: 9, y: 9 } } });
    expect(stale.status).toBe(409);
    const conflict = (await stale.json()) as { code: string; positions: Record<string, unknown> };
    expect(conflict.code).toBe("STUDIO_EDITOR_CONFLICT");
    expect(conflict.positions).toEqual({ a: { x: 1, y: 2 } });
    expect(JSON.parse(await sidecar()).positions).toEqual({ a: { x: 1, y: 2 } });
  });

  it("serialises concurrent writes on one revision so only one wins", async () => {
    const start = (await (await readLayout()).json()) as { revision: string };
    const [left, right] = await Promise.all([
      writeLayout({ expectedRevision: start.revision, positions: { a: { x: 1, y: 2 } } }),
      writeLayout({ expectedRevision: start.revision, positions: { a: { x: 3, y: 4 } } }),
    ]);
    expect([left.status, right.status].sort()).toEqual([200, 409]);
    const current = (await (await readLayout()).json()) as { positions: Record<string, { x: number; y: number }> };
    expect([{ x: 1, y: 2 }, { x: 3, y: 4 }]).toContainEqual(current.positions.a);
  });

  it("rejects coordinates outside the contract and unbounded maps", async () => {
    const start = (await (await readLayout()).json()) as { revision: string };
    const badCoordinate = await writeLayout({
      expectedRevision: start.revision,
      positions: { a: { x: "1", y: 2 } },
    });
    expect(badCoordinate.status).toBe(422);
    const outside = await writeLayout({
      expectedRevision: start.revision,
      positions: { a: { x: 1_000_001, y: 0 } },
    });
    expect(outside.status).toBe(422);
    const extraKey = await writeLayout({
      expectedRevision: start.revision,
      positions: { a: { x: 1, y: 2, z: 3 } },
    });
    expect(extraKey.status).toBe(422);

    const positions = Object.fromEntries(
      Array.from({ length: 2001 }, (_, index) => [`node-${index}`, { x: 0, y: 0 }]),
    );
    const tooMany = await writeLayout({ expectedRevision: start.revision, positions });
    expect(tooMany.status).toBe(422);
    expect(await readdir(root)).not.toContain(EDITOR_PATH);
  });

  it("rejects a request that tries to choose a location or smuggle another field", async () => {
    const start = (await (await readLayout()).json()) as { revision: string };
    const response = await writeLayout({
      expectedRevision: start.revision,
      path: "somewhere-else.json",
      positions: { a: { x: 1, y: 2 } },
    });
    expect(response.status).toBe(422);
  });

  it("refuses a symlinked sidecar instead of following it", async () => {
    const elsewhere = join(root, "outside.json");
    await writeFile(elsewhere, JSON.stringify({ kind: "kerangka.studio.editor", version: "0.1", positions: {} }));
    await symlink(elsewhere, join(root, EDITOR_PATH));
    const response = await readLayout();
    expect(response.status).toBe(422);
    const body = (await response.json()) as { code: string };
    expect(body.code).toBe("STUDIO_EDITOR_INVALID");
  });

  it("reads layout on a read-only host but refuses to write it", async () => {
    const readOnly = await startStudio({ target: root, port: 0, token });
    try {
      expect((await readLayout(readOnly)).status).toBe(200);
      const start = (await (await readLayout(readOnly)).json()) as { revision: string };
      const response = await writeLayout({ expectedRevision: start.revision, positions: {} }, readOnly);
      expect(response.status).toBe(501);
    } finally {
      await readOnly.close();
    }
  });
});
