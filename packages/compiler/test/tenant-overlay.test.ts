import { describe, expect, it } from "vitest";
import { analyzeImpact, evaluateTenantOverlay, MAX_TENANT_FIELDS } from "../src/index.js";
import { baseModel, changed, compiled, type Json } from "./registry-fixtures.js";

const base = compiled(baseModel()).identity.key;
const overlaid = (order: Json, rest: Json = {}) =>
  evaluateTenantOverlay({ base: baseModel(), overlay: { base, entities: { Order: order }, ...rest } });

describe("a tenant overlay", () => {
  it("adds a title, a description and optional fields, and changes nothing else", () => {
    const decision = overlaid({
      descriptions: { number: "Nomor pesanan", total: "Total" },
      fields: { x_color: "enum(red, blue) = red", x_note: { type: "string <= 80", description: "Catatan" } },
    }, { title: "Bengkel A" });
    expect(decision).toMatchObject({ ok: true, base });
    const { kir, identity } = decision.model!;
    const shared = compiled(baseModel()).kir;
    expect(identity.key).not.toBe(base);
    expect(kir.meta.title).toBe("Bengkel A");
    expect(kir.entities.Order!.fields.number).toEqual({ ...shared.entities.Order!.fields.number, description: "Nomor pesanan" });
    expect(kir.entities.Order!.fields.total).toEqual({ ...shared.entities.Order!.fields.total, description: "Total" });
    expect(kir.entities.Order!.fields.x_note).toMatchObject({ type: "string", max: 80, required: false, description: "Catatan" });
    expect({ ...kir.entities.Order, fields: null }).toEqual({ ...shared.entities.Order, fields: null });
    expect(analyzeImpact(shared, kir).every((one) => one.level === "safe")).toBe(true);
  });

  it("serves the shared model itself when it is empty", () => {
    expect(evaluateTenantOverlay({ base: baseModel(), overlay: { base } })).toMatchObject({ ok: true, model: { identity: { key: base } } });
  });

  it.each<[string, Json]>([
    ["a role", { permissions: { read: ["viewer"] } }],
    ["a rule", { rules: [] }],
    ["an action", { actions: {} }],
    ["a read filter", { readFilter: "true" }],
    ["a field permission", { fields: { x_a: { type: "string", permissions: { read: "everyone" } } } }],
    ["a computed field", { fields: { x_a: { type: "int", compute: "total" } } }],
    ["a required field", { fields: { x_a: "string!" } }],
    ["a unique field", { fields: { x_a: "string unique" } }],
    ["a reference", { fields: { x_a: "ref(Order)" } }],
    ["a type that does not exist", { fields: { x_a: "constructor" } }],
    ["a field that the shared model has", { fields: { total: "int" } }],
    ["a name of the shared model", { fields: { discount: "int" } }],
    ["a field stored in the column of another", { fields: { x_a: "int", x_A: "int" } }],
    ["a text for an unknown field", { descriptions: { constructor: "x" } }],
    ["a text that is none", { descriptions: { total: { $bind: "x" } } }],
    ["too many fields", { fields: Object.fromEntries(Array.from({ length: MAX_TENANT_FIELDS + 1 }, (_, i) => [`x_f${i}`, "int"])) }],
  ])("refuses %s", (_, order) => {
    const decision = overlaid(order);
    expect(decision.ok).toBe(false);
    expect(decision.model).toBeUndefined();
  });

  it("refuses another entity, unknown keys and values that are no overlay", () => {
    const refused: unknown[] = [
      { base, entities: { Secret: {} } }, { base, entities: { constructor: {} } }, { base, access: "open" },
      { base, roles: ["admin"] }, { entities: {} }, null, undefined, [], "x_a",
    ];
    for (const overlay of refused) expect(evaluateTenantOverlay({ base: baseModel(), overlay }).ok).toBe(false);
  });

  it("holds a tenant back until its overlay is evaluated for the new shared model", () => {
    const next = changed((model) => (model.entities.Order.fields.note = "string"));
    const overlay = { base, entities: { Order: { fields: { x_note: "string" } } } };
    expect(evaluateTenantOverlay({ base: next, overlay })).toMatchObject({ ok: false, diagnostics: [{ path: "base" }] });
    const moved = evaluateTenantOverlay({ base: next, overlay: { ...overlay, base: compiled(next).identity.key } });
    expect(moved.model!.kir.entities.Order!.fields).toHaveProperty("x_note");
  });

  it("refuses an overlay when the shared model already uses the prefix", () => {
    const next = changed((model) => (model.entities.Order.fields.x_note = "string"));
    const overlay = { base: compiled(next).identity.key, entities: { Order: { fields: { x_a: "string" } } } };
    expect(evaluateTenantOverlay({ base: next, overlay }).ok).toBe(false);
  });

  it("reads a shared model from its text and never throws on a broken one", () => {
    const text = JSON.stringify(baseModel());
    expect(evaluateTenantOverlay({ base: text, overlay: { base } }).ok).toBe(true);
    expect(evaluateTenantOverlay({ base: "{", overlay: { base } })).toMatchObject({ ok: false, base: null });
  });
});
