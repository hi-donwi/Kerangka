/** Runs the built CLI as a process of its own. */
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../dist/bin/kerangka.js", import.meta.url));

/** A TCP port that is free right now. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

export interface Running {
  child: ChildProcess;
  output: () => string;
  exited: Promise<number | null>;
}

const running: Running[] = [];

export function start(args: string[]): Running {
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

export function until(handle: Running, pattern: RegExp, what: string): Promise<RegExpExecArray> {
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

/** Ends what a test started and left running. */
export async function stopAll(): Promise<void> {
  for (const handle of running.splice(0)) {
    handle.child.kill("SIGKILL");
    await handle.exited;
  }
}
