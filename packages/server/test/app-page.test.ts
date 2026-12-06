import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { MemoryStore } from "@kerangka/ports";
import { KerangkaServer } from "../src/index.js";
import { readAppAsset, readAppPage } from "../src/app-page.js";

const kir = compile(
  JSON.stringify({
    kerangka: "0.1",
    app: "notes",
    meta: { title: "Notes $& <b>", timezone: "UTC" },
    entities: { Note: { fields: { text: "string!" } } },
  }),
);

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "kerangka-app-page-"));
const appPageDir = path.join(scratch, "app");

beforeAll(() => {
  fs.mkdirSync(path.join(appPageDir, "assets"), { recursive: true });
  fs.writeFileSync(path.join(appPageDir, "index.html"), "<!doctype html><title>Kerangka App</title>");
  fs.writeFileSync(path.join(appPageDir, "assets", "index-A1_b.js"), "export {};");
  fs.writeFileSync(path.join(appPageDir, "assets", "index-A1_b.css"), "body{}");
  fs.writeFileSync(path.join(scratch, "secret.js"), "outside");
  fs.symlinkSync(path.join(scratch, "secret.js"), path.join(appPageDir, "assets", "link.js"));
});

afterAll(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("app page files", () => {
  it("puts the model's title on the page, as text", async () => {
    expect(await readAppPage(appPageDir, "Notes $& <b>")).toContain("<title>Notes $&amp; &lt;b&gt;</title>");
  });

  it("serves a built file with its type", async () => {
    expect((await readAppAsset(appPageDir, "index-A1_b.js"))?.contentType).toBe("application/javascript; charset=utf-8");
    expect((await readAppAsset(appPageDir, "index-A1_b.css"))?.contentType).toBe("text/css; charset=utf-8");
  });

  it("serves nothing from outside the assets directory", async () => {
    for (const name of ["../index.html", "..%2F..%2Fsecret.js", "link.js", "missing.js", "index.html", ".hidden.js"]) {
      expect(await readAppAsset(appPageDir, name), name).toBeUndefined();
    }
  });

  it("answers nothing when the page was not built", async () => {
    expect(await readAppPage(path.join(scratch, "nowhere"), "Notes")).toBeUndefined();
  });
});

describe("KerangkaServer /app", () => {
  const start = async (port: number, options: { appPage?: boolean }) => {
    const server = new KerangkaServer(kir, { port, quiet: true, store: new MemoryStore(), appPageDir, ...options });
    await server.start();
    return server;
  };

  it("serves the page and its files under a same-origin policy", async () => {
    const server = await start(3961, { appPage: true });
    try {
      for (const address of ["/app", "/app/"]) {
        const page = await fetch(`http://localhost:3961${address}`);
        expect(page.status).toBe(200);
        expect(page.headers.get("content-type")).toContain("text/html");
        expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
        expect(await page.text()).toContain("Notes");
      }
      const script = await fetch("http://localhost:3961/app/assets/index-A1_b.js");
      expect(script.status).toBe(200);
      expect(script.headers.get("x-content-type-options")).toBe("nosniff");
      expect((await fetch("http://localhost:3961/app/assets/link.js")).status).toBe(404);
      expect(await (await fetch("http://localhost:3961/")).text()).toContain('href="/app"');
    } finally {
      await server.stop();
    }
  });

  it("is not there unless the server was started with it", async () => {
    const server = await start(3962, {});
    try {
      expect((await fetch("http://localhost:3962/app")).status).toBe(404);
      expect((await fetch("http://localhost:3962/app/assets/index-A1_b.js")).status).toBe(404);
      expect(await (await fetch("http://localhost:3962/")).text()).not.toContain('href="/app"');
    } finally {
      await server.stop();
    }
  });
});
