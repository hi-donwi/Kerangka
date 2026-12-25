/**
 * Under a `basePath` both TypeScript servers answer the same requests with the same answers, only
 * beneath the prefix, and nothing they write points outside of it (ADR-0074).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compile, normalizeBasePath } from "@kerangka/compiler";
import { runInNewContext } from "node:vm";
import { API_PAGE_SCRIPT, createKerangkaHonoApp } from "@kerangka/adapter-hono";
import { MemoryStore } from "@kerangka/ports";
import { createKerangkaDataAdapter, createScreensClient } from "@kerangka/uidl";
import { RecipeProjector } from "@kerangka/uidl-projector";
import { KerangkaServer } from "../src/index.js";

const kir = compile({
  kerangka: "0.1",
  app: "base-path",
  roles: ["clerk"],
  entities: {
    Note: {
      fields: { id: "string!", title: "string!", done: "bool = false" },
      permissions: { create: ["clerk"], read: ["clerk"], update: ["clerk"], delete: ["clerk"] },
      actions: { finish: { roles: ["clerk"], do: [{ set: { done: "true" } }] } },
    },
  },
  queries: { open: { from: "Note", where: "done == false" } },
  views: {
    home: { dashboard: [{ kpi: "Notes", count: "Note" }] },
    notes: { list: "Note", columns: ["title"], open: "note" },
    note: { form: "Note" },
  },
} as never);

const clerk = { "X-Actor-Id": "ann", "X-Actor-Roles": "clerk" };
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "kerangka-base-path-"));
/** The shape of what the app page's build writes. */
const appPageDir = path.join(scratch, "app");

beforeAll(() => {
  fs.mkdirSync(path.join(appPageDir, "assets"), { recursive: true });
  fs.writeFileSync(
    path.join(appPageDir, "index.html"),
    '<!doctype html><title>x</title><link rel="icon" href="/app/assets/mark.svg"><script src="/app/assets/index.js"></script>'
  );
  fs.writeFileSync(path.join(appPageDir, "assets", "mark.svg"), "<svg/>");
  fs.writeFileSync(path.join(appPageDir, "assets", "index.js"), "export {};");
});
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

interface Host {
  /** `http://host:port`, without the prefix. */
  origin: string;
  send: (url: string, init?: RequestInit) => Promise<Response>;
  stop: () => Promise<void>;
}

async function node(basePath?: string): Promise<Host> {
  const server = new KerangkaServer(kir, {
    port: 0,
    basePath,
    store: new MemoryStore(),
    quiet: true,
    appPage: true,
    appPageDir,
  });
  await server.start();
  return { origin: `http://localhost:${server.port}`, send: (url, init) => fetch(url, init), stop: () => server.stop() };
}

const honoApp = (basePath?: string) =>
  createKerangkaHonoApp(kir, {
    basePath,
    store: new MemoryStore(),
    screens: new RecipeProjector(kir),
    trustContextHeaders: true,
  });

async function hono(basePath?: string): Promise<Host> {
  const app = honoApp(basePath);
  return { origin: "http://localhost", send: async (url, init) => app.request(url, init), stop: async () => {} };
}

const hosts = { node, hono };

const sent = (method: string, body?: unknown): RequestInit => ({
  method,
  redirect: "manual",
  headers: { "Content-Type": "application/json", ...clerk },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

/** Every request a client of the model makes, with what tells two answers apart taken out. */
async function session(host: Host, prefix: string) {
  const answers: unknown[] = [];
  for (const [method, route, body] of [
    ["POST", "/api/Note", { id: "a", title: "one" }],
    ["GET", "/api/Note"],
    ["GET", "/api/note/a"],
    ["PATCH", "/api/Note/a", { title: "two" }],
    ["POST", "/api/Note/a/actions/finish", {}],
    ["GET", "/api/Note/queries/open"],
    ["GET", "/api/Note?nope=1"],
    ["POST", "/api/Note/a"],
    ["GET", "/api/Nothing"],
    ["GET", "/api/mcp/tools"],
    ["POST", "/api/mcp/call", { name: "note_get", arguments: { id: "a" } }],
    ["GET", "/schema.graphql"],
    ["GET", "/docs"],
    ["GET", "/screens"],
    ["GET", "/screens/home"],
    ["GET", "/screens/notes"],
    ["GET", "/screens/note/a"],
    ["GET", "/uidl"],
    ["GET", "/uidl/notes"],
    ["DELETE", "/api/Note/a"],
    ["OPTIONS", "/api/Note"],
  ] as const) {
    const response = await host.send(`${host.origin}${prefix}${route}`, sent(method, body));
    const text = (await response.text())
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>")
      .replace(/nonce="[^"]+"/g, 'nonce=""')
      .replaceAll(`"instance": "${prefix}/`, '"instance": "/')
      .replaceAll(`"instance":"${prefix}/`, '"instance":"/')
      .replaceAll(`'${prefix}/`, "'/")
      .replaceAll(`${prefix}/api`, "/api");
    answers.push([method, route, response.status, response.headers.get("allow"), text]);
  }
  return answers;
}

describe("normalizeBasePath", () => {
  it.each([
    [undefined, ""],
    ["", ""],
    ["/", ""],
    ["/v1", "/v1"],
    ["v1", "/v1"],
    ["/v1/", "/v1"],
    ["/billing/v2.1_a~b-c", "/billing/v2.1_a~b-c"],
  ])("reads %j as %j", (value, expected) => expect(normalizeBasePath(value)).toBe(expected));

  it.each(["//", "/v1//x", "/v1//", "//v1", "/..", "/v1/../x", "/./x", "/v1?a=1", "/v1#x", "/a b", "/a%20", "/<x>", '/"', "http://x/v1", "/é"])(
    "refuses %j",
    (value) => {
      expect(() => normalizeBasePath(value)).toThrow("Invalid base path");
      expect(() => new KerangkaServer(kir, { basePath: value })).toThrow("Invalid base path");
      expect(() => createKerangkaHonoApp(kir, { basePath: value })).toThrow("Invalid base path");
    }
  );
});

describe.each(["node", "hono"] as const)("the %s host under a base path", (name) => {
  it.each(["/v1", "/billing/v2", "/api"])("answers under %s as it does at the root", async (prefix) => {
    const plain = await hosts[name]();
    const under = await hosts[name](prefix);
    try {
      expect(await session(under, prefix)).toEqual(await session(plain, ""));
    } finally {
      await plain.stop();
      await under.stop();
    }
  });

  it("answers nothing outside of it, and says where the API is", async () => {
    const host = await hosts[name]("/v1/");
    try {
      for (const route of ["/", "/api/Note", "/openapi.json", "/v1x/api/Note", "/V1/api/Note", "/v2/openapi.json", "/screens"]) {
        for (const method of ["GET", "OPTIONS"]) {
          expect([route, (await host.send(`${host.origin}${route}`, sent(method))).status]).toEqual([route, 404]);
        }
      }
      expect((await host.send(`${host.origin}/api/Note`, sent("POST", { id: "x", title: "x" }))).status).toBe(404);

      const document = (await (await host.send(`${host.origin}/v1/openapi.json`)).json()) as { servers: unknown };
      expect(document.servers).toEqual([{ url: "/v1", description: "API Server" }]);

      const redirect = await host.send(`${host.origin}/v1/uidl/home`, sent("GET"));
      expect([redirect.status, redirect.headers.get("location")]).toEqual([307, "/v1/screens/home"]);
      expect(redirect.headers.get("set-cookie")).toBeNull();
    } finally {
      await host.stop();
    }
  });

  it("serves a client whose base URL has the path", async () => {
    const host = await hosts[name]("/v1");
    try {
      const options = { baseUrl: `${host.origin}/v1/`, headers: clerk, fetchImpl: host.send as typeof fetch };
      const records = createKerangkaDataAdapter(options);
      await records.create!({ collection: "Note", data: { id: "c", title: "client" } } as never);
      expect(JSON.stringify((await records.query({ collection: "Note" } as never)).rows)).toContain('"client"');
      expect((await createScreensClient(options).list()).map((screen) => screen.id)).toContain("notes");
    } finally {
      await host.stop();
    }
  });
});

describe("the health probes of the Hono app", () => {
  it("answer at the root and under the base path", async () => {
    const app = honoApp("/v1");
    for (const route of ["/health", "/livez", "/v1/health", "/v1/livez"]) {
      expect([route, (await app.request(route)).status]).toEqual([route, 200]);
    }
  });
});

describe("a Hono app mounted in another", () => {
  it.each([undefined, "/v1"])("is under the prefix once, with basePath %j", async (basePath) => {
    const parent = new Hono().route("/v1", honoApp(basePath));
    expect((await parent.request("/v1/api/Note", sent("GET"))).status).toBe(200);
    expect((await parent.request("/v1/openapi.json")).status).toBe(200);
    expect((await parent.request("/v1/v1/api/Note", sent("GET"))).status).toBe(404);
    expect((await parent.request("/api/Note", sent("GET"))).status).toBe(404);
    expect((await parent.request("/v1/uidl/home", sent("GET"))).headers.get("location")).toBe("/v1/screens/home");
  });

  it("answers nothing where it is mounted elsewhere than its base path says", async () => {
    const parent = new Hono().route("/", honoApp("/v1"));
    expect((await parent.request("/api/Note", sent("GET"))).status).toBe(404);
    expect((await parent.request("/v1/api/Note", sent("GET"))).status).toBe(404);
  });
});

/**
 * Runs the script of the reference page as a browser at `location` would, for each of its forms
 * with its path filled in: what it would send, and the curl line it shows.
 */
function tryIt(html: string, location: URL) {
  return [...html.matchAll(/<form data-method="([^"]+)" data-path="([^"]+)">/g)].map(([, method, route]) => {
    let submit: (event: unknown) => void = () => {};
    let url = "";
    const curl = { textContent: "" };
    const element = (attributes: Record<string, string>, value = "") => ({
      value, getAttribute: (name: string) => attributes[name], addEventListener: () => {},
    });
    const parts: Record<string, unknown> = {
      "[data-curl]": curl, "[data-answer]": {}, "[data-copy]": element({}),
    };
    const form = {
      ...element({ "data-method": method!, "data-path": route! }),
      addEventListener: (type: string, listener: (event: unknown) => void) => { if (type === "submit") submit = listener; },
      querySelector: (selector: string) => parts[selector] ?? null,
      querySelectorAll: () =>
        Object.entries({ id: "a", docId: "notes", viewId: route!.endsWith("/{id}") ? "note" : "notes" })
          .map(([name, value]) => element({ "data-in": "path", "data-name": name }, value)),
    };
    runInNewContext(API_PAGE_SCRIPT, {
      location: { pathname: location.pathname, origin: location.origin, hash: "" },
      document: {
        querySelectorAll: (selector: string) => (selector === "form[data-path]" ? [form] : []),
        getElementById: () => null,
      },
      window: { addEventListener: () => {}, confirm: () => true },
      navigator: {},
      fetch: (sentTo: string) => { url = sentTo; return new Promise(() => {}); },
    });
    submit({ preventDefault: () => {} });
    return { method: method!, route: route!, url, curl: curl.textContent };
  });
}

/** A Hono app that another one mounts, without the option. */
async function mounted(prefix = ""): Promise<Host> {
  const app = new Hono().route(prefix || "/", honoApp());
  return { origin: "http://localhost", send: async (url, init) => app.request(url, init), stop: async () => {} };
}

describe.each([["node", node], ["hono", hono], ["mounted hono", mounted]] as const)("the reference page of the %s host", (_name, start) => {
  it.each(["", "/v1", "/billing/v2"])("stays under %j", async (prefix) => {
    const host = await start(prefix);
    try {
      expect((await host.send(`${host.origin}${prefix}/api/Note`, sent("POST", { id: "a", title: "one" }))).status).toBe(201);
      const page = new URL(`${host.origin}${prefix}/docs`);
      const html = await (await host.send(page.href)).text();

      const links = [...html.matchAll(/\shref="([^"#][^"]*)"/g)].map((match) => new URL(match[1]!, page));
      expect(links.map((link) => link.pathname)).toContain(`${prefix}/openapi.json`);
      for (const link of links) {
        expect(link.pathname.startsWith(`${prefix}/`)).toBe(true);
        expect([link.pathname, (await host.send(link.href, sent("GET"))).status]).toEqual([link.pathname, 200]);
      }

      const calls = tryIt(html, page);
      expect(calls.map((call) => call.route)).toContain("/api/note/{id}");
      for (const call of calls) {
        expect(call.curl).toContain(`'${page.origin}${prefix}/`);
        // A stream has no button to send it with; its curl line is all there is.
        if (call.route.endsWith("/events")) continue;
        expect([call.route, call.url.startsWith(`${prefix}/`)]).toEqual([call.route, true]);
        if (call.method === "GET") {
          const status = (await host.send(`${host.origin}${call.url}`, sent("GET"))).status;
          expect([call.url, status]).toEqual([call.url, 200]);
        }
      }
    } finally {
      await host.stop();
    }
  });
});

describe("the pages of the Node server", () => {
  /** Every address a page points a browser or a reader at. */
  const addresses = (html: string) => [...html.matchAll(/\s(?:href|src|action)="(\/[^"]*)"/g)].map((match) => match[1]!);

  it.each(["", "/v1", "/billing/v2"])("point nowhere outside %j", async (prefix) => {
    const host = await node(prefix);
    try {
      const seen = new Set<string>();
      for (const page of ["", "/", "/playground", "/app", "/app/"]) {
        const response = await host.send(`${host.origin}${prefix}${page || (prefix ? "" : "/")}`);
        expect(response.status).toBe(200);
        const html = await response.text();
        for (const address of addresses(html)) seen.add(address);
        // What a reader is told to type, and the paths the page spells out.
        for (const [, told] of html.matchAll(/http:\/\/localhost:\d+(\/[^\s'"<&]*)/g)) {
          expect(told!.startsWith(`${prefix}/`)).toBe(true);
        }
        for (const [, spelled] of html.matchAll(/>(\/(?:[\w{}.-]+\/?)+)</g)) {
          expect([spelled, spelled!.startsWith(`${prefix}/`)]).toEqual([spelled, true]);
        }
      }
      expect(seen).toContain(`${prefix}/app`);
      expect(seen).toContain(`${prefix}/openapi.json`);
      expect(seen).toContain(`${prefix}/app/assets/index.js`);
      for (const address of seen) {
        expect([address, address.startsWith(`${prefix}/`)]).toEqual([address, true]);
        // The live change stream the playground links to is one to a client that asks for a stream.
        const accept = address.endsWith("/events") ? "text/event-stream" : "*/*";
        const response = await host.send(`${host.origin}${address}`, { headers: { ...clerk, Accept: accept } });
        expect([address, response.status]).toEqual([address, 200]);
        await response.body?.cancel();
      }
    } finally {
      await host.stop();
    }
  });
});
