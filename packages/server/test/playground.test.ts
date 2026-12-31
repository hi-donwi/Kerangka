import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import {
  DEFAULT_STUDIO_COMMAND,
  describePlayground,
  esc,
  renderPlayground,
  sampleValue,
  shellQuote,
  STUDIO_MARK,
  type PlaygroundContext,
} from "../src/playground.js";

const HOSTILE = `<img src=x onerror=alert(1)>`;

const model = {
  kerangka: "0.1",
  app: "shop",
  meta: { title: `Shop ${HOSTILE}`, description: `Sells "things" & <b>more</b>`, timezone: "UTC" },
  roles: ["admin"],
  entities: {
    Order: {
      fields: {
        code: "string! >= 10 <= 12",
        qty: "int! >= 5",
        price: "decimal(10,3)!",
        note: "string",
        paid: "bool!",
        state: "enum(open, closed)!",
        customer: "ref(Customer)!",
        total: { type: "decimal(12,2)", compute: "qty * 2" },
      },
      actions: {
        ship: { roles: ["admin"], input: { carrier: "string!", tag: "string" }, run: { note: "input.carrier" } },
      },
    },
    Customer: { fields: { name: "string!" } },
    Line: { embedded: true, fields: { sku: "string!" } },
  },
};

function context(over: Partial<PlaygroundContext> = {}): PlaygroundContext {
  return {
    baseUrl: "http://localhost:3400",
    screens: [{ id: "orders", kind: "list" }],
    uidlDocuments: ["orders"],
    mcpTools: [{ name: "list_order", description: "List orders" }],
    memoryStore: true,
    ...over,
  };
}

function describeModel(over: Partial<PlaygroundContext> = {}) {
  return describePlayground(compile(JSON.stringify(model)), context(over));
}

describe("describePlayground", () => {
  const input = describeModel();

  it("lists the entities that have REST routes, in model order, with lower-cased paths", () => {
    expect(input.entities.map((entity) => entity.name)).toEqual(["Order", "Customer"]);
    expect(input.entities.map((entity) => entity.path)).toEqual(["/api/order", "/api/customer"]);
    expect(input.entities[0]?.fieldCount).toBe(8);
  });

  it("builds an example body from the fields a caller must send", () => {
    const body = input.entities[0]?.sampleBody;
    // Bounded string, bounded int, decimal at its scale, bool, enum, reference placeholder.
    expect(body).toEqual({
      code: "examplexxx",
      qty: 5,
      price: "1.000",
      paid: true,
      state: "open",
      customer: "<Customer id>",
    });
    // Optional and computed fields are left for the caller.
    expect(body).not.toHaveProperty("note");
    expect(body).not.toHaveProperty("total");
  });

  it("tells an action for everyone from one for nobody", () => {
    const actions = { open: {}, closed: { roles: [] } };
    const kir = compile({ kerangka: "0.1", app: "shop", entities: { Order: { fields: { id: "string!" }, actions } } } as never);
    const page = renderPlayground(describePlayground(kir, context({})));
    expect(page).toContain("Run <b>closed</b><br>roles: nobody");
    expect(page).toContain("Run <b>open</b></");
  });

  it("describes an action with its roles, inputs and an example body", () => {
    expect(input.entities[0]?.actions).toEqual([
      {
        name: "ship",
        roles: ["admin"],
        inputs: [
          { name: "carrier", required: true },
          { name: "tag", required: false },
        ],
        sampleBody: { carrier: "example" },
      },
    ]);
  });

  it("falls back to a generic Studio command when the host names none", () => {
    expect(input.studioCommand).toBe(DEFAULT_STUDIO_COMMAND);
    expect(describeModel({ studioCommand: "npx kerangka studio shop.kerangka.json" }).studioCommand).toBe(
      "npx kerangka studio shop.kerangka.json"
    );
  });
});

describe("renderPlayground", () => {
  const html = renderPlayground(describeModel({ studioCommand: "npx kerangka studio shop.kerangka.json", devActor: { id: "dev-user", roles: ["admin"] } }));

  it("shows the model's endpoints, actions, screens, UIDL documents and MCP tools", () => {
    expect(html).toContain("Kerangka Dev Playground");
    expect(html).toContain("/api/order/{id}/actions/ship");
    expect(html).toContain('href="/api/order"');
    expect(html).toContain('href="/api/order/events"');
    expect(html).toContain('href="/screens/orders"');
    expect(html).toContain('href="/uidl/orders"');
    expect(html).toContain("list_order");
    expect(html).toContain('href="/openapi.json"');
    expect(html).toContain('href="/schema.graphql"');
    // An embedded entity has no REST routes of its own.
    expect(html).not.toContain("/api/line");
  });

  it("turns the model into runnable curl commands", () => {
    expect(html).toContain("curl -X POST http://localhost:3400/api/order -H &#39;content-type: application/json&#39; -d &#39;{&quot;code&quot;:&quot;examplexxx&quot;");
    expect(html).toContain("/api/order/&lt;id&gt;/actions/ship");
    expect(html).toContain("acts as <code>dev-user</code>");
  });

  it("tells the reader how to open Studio, and keeps the launch token out of the page", () => {
    expect(html).toContain("Kerangka Studio");
    expect(html).toContain("npx kerangka studio shop.kerangka.json");
    expect(html).toContain("--studio-writable");
    expect(html).toContain("never on this page");
    expect(html).not.toMatch(/#token=/);
  });

  it("escapes everything that comes from the model", () => {
    expect(html).not.toContain(HOSTILE);
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("Sells &quot;things&quot; &amp; &lt;b&gt;more&lt;/b&gt;");
    const hostile = renderPlayground({
      ...describeModel(),
      mcpTools: [{ name: `"><script>alert(1)</script>`, description: HOSTILE }],
      screens: [{ id: `"><script>alert(2)</script>`, kind: HOSTILE }],
      uidlDocuments: [`"><script>alert(3)</script>`],
      studioCommand: `npx kerangka studio "><script>alert(4)</script>`,
    });
    expect(hostile).not.toContain("<script>alert");
    expect(hostile).not.toContain(HOSTILE);
  });

  it("is self-contained: it loads nothing from another origin", () => {
    expect(html).not.toMatch(/(?:src|href)=["']https?:/);
    expect(html).not.toMatch(/url\(\s*["']?https?:/);
  });

  it("carries a copy button for each code block, wired to its own element", () => {
    const targets = [...html.matchAll(/data-copy="(code-\d+)"/g)].map((match) => match[1]);
    expect(targets.length).toBeGreaterThanOrEqual(4);
    expect(new Set(targets).size).toBe(targets.length);
    for (const id of targets) expect(html).toContain(`<pre id="${id}">`);
  });

  it("says where Studio listens, not how to start it, when it runs next to the server", () => {
    const running = renderPlayground({
      ...describeModel({ studioCommand: "npx kerangka studio shop.kerangka.json" }),
      studioHost: { address: "http://127.0.0.1:8080/studio/", writable: false },
    });
    expect(running).toContain("Started with this server");
    expect(running).toContain("http://127.0.0.1:8080/studio/");
    expect(running).toContain("Read-only");
    expect(running).toContain("--studio-writable");
    // Nothing to copy: the command to start it is gone, the token never arrives.
    expect(running).not.toContain("npx kerangka studio shop.kerangka.json");
    expect(running).not.toContain("Same npm package");
    expect(running).not.toMatch(/#token=/);
    expect(running).toContain("never on this page");

    const writable = renderPlayground({
      ...describeModel(),
      studioHost: { address: "http://127.0.0.1:8080/studio/", writable: true },
    });
    expect(writable).toContain("Writable. Saves rewrite the model file in place.");
    expect(writable).not.toContain("Restart with <code>--studio-writable</code>");
  });

  it("escapes the Studio address it is given", () => {
    const html = renderPlayground({ ...describeModel(), studioHost: { address: `"><script>alert(5)</script>`, writable: false } });
    expect(html).not.toContain("<script>alert(5)");
  });

  it("offers --studio when Studio is not running", () => {
    expect(html).toContain("Same npm package");
    expect(html).toContain("<code>--studio</code>");
    expect(html).not.toContain("Started with this server");
  });

  it("says so when the model declares nothing to call", () => {
    const empty = renderPlayground({ ...describeModel(), entities: [], screens: [], uidlDocuments: [], mcpTools: [] });
    expect(empty).toContain("This model declares no entities");
    expect(empty).toContain("No screens are compiled for this model");
    expect(empty).toContain("No UIDL documents are generated for this model");
    expect(empty).toContain("This model exports no MCP tools");
  });

  it("mentions the in-memory store only when records live in memory", () => {
    expect(html).toContain("In-memory store");
    expect(renderPlayground({ ...describeModel(), memoryStore: false })).not.toContain("In-memory store");
  });
});

describe("the playground looks like Kerangka Studio", () => {
  const studioFile = (name: string) => readFileSync(new URL(`../../../apps/studio/src/${name}`, import.meta.url), "utf8");
  const hexTokens = (css: string) => new Map([...css.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-f]{6})/g)].map((match) => [match[1], match[2]]));

  it("uses Studio's mark in the header and as the page icon", () => {
    const studioMark = studioFile("mark.svg").split("\n").map((line) => line.trim()).join("");
    expect(STUDIO_MARK).toBe(studioMark);

    const html = renderPlayground(describeModel());
    expect(html).toContain('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" class="mark" aria-hidden="true">');
    expect(html).toContain(`<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${encodeURIComponent(studioMark)}">`);
  });

  it("uses Studio's colour tokens and stays light, as Studio does", () => {
    const html = renderPlayground(describeModel());
    const studio = hexTokens(studioFile("styles/tokens.css"));
    const page = hexTokens(html.slice(html.indexOf("<style>"), html.indexOf("</style>")));

    expect(page.size).toBeGreaterThanOrEqual(15);
    for (const [name, value] of page) expect([name, value]).toEqual([name, studio.get(name)]);
    expect(html).not.toContain("prefers-color-scheme");
    expect(html).toContain('<meta name="color-scheme" content="light">');
  });
});

describe("sampleValue", () => {
  const f = (type: string, rest: Record<string, unknown> = {}) => ({ type, required: true, ...rest }) as Parameters<typeof sampleValue>[0];

  it("honours the bounds a field declares", () => {
    expect(sampleValue(f("string", { max: 3 }))).toBe("exa");
    expect(sampleValue(f("string", { min: 9 }))).toBe("examplexx");
    expect(sampleValue(f("int", { min: 10 }))).toBe(10);
    expect(sampleValue(f("int", { max: 0 }))).toBe(0);
    expect(sampleValue(f("decimal", { precision: 12, scale: 2 }))).toBe("1.00");
    expect(sampleValue(f("decimal"))).toBe("1");
    expect(sampleValue(f("enum", { values: ["draft", "paid"] }))).toBe("draft");
  });

  it("gives structured and unknown types something a person can edit", () => {
    expect(sampleValue(f("list"))).toEqual([]);
    expect(sampleValue(f("json"))).toEqual({});
    expect(sampleValue(f("ref", { target: "Customer" }))).toBe("<Customer id>");
    expect(sampleValue(f("something-new"))).toBe("example");
  });
});

describe("escaping helpers", () => {
  it("esc covers text and both attribute quote styles", () => {
    expect(esc(`<a href="x" title='y'>&`)).toBe("&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;");
  });

  it("shellQuote leaves plain words bare and quotes the rest", () => {
    expect(shellQuote("http://localhost:3400/api/order")).toBe("http://localhost:3400/api/order");
    expect(shellQuote("a b")).toBe("'a b'");
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
    expect(shellQuote(`{"a":1}`)).toBe(`'{"a":1}'`);
  });
});
