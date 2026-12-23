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
