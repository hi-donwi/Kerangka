import { runInNewContext } from "node:vm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { API_PAGE_SCRIPT, createApiPage, createKerangkaHonoApp } from "@kerangka/adapter-hono";
import { compile } from "@kerangka/compiler";
import { KerangkaServer } from "../src/index.js";

const HOSTILE = `</script><img src=x onerror=alert(1)>"'`;

const kir = compile({
  kerangka: "0.1",
  app: "shop",
  meta: { title: `Shop ${HOSTILE}`, description: `Sells ${HOSTILE}`, timezone: "UTC" },
  entities: {
    Line: { embedded: true, fields: { sku: { type: "string!", description: `Sku ${HOSTILE}` } } },
    Order: {
      fields: {
        id: "string",
        note: { type: "string", description: `Note \`${HOSTILE}\`` },
        state: { type: "enum", values: ["open", HOSTILE] },
        lines: "list(Line)",
      },
      permissions: { create: [HOSTILE, "clerk"] },
      actions: { ship: { input: { carrier: { type: "string!", description: HOSTILE } }, run: { note: "input.carrier" } } },
    },
  },
} as never);

type Call = (path: string) => Promise<Response>;

const server = new KerangkaServer(kir, { port: 0, quiet: true });
const silent = new KerangkaServer(kir, { port: 0, quiet: true, apiPage: false });
const hosts: Record<"node" | "hono", { on: Call; off: Call }> = {
  node: {
    on: (path) => fetch(`http://localhost:${server.port}${path}`),
    off: (path) => fetch(`http://localhost:${silent.port}${path}`),
  },
  hono: {
    on: (path) => Promise.resolve(createKerangkaHonoApp(kir).request(path)),
    off: (path) => Promise.resolve(createKerangkaHonoApp(kir, { apiPage: false }).request(path)),
  },
};

beforeAll(async () => { await server.start(); await silent.start(); });
afterAll(async () => { await server.stop(); await silent.stop(); });

const withoutNonce = (html: string) => html.replace(/nonce="[^"]+"/g, 'nonce=""');

/** No element or attribute of the model's making, and only the page's own script. */
function expectInert(html: string): void {
  expect(html).not.toContain("<img");
  expect(html.match(/<script/g)).toHaveLength(1);
  expect(html.match(/<\/script/g)).toHaveLength(1);
  // No tag carries an event handler. A quoted value holds no quote, so it is emptied first.
  expect(html.replace(/="[^"]*"/g, '=""')).not.toMatch(/<[^>]*\son[a-z]+=/i);
}

describe.each(["node", "hono"] as const)("/docs on the %s host", (host) => {
  const { on, off } = hosts[host];

  it("writes out the document of /openapi.json", async () => {
    const response = await on("/docs");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    const html = await response.text();
    const document = (await (await on("/openapi.json")).json()) as { paths: Record<string, object> };
    expect(withoutNonce(html)).toBe(withoutNonce(createApiPage(document)().html));
    for (const path of Object.keys(document.paths)) expect(html).toContain(`<code>${path}</code>`);
    expect(html).toContain("trusted proxy");
    expect(html).toContain('data-actor="X-Actor-Id"');
    expect(html).toContain('data-actor="X-Actor-Roles"');
    expect(html).toContain("lines[].sku");
  });

  it("holds no markup of a hostile model", async () => {
    const html = await (await on("/docs")).text();
    expectInert(html);
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  it("allows its own style and script by a nonce of each answer, and the same origin only", async () => {
    const read = async () => {
      const response = await on("/docs");
      const policy = response.headers.get("content-security-policy")!;
      return { policy, html: await response.text(), nonce: /script-src 'nonce-([^']+)'/.exec(policy)![1]! };
    };
    const { policy, html, nonce } = await read();
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain(`style-src 'nonce-${nonce}'`);
    expect(policy).toContain("connect-src 'self'");
    expect(policy).not.toContain("unsafe");
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(html).toContain(`<style nonce="${nonce}">`);
    // An inline style or handler would be blocked, so there must be none to block.
    expect(html).not.toMatch(/<[^>]*\sstyle=/);
    expect((await read()).nonce).not.toBe(nonce);
  });

  it("can be turned off", async () => {
    expect((await off("/docs")).status).toBe(404);
    expect((await off("/openapi.json")).status).toBe(200);
  });
});

describe("the reference page", () => {
  it("is linked from the playground while it is served", async () => {
    expect(await (await hosts.node.on("/")).text()).toContain('href="/docs"');
    expect(await (await hosts.node.off("/")).text()).not.toContain('href="/docs"');
  });

  it("says who may call only where the document does, and lists only codes as codes", () => {
    const operation = (extra: object) => ({ get: { responses: { "200": { description: "OK" } }, ...extra } });
    const { html } = createApiPage({
      paths: {
        "/shut": operation({ "x-kerangka-access": { access: "none" } }),
        "/unsaid": operation({}),
        "/screen": operation({ responses: { "404": { description: "No screen, or no record." } } }),
        "/list": operation({ responses: { "400": { description: "QUERY_INVALID, UNKNOWN_FIELD" } } }),
      },
    })();
    expect(html.match(/class="access">[^<]*/g)).toEqual(['class="access">Nobody may call']);
    expect(html).toContain("<p>No screen, or no record.</p>");
    expect(html).toContain("<code>QUERY_INVALID</code> The query could not be run as asked.");
    expect(html).toContain("<code>UNKNOWN_FIELD</code>");
  });

  it("escapes every name a document can hold", () => {
    const { html } = createApiPage({
      info: { title: HOSTILE, version: HOSTILE },
      paths: {
        [`/api/${HOSTILE}`]: {
          post: {
            operationId: HOSTILE,
            summary: HOSTILE,
            tags: [HOSTILE],
            "x-kerangka-access": { access: "roles", roles: [HOSTILE] },
            parameters: [{ name: HOSTILE, in: HOSTILE, example: HOSTILE, schema: { type: "string", default: HOSTILE } }],
            requestBody: { content: { [HOSTILE]: { schema: { properties: { [HOSTILE]: { enum: [HOSTILE] } } }, example: HOSTILE } } },
            responses: {
              "200": { description: HOSTILE, headers: { [HOSTILE]: { description: HOSTILE } }, content: { [HOSTILE]: {} } },
              "400": { description: HOSTILE },
            },
          },
        },
      },
      components: { securitySchemes: { X: { type: "apiKey", in: "header", name: HOSTILE, description: HOSTILE } } },
    })();
    expectInert(html);
  });
});

describe.each(["node", "hono"] as const)("the reference page of a closed model on the %s host", (host) => {
  it("shows who is kept out or let in, and the cap of a query", async () => {
    const closed = compile({
      kerangka: "0.1",
      app: "closed",
      access: "closed",
      roles: ["clerk"],
      entities: { Note: { fields: { id: "string" }, permissions: { read: "everyone", create: ["clerk"] } } },
      queries: { open: { from: "Note", maxLimit: 7 } },
    } as never);
    const node = host === "node" ? new KerangkaServer(closed, { port: 0, quiet: true }) : undefined;
    await node?.start();
    try {
      const html = node
        ? await (await fetch(`http://localhost:${node.port}/docs`)).text()
        : await (await createKerangkaHonoApp(closed).request("/docs")).text();
      const badge = (id: string) => new RegExp(`id="${id}".*?class="access">([^<]*)`).exec(html)?.[1];
      expect(badge("listNote")).toBe("Open to every caller");
      expect(badge("createNote")).toBe("Roles: clerk");
      expect(badge("deleteNote")).toBe("Nobody may call");
      expect(html).toContain("A larger number than 7 is answered with 7;");
      expect(html).toContain("<code>QUERY_INVALID</code>");
    } finally {
      await node?.stop();
    }
  });
});

/** Enough of a page for the script to run against: one form and the field for the roles. */
function stand(method: string, path: string, options: { id?: string; confirmed?: boolean } = {}) {
  const listeners: Record<string, (event: unknown) => void> = {};
  const element = (attributes: Record<string, string> = {}, value = "") => ({
    value,
    textContent: "",
    hidden: true,
    getAttribute: (name: string) => attributes[name],
    addEventListener: (type: string, listener: (event: unknown) => void) => { listeners[`${attributes.key ?? ""}${type}`] = listener; },
  });
  const inputs = [element({ "data-in": "path", "data-name": "id" }, options.id ?? ""), element({ "data-in": "header", "data-name": "If-Match" }, "3")];
  const body = element({ "data-type": "application/json" }, '{"note":"it\'s"}');
  const [curl, answer, copy] = [element(), element(), element({ key: "copy:" })];
  const parts: Record<string, unknown> = { "[data-body]": body, "[data-curl]": curl, "[data-answer]": answer, "[data-copy]": copy };
  const form = {
    ...element({ "data-method": method, "data-path": path }),
    querySelector: (selector: string) => parts[selector],
    querySelectorAll: () => inputs,
  };
  const actor = element({ "data-actor": "X-Actor-Roles" }, "clerk");
  const sent: { url: string; init: Record<string, unknown> }[] = [];
  const asked: string[] = [];
  runInNewContext(API_PAGE_SCRIPT, {
    location: { pathname: "/v1/docs", origin: "http://host", hash: "" },
    document: {
      querySelectorAll: (selector: string) => (selector === "form[data-path]" ? [form] : selector === "[data-actor]" ? [actor] : []),
      getElementById: () => null,
    },
    window: { addEventListener: () => {}, confirm: (text: string) => { asked.push(text); return options.confirmed ?? true; } },
    navigator: {},
    fetch: (url: string, init: Record<string, unknown>) => {
      sent.push({ url, init });
      return new Promise(() => {});
    },
  });
  return { curl, answer, sent, asked, submit: () => listeners.submit!({ preventDefault: () => {} }) };
}

describe("the try-it form", () => {
  it("sends to the origin and base path of the page, with the actor headers", () => {
    const page = stand("PUT", "/api/order/{id}", { id: "a/1" });
    page.submit();
    expect(page.sent).toHaveLength(1);
    expect(page.sent[0]!.url).toBe("/v1/api/order/a%2F1");
    expect(page.sent[0]!.init).toMatchObject({
      method: "PUT",
      headers: { "X-Actor-Roles": "clerk", "If-Match": "3", "Content-Type": "application/json" },
      body: '{"note":"it\'s"}',
    });
    expect(page.curl.textContent).toContain("curl -X PUT 'http://host/v1/api/order/a%2F1'");
    expect(page.curl.textContent).toContain("-H 'X-Actor-Roles: clerk'");
    expect(page.curl.textContent).toContain(`--data-raw '{"note":"it'\\''s"}'`);
  });

  it("asks before a DELETE, and sends nothing when refused", () => {
    const refused = stand("DELETE", "/api/order/{id}", { id: "1", confirmed: false });
    refused.submit();
    expect(refused.asked).toHaveLength(1);
    expect(refused.sent).toHaveLength(0);
    const accepted = stand("DELETE", "/api/order/{id}", { id: "1" });
    accepted.submit();
    expect(accepted.sent).toHaveLength(1);
  });

  it("waits for the path parameters", () => {
    const page = stand("GET", "/api/order/{id}");
    page.submit();
    expect(page.sent).toHaveLength(0);
    expect(page.answer.textContent).toContain("path parameters");
  });
});

describe("the search of operations", () => {
  /** What the search leaves on the page, and what it says about it. */
  function find(wanted: string) {
    const operation = (search: string) => ({ tagName: "DETAILS", hidden: false, getAttribute: () => search });
    const operations = [operation("get /api/invoice list invoice records"), operation("post /api/invoice/{id}/actions/pay run 'pay'")];
    const found = { textContent: "" };
    let input = () => {};
    const search = { value: wanted, addEventListener: (_type: string, listener: () => void) => { input = listener; } };
    runInNewContext(API_PAGE_SCRIPT, {
      location: { pathname: "/docs", origin: "http://host", hash: "" },
      document: {
        querySelectorAll: (selector: string) => (selector === "[data-search]" ? operations : []),
        getElementById: (id: string) => ({ search, found })[id] ?? null,
      },
      window: { addEventListener: () => {} },
    });
    input();
    return { shown: operations.map((one) => !one.hidden), says: found.textContent };
  }

  it("finds each word anywhere in an operation, and says how many match", () => {
    expect(find("Pay  invoice")).toEqual({ shown: [false, true], says: "1 operation" });
    expect(find("invoice")).toEqual({ shown: [true, true], says: "2 operations" });
    expect(find("refund")).toEqual({ shown: [false, false], says: "No operation matches." });
    expect(find("  ")).toEqual({ shown: [true, true], says: "" });
  });
});
