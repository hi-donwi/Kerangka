import { afterEach, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { start, stopAll, until } from "./cli-process.js";

const TODO = fileURLToPath(new URL("../../../examples/todo.kerangka.json", import.meta.url));
const ADDRESS = /running at (http:\/\/[^\s]+:\d+)/;

afterEach(stopAll);

describe("kerangka serve", () => {
  it("serves on this machine until it is stopped", async () => {
    const server = start(["serve", TODO, "--port", "0"]);
    const [, base] = await until(server, ADDRESS, "the address");
    expect(base).toMatch(/^http:\/\/localhost:[1-9]/);
    expect((await fetch(`${base}/openapi.json`)).status).toBe(200);
    server.child.kill("SIGTERM");
    expect(await server.exited).toBe(0);
  }, 30_000);

  it("listens where --host says, and ends when the port is taken", async () => {
    const [, base = ""] = await until(start(["serve", TODO, "--port", "0", "--host", "127.0.0.1"]), ADDRESS, "the address");
    expect(base).toMatch(/^http:\/\/127\.0\.0\.1:/);
    const second = start(["serve", TODO, "--port", new URL(base).port, "--host", "127.0.0.1"]);
    expect(await second.exited).toBe(1);
    expect(second.output()).toContain("EADDRINUSE");
  }, 30_000);
});

describe("kerangka serve --base-path", () => {
  it("serves under the path, and says so", async () => {
    const server = start(["serve", TODO, "--port", "0", "--base-path", "v1/"]);
    const [, base] = await until(server, /running at (http:\/\/[^\s]+:\d+\/v1)\s/, "the address");
    expect((await fetch(`${base}/openapi.json`)).status).toBe(200);
    expect((await fetch(new URL("/openapi.json", base))).status).toBe(404);
    server.child.kill("SIGTERM");
    expect(await server.exited).toBe(0);
  }, 30_000);

  it("does not start with a path it cannot write into a link", async () => {
    const server = start(["serve", TODO, "--port", "0", "--base-path", "/a/../b"]);
    expect(await server.exited).toBe(1);
    expect(server.output()).toContain("Invalid base path");
  }, 30_000);

  it("names the path in the OpenAPI document only where asked", async () => {
    const servers = async (command: string[], ...flags: string[]) => {
      const run = start([...command, TODO, ...flags]);
      expect(await run.exited).toBe(0);
      return JSON.parse(run.output().slice(run.output().indexOf("{"))).servers as Array<{ url: string }>;
    };
    for (const command of [["openapi"], ["emit", "openapi"]]) {
      expect((await servers(command, "--base-path", "/v1"))[0]!.url).toBe("/v1");
      expect((await servers(command))[0]!.url).toBe("http://localhost:3000");
    }
  }, 30_000);
});
