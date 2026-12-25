import { readdirSync, readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { compile } from "../src/index.js";
import { ACTION_KEYS, ENTITY_KEYS, FIELD_KEYS, INVARIANT_KEYS, RULE_KEYS, TRANSITION_KEYS, VERSION_KEYS } from "../src/meta-schema.js";

/** Every compiled model names `spec/kir.schema.json` as its schema, so it has to be valid against it. */
const root = new URL("../../../", import.meta.url);
const json = (path: string) => JSON.parse(readFileSync(new URL(path, root), "utf8"));
const schema = json("spec/kir.schema.json");
const ajv = new Ajv2020({ strict: true, allErrors: true, allowUnionTypes: true, strictTypes: false, strictTuples: false, strictRequired: false });
const validate = ajv.compile(schema);
const problems = (kir: unknown): string => (validate(JSON.parse(JSON.stringify(kir))) ? "" : ajv.errorsText(validate.errors));

const everything = {
  kerangka: "0.1",
  app: "everything",
  meta: { title: "Everything", description: "Each part of a model", version: "1.2.0", timezone: "Asia/Jakarta" },
  roles: { admin: { includes: ["clerk"], description: "Runs the shop" }, clerk: {} },
  access: "closed",
  multitenancy: { strategy: "discriminator", field: "orgId", header: "X-Org", claim: "org" },
  types: { Money: "decimal(12,2)", Address: { fields: { street: "string!", city: "string" }, rules: ["len(street) > 0"] } },
  traits: { owned: { fields: { ownerId: { type: "string!", system: true, immutable: true } }, readFilter: "ownerId == actor.id" } },
  entities: {
    Line: { embedded: true, fields: { name: "string!", price: "decimal(12,2)! >= 0" } },
    Order: {
      key: "code",
      traits: ["owned"],
      readFilter: "!archived || actor.team == ownerId",
      indexes: [["status", "-due"]],
      fields: {
        code: "string! unique >= 3 <= 20",
        status: "enum(open, sent, paid) = open",
        due: { type: "date", description: "When it has to be paid", renamedFrom: "deadline" },
        total: { type: "decimal(12,2)", compute: "sum(lines, price)" },
        lines: "list(Line) >= 1",
        tags: "list(string)",
        parent: "ref(Order)",
        price: "Money",
        ship: "Address",
        archived: "bool = false",
      },
      rules: [
        {
          id: "limit",
          field: "total",
          check: "total <= 100",
          message: "Too much",
          effectiveDate: "due",
          versions: [{ validFrom: "2026-01-01", validTo: "2026-06-30", check: "total <= 50", message: "Too much then" }, { validFrom: "2026-07-01", check: "total <= 100" }],
        },
      ],
      invariants: [{ id: "positive", assert: "total >= 0", message: "Not below zero" }],
      permissions: { read: { admin: true, clerk: "status != 'paid'" }, update: { admin: true, clerk: "status == 'open'" }, delete: [], create: "everyone" },
      workflow: {
        field: "status",
        states: ["open", "sent", "paid"],
        initial: "open",
        terminal: ["paid"],
        tasks: { chase: { state: "sent", assign: { role: "clerk" }, actions: ["pay"], due: "P3D", onOverdue: "pay" } },
        transitions: {
          send: { from: "open", to: "sent", roles: ["clerk"], when: "total > 0", then: [{ set: { archived: "false" } }], emit: ["Sent"] },
          pay: { from: ["open", "sent"], to: "paid", timer: { at: "due" }, emit: [{ event: "Paid", data: { code: "code", amount: "total" } }] },
          expire: { from: "sent", to: "open", after: "P30D", roles: "everyone" },
        },
      },
      actions: {
        rename: { roles: ["admin"], input: { name: "string! <= 20" }, when: "status == 'open'", run: { tags: "null" }, emit: ["Sent"], do: [{ set: { archived: "true" } }] },
        restore: { roles: "everyone", do: [{ set: { archived: "false" } }] },
      },
    },
  },
  events: { Sent: { order: "ref(Order)!" }, Paid: { code: "string!", amount: { type: "decimal", scale: 2 } } },
  policies: { close: { on: "Paid", when: "event.amount > 100", run: "Order.rename", target: "event.code", with: { name: "concat('paid-', event.code)" } } },
  queries: { late: { from: "Order", where: "due < now() && isSet(due)", select: ["code"], orderBy: ["due desc"], pageSize: 50, maxLimit: 200 } },
  decisions: { tier: { hitPolicy: "first", inputs: [{ name: "total", type: "decimal" }], outputs: [{ name: "tier", type: "string" }], rows: [{ total: ">= 100", tier: "gold" }] } },
  schedules: { nightly: { cron: "0 1 * * *", run: "Order.rename", for: "status == 'open'", input: { name: "late" } } },
  extensions: { mail: { connector: "smtp", input: { to: "email!" }, mode: "after-commit" } },
  views: { orders: { list: "Order", columns: ["code", "status"] } },
  navigation: ["orders", { view: "orders", roles: ["admin"] }],
  examples: [{ name: "send", run: "Order.send", record: { code: "A-1" }, expect: { ok: false } }],
};

describe("the schema of a compiled model", () => {
  it.each(readdirSync(new URL("examples/", root)).filter((file) => file.endsWith(".kerangka.json")))("accepts %s", (file) => {
    expect(problems(compile(json(`examples/${file}`)))).toBe("");
  });

  it("accepts a model that has every part, and has the address that the model names", () => {
    const kir = compile(everything as never);
    expect(problems(kir)).toBe("");
    expect(kir.$schema).toBe(schema.$id);
  });

  it("accepts the models of the conformance suites and of the Rust engine", () => {
    const suites = json("conformance/compiled/models.json").models as Record<string, Record<string, object>>;
    const refused = Object.values(suites).flatMap((cases) => Object.entries(cases)).filter(([, kir]) => problems({ kir: "0.1", ...kir }));
    expect(refused.map(([name]) => name)).toEqual([]);
    expect(problems(json("sdk/rust/tests/model/invoicing.kir.json"))).toBe("");
  });

  it("knows each key that a model may have, except those that compiling takes away", () => {
    const gone = ["traits", "uses", "exclude"];
    const { entity, field, workflow, action, rule, invariant } = schema.$defs;
    const missing = (keys: readonly string[], part: { properties: object }) => keys.filter((key) => !(key in part.properties) && !gone.includes(key));
    expect(missing(ENTITY_KEYS, entity)).toEqual([]);
    expect(missing(FIELD_KEYS, field)).toEqual([]);
    expect(missing(TRANSITION_KEYS, workflow.properties.transitions.additionalProperties)).toEqual([]);
    expect(missing(ACTION_KEYS, action)).toEqual([]);
    expect(missing(RULE_KEYS, rule)).toEqual([]);
    expect(missing(VERSION_KEYS, rule.properties.versions.items)).toEqual([]);
    expect(missing(INVARIANT_KEYS, invariant)).toEqual([]);
  });

  it.each([
    ["a filter as text", { readFilter: "status == 'open'" }],
    ["a permission that grants nothing", { permissions: { read: true } }],
    ["a key that no engine reads", { fiels: {} }],
    ["a field without a type", { fields: { id: { required: true } } }],
    ["a guard as text", { workflow: { field: "status", transitions: { send: { from: "a", to: "b", when: "true" } } } }],
  ])("refuses %s", (_, part) => {
    expect(problems({ kir: "0.1", app: "a", entities: { Order: { fields: {}, ...part } } })).not.toBe("");
  });
});
