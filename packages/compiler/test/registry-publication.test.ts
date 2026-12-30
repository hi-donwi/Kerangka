import { describe, expect, it } from "vitest";
import { evaluatePublication, type ImpactLevel } from "../src/index.js";
import { baseModel, changed, compiled, type Json } from "./registry-fixtures.js";

const published = compiled(baseModel());
const order = (model: Json): Json => model.entities.Order;

type Case = [name: string, path: string, mutate: (model: Json) => void];

const HELD: Record<"widening" | "breaking" | "unclassified", Case[]> = {
  widening: [
    ["a role gains read", "entities.Order.permissions.read", (m) => order(m).permissions.read.push("viewer")],
    ["delete becomes everyone's", "entities.Order.permissions.delete", (m) => (order(m).permissions.delete = "everyone")],
    ["a condition is dropped", "entities.Order.permissions.update", (m) => (order(m).permissions.update.staff = true)],
    ["a condition changes", "entities.Order.permissions.update", (m) => (order(m).permissions.update.staff = "status != 'x'")],
    ["a field opens up", "entities.Order.fields.margin.permissions.read", (m) => (order(m).fields.margin = "int")],
    ["a new role", "roles", (m) => m.roles.push("auditor")],
    ["a new entity with grants", "entities.Note", (m) => (m.entities.Note = { fields: { id: "uuid" }, permissions: { read: ["viewer"] } })],
    ["a new action", "entities.Order.actions.reset", (m) => (order(m).actions.reset = { roles: ["viewer"], run: { total: "0" } })],
    ["more roles for an action", "entities.Order.actions.bump.roles", (m) => order(m).actions.bump.roles.push("viewer")],
    ["more roles for a transition", "entities.Order.workflow.transitions.send.roles", (m) => order(m).workflow.transitions.send.roles.push("viewer")],
    ["a guard is removed", "entities.Order.workflow.transitions.send.when", (m) => delete order(m).workflow.transitions.send.when],
    ["a rule is removed", "entities.Order.rules.positive", (m) => delete order(m).rules],
    ["an invariant is removed", "entities.Order.invariants.limit", (m) => delete order(m).invariants],
    ["the read filter is removed", "entities.Order.readFilter", (m) => delete order(m).readFilter],
    ["a required field is relaxed", "entities.Order.fields.number.required", (m) => (order(m).fields.number = "string")],
    ["the model is opened", "access", (m) => delete m.access],
    ["a new policy", "policies", (m) => (m.policies = { onPlaced: { on: "Placed", run: "Order.bump", with: { amount: 1 } } })],
  ],
  breaking: [
    ["a field is removed", "entities.Order.fields.owner", (m) => delete order(m).fields.owner],
    ["a field is retyped", "entities.Order.fields.owner.type", (m) => (order(m).fields.owner = "int")],
    ["a required field without default", "entities.Order.fields.code", (m) => (order(m).fields.code = "string!")],
    ["a field becomes required", "entities.Order.fields.owner.required", (m) => (order(m).fields.owner = "string!")],
    ["an enum value is removed", "entities.Order.fields.priority.values", (m) => (order(m).fields.priority = "enum(low)")],
    ["a new rule", "entities.Order.rules.named", (m) => order(m).rules.push({ id: "named", message: "m", check: "number != ''" })],
    ["a value becomes unique", "entities.Order.fields.owner.unique", (m) => (order(m).fields.owner = "string unique")],
    ["an event is removed", "events.Placed", (m) => delete m.events.Placed],
  ],
  unclassified: [
    ["an action does something else", "entities.Order.actions.bump", (m) => (order(m).actions.bump.run = { total: "0" })],
    ["a computed field", "entities.Order.fields.copy", (m) => (order(m).fields.copy = { type: "int", compute: "total" })],
    ["a new reference", "entities.Order.fields.parent", (m) => (order(m).fields.parent = "ref(Order)")],
    ["an ownership field appears", "entities.Order.fields.createdBy", (m) => (order(m).fields.createdBy = "string")],
    ["a field stored in the column of another", "entities.Order.fields.Margin", (m) => (order(m).fields.Margin = "int")],
    ["a table name of another entity", "entities.order", (m) => (m.entities.order = { fields: { id: "uuid" } })],
    ["a new enum value", "entities.Order.fields.priority.values", (m) => (order(m).fields.priority = "enum(low, high, max)")],
    ["a default changes", "entities.Order.fields.status.default", (m) => (order(m).fields.status = "enum(draft, sent) = sent")],
    ["a rule checks something else", "entities.Order.rules.positive", (m) => (order(m).rules[0].check = "total >= -1")],
    ["a new query", "queries", (m) => (m.queries = { all: { from: "Order" } })],
    ["another timezone", "meta.timezone", (m) => (m.meta.timezone = "Asia/Jakarta")],
    ["an extension", "extensions", (m) => (m.extensions = { "x-host": { public: true } })],
    ["another app name", "app", (m) => (m.app = "other")],
  ],
};

const PUBLISHED_AT_ONCE: Case[] = [
  ["a new title and version", "meta.title", (m) => Object.assign(m.meta, { title: "Sales", version: "1.1.0" })],
  ["a description", "entities.Order.fields.owner.description", (m) => (order(m).fields.owner = { type: "string", description: "d" })],
  ["an optional field", "entities.Order.fields.note", (m) => (order(m).fields.note = "string")],
  ["a role loses delete", "entities.Order.permissions.delete", (m) => (order(m).permissions.delete = [])],
  ["a condition is added", "entities.Order.permissions.update", (m) => (order(m).permissions.update.admin = "status == 'draft'")],
  ["a narrower read filter", "entities.Order.readFilter", (m) => (order(m).readFilter = "status != 'sent' && total > 0")],
  ["an action guard", "entities.Order.actions.bump.when", (m) => (order(m).actions.bump.when = "status == 'draft'")],
];

const decide = (mutate: (model: Json) => void) => evaluatePublication({ model: changed(mutate), published });

describe("publication of a new model version (M1-K03)", () => {
  for (const [level, cases] of Object.entries(HELD)) {
    it.each(cases)(`holds as ${level}: %s`, (_name, path, mutate) => {
      const result = decide(mutate);
      expect(result.status).toBe("needs-approval");
      expect(result.decision).toBe("hold");
      const found = result.findings.filter((one) => one.level === (level as ImpactLevel) && one.path.startsWith(path));
      expect(found, JSON.stringify(result.findings)).not.toHaveLength(0);
    });
  }

  it.each(PUBLISHED_AT_ONCE)("publishes without approval: %s", (_name, _path, mutate) => {
    const result = decide(mutate);
    expect(result.findings.filter((one) => one.level !== "safe" && one.level !== "restricting")).toEqual([]);
    expect(result).toMatchObject({ decision: "publish", status: "safe" });
  });

  it("publishes an unchanged model and reports nothing", () => {
    expect(evaluatePublication({ model: baseModel(), published })).toMatchObject({ status: "unchanged", findings: [] });
  });

  it("reports the changes of diffModels next to the findings", () => {
    const result = decide((m) => delete order(m).fields.owner);
    expect(result.changes.map((change) => change.path)).toContain("entities.Order.fields.owner");
  });
});

describe("approval of a held publication", () => {
  const model = changed((m) => order(m).permissions.read.push("viewer"));
  const held = evaluatePublication({ model, published });
  const approval = { candidate: held.candidate!.identity.key, baseline: published.identity.key };

  it("publishes exactly the approved candidate over the approved baseline", () => {
    expect(evaluatePublication({ model, published, approval })).toMatchObject({ decision: "publish", status: "approved" });
  });

  it("does not carry over to another candidate or another baseline", () => {
    const other = changed((m) => (order(m).permissions.delete = "everyone"));
    expect(evaluatePublication({ model: other, published, approval }).decision).toBe("hold");
    const moved = compiled(changed((m) => (m.meta.version = "1.0.1")));
    expect(evaluatePublication({ model, published: moved, approval }).decision).toBe("hold");
  });

  it("is needed for a first publication", () => {
    const first = evaluatePublication({ model: baseModel(), published: null });
    expect(first).toMatchObject({ decision: "hold", status: "needs-approval", baseline: null });
    const yes = { candidate: first.candidate!.identity.key, baseline: null };
    expect(evaluatePublication({ model: baseModel(), published: null, approval: yes }).status).toBe("approved");
    expect(evaluatePublication({ model: baseModel(), published, approval: yes }).status).toBe("unchanged");
  });

  it("cannot replace a published model that is missing, altered or of an unknown format", () => {
    const altered = structuredClone(published);
    altered.kir.entities.Order!.permissions = {};
    const unknown = structuredClone(published);
    unknown.kir.kir = "9.9";
    for (const bad of [undefined as never, altered, unknown]) {
      expect(evaluatePublication({ model, published: bad, approval })).toMatchObject({ decision: "hold", status: "rejected" });
    }
  });
});
