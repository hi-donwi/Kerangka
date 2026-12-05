import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../dist/bin/kerangka.js", import.meta.url));
const MODEL = '{"kerangka":"0.1","app":"dev-studio","meta":{"title":"Dev Studio Pilot"},"entities":{"Note":{"fields":{"title":"string!"}}}}';
const LAUNCH = /http:\/\/127\.0\.0\.1:(\d+)\/studio\/#token=([A-Za-z0-9_-]+)/;

/** A TCP port that is free right now. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

interface Running {
  child: ChildProcess;
  output: () => string;
  exited: Promise<number | null>;
}

const running: Running[] = [];
const folders: string[] = [];

function start(args: string[]): Running {
  const child = spawn(process.execPath, [CLI, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  let text = "";
  child.stdout?.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
  child.stderr?.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
  const exited = new Promise<number | null>((resolve) => {
    child.once("exit", resolve);
    child.once("error", () => resolve(null));
  });
  const handle = { child, output: () => text, exited };
  running.push(handle);
  return handle;
}

function until(handle: Running, pattern: RegExp, what: string): Promise<RegExpExecArray> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const match = pattern.exec(handle.output());
      if (match) {
        clearInterval(timer);
        resolve(match);
      } else if (Date.now() - started > 15000) {
        clearInterval(timer);
        reject(new Error(`${what} did not appear. Output so far:\n${handle.output()}`));
      }
    }, 50);
    void handle.exited.then(() => {
      if (!pattern.test(handle.output())) {
        clearInterval(timer);
        reject(new Error(`Process exited before ${what}. Output:\n${handle.output()}`));
      }
    });
  });
}

async function modelFile(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "kerangka-dev-studio-"));
  folders.push(folder);
  const file = join(folder, "app.kerangka.json");
  await writeFile(file, MODEL);
  return file;
}

async function refused(url: string): Promise<boolean> {
  try {
    await fetch(url);
    return false;
  } catch {
    return true;
  }
}

afterEach(async () => {
  for (const handle of running.splice(0)) {
    handle.child.kill("SIGKILL");
    await handle.exited;
  }
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

describe("kerangka dev --studio", () => {
  it("starts the dev server and Studio together, keeps the token in the terminal, and stops both", async () => {
    const file = await modelFile();
    const port = await freePort();
    const dev = start(["dev", file, "--port", String(port), "--studio", "--studio-port", "0"]);
    const launch = await until(dev, LAUNCH, "the Studio launch link");
    await until(dev, /Source is not writable/, "the Studio notice");
    const studioPort = Number(launch[1]);
    const token = launch[2] as string;
    const base = `http://localhost:${port}`;

    // The dev server answers, and its page says Studio is running here without the token.
    expect((await fetch(`${base}/api/note`)).status).toBe(200);
    const page = await (await fetch(`${base}/`)).text();
    expect(page).toContain("Started with this server");
    expect(page).toContain(`http://127.0.0.1:${studioPort}/studio/`);
    expect(page).not.toContain(token);
    expect(page).not.toMatch(/#token=/);
    // No "not running" hint and no second-terminal instruction once it is running.
    expect(dev.output()).not.toContain("Studio: not running");
    expect(page).not.toContain("npx kerangka studio");

    // Studio answers on its own port, refuses a caller without the token, and never writes.
    const studio = `http://127.0.0.1:${studioPort}/studio`;
    expect((await fetch(`${studio}/`)).status).toBe(200);
    expect((await fetch(`${studio}/api/project`)).status).toBe(403);
    const project = await fetch(`${studio}/api/project`, { headers: { authorization: `Bearer ${token}` } });
    expect(project.status).toBe(200);
    expect((await project.json()).inspection.app).toBe("dev-studio");
    expect(await readFile(file, "utf8")).toBe(MODEL);

    // One Ctrl+C or SIGTERM ends both servers and exits cleanly.
    dev.child.kill("SIGTERM");
    expect(await dev.exited).toBe(0);
    expect(await refused(`${base}/`)).toBe(true);
    expect(await refused(`${studio}/`)).toBe(true);
  }, 40000);

  it("says Studio is not running, and how to start it, when --studio is absent", async () => {
    const file = await modelFile();
    const port = await freePort();
    const dev = start(["dev", file, "--port", String(port)]);
    await until(dev, /Studio: not running/, "the Studio hint");
    expect(dev.output()).toContain("--studio");
    expect(dev.output()).not.toMatch(/#token=/);
    const page = await (await fetch(`http://localhost:${port}/`)).text();
    expect(page).toContain("npx kerangka studio");
    expect(page).not.toContain("Started with this server");
  }, 30000);

  it("refuses a Studio setting without --studio, before anything starts", async () => {
    const file = await modelFile();
    const port = await freePort();
    const dev = start(["dev", file, "--port", String(port), "--studio-writable"]);
    expect(await dev.exited).toBe(1);
    expect(dev.output()).toContain("apply only together with --studio");
    expect(await refused(`http://localhost:${port}/`)).toBe(true);
  }, 20000);

  it("refuses an unusable Studio port, before anything starts", async () => {
    const file = await modelFile();
    const port = await freePort();
    const dev = start(["dev", file, "--port", String(port), "--studio", "--studio-port", "70000"]);
    expect(await dev.exited).toBe(1);
    expect(dev.output()).toContain("Studio port must be an integer between 0 and 65535");
    expect(await refused(`http://localhost:${port}/`)).toBe(true);
  }, 20000);

  it("starts neither server when Studio cannot take its port", async () => {
    const file = await modelFile();
    const port = await freePort();
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", resolve));
    try {
      const studioPort = (taken.address() as { port: number }).port;
      const dev = start(["dev", file, "--port", String(port), "--studio", "--studio-port", String(studioPort)]);
      expect(await dev.exited).toBe(1);
      expect(dev.output()).toContain("Studio could not start");
      expect(await refused(`http://localhost:${port}/`)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => taken.close(() => resolve()));
    }
  }, 20000);
});
