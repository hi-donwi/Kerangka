import { afterEach, describe, expect, it, vi } from "vitest";
import { compile } from "@kerangka/compiler";
import { MemoryStore } from "@kerangka/ports";
import { KerangkaServer, type ServerOptions } from "../src/server.js";

const kir = compile({
  kerangka: "0.1",
  app: "notes",
  entities: {
    Note: { fields: { id: "string!", text: "string!" }, actions: { clear: { do: [{ set: { text: "-" } }] } } },
  },
  schedules: { nightly: { cron: "0 1 * * *", run: "Note.clear", for: "true" } },
} as never);

const servers: KerangkaServer[] = [];
const start = async (options: ServerOptions = {}) => {
  const server = new KerangkaServer(kir, { port: 0, host: "127.0.0.1", ...options });
  servers.push(server);
  await server.start();
  return server;
};

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.allSettled(servers.splice(0).map((server) => server.stop()));
});

describe("starting a server", () => {
  it("takes a free port for 0, and names it", async () => {
    const server = await start({ quiet: true });
    expect(server.port).toBeGreaterThan(0);
    const spec = (await (await fetch(`http://127.0.0.1:${server.port}/openapi.json`)).json()) as { servers: { url: string }[] };
    expect(spec.servers[0]!.url).toBe(`http://127.0.0.1:${server.port}`);
  });

  it("fails when the port is taken", async () => {
    const { port } = await start({ quiet: true });
    await expect(start({ port, quiet: true })).rejects.toMatchObject({ code: "EADDRINUSE" });
  });

  it("says that it does not run the schedules of its model, unless it does", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await start({ enableSchedulerRunner: true });
    expect(warn).not.toHaveBeenCalled();
    await start();
    expect(warn.mock.calls).toEqual([[expect.stringContaining("enableSchedulerRunner")]]);
  });
});

describe("a tool call that fails", () => {
  const call = async (server: KerangkaServer, name: string, args: object) => {
    const body = JSON.stringify({ name, arguments: args });
    const response = await fetch(`http://127.0.0.1:${server.port}/api/mcp/call`, { method: "POST", body });
    return ((await response.json()) as { content: { text: string }[] }).content[0]!.text;
  };

  it("names what was wrong with the call, and not what is wrong in the server", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = new MemoryStore();
    const server = await start({ store, devActor: { id: "dev", roles: [] } });
    expect(await call(server, "create_note", { id: "n1" })).toContain("INPUT_INVALID");
    expect(errors).not.toHaveBeenCalled();

    store.create = async () => {
      throw new Error("ENOENT: /srv/data/notes.db");
    };
    expect(await call(server, "create_note", { id: "n1", text: "x" })).toBe("Error: The call could not be completed.");
    expect(String(errors.mock.calls[0]?.[1])).toContain("/srv/data/notes.db");
  });
});
