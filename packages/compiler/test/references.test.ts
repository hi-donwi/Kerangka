import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { compile, declaredReferences, generateDDL, type KIRDocument } from "../src/index.js";

describe("declaredReferences", () => {
  const examplesDir = resolve(__dirname, "../../../examples");

  it("lists every ref field of a model with its entity, field and target", () => {
    const kir = compile(readFileSync(resolve(examplesDir, "invoicing.kerangka.json"), "utf8"));
    const found = declaredReferences(kir);
    expect(found).toContainEqual({ entity: "Invoice", field: "customer", target: "Customer" });
    for (const rule of found) {
      expect(kir.entities[rule.entity]?.fields?.[rule.field]?.type).toBe("ref");
      expect(kir.entities[rule.target]).toBeDefined();
    }
  });

  it("agrees with the foreign keys the DDL generator writes", () => {
    const kir = compile(readFileSync(resolve(examplesDir, "invoicing.kerangka.json"), "utf8"));
    const ddl = generateDDL(kir, { dialect: "sqlite" });
    expect(ddl.match(/FOREIGN KEY/g)?.length ?? 0).toBe(declaredReferences(kir).length);
  });

  it("leaves out a reference whose target is not an entity of the model", () => {
    const kir = {
      entities: {
        Order: { fields: { customer: { type: "ref", target: "ordering:Customer" }, note: { type: "string" } } },
      },
    } as unknown as KIRDocument;
    expect(declaredReferences(kir)).toEqual([]);
  });

  it("returns nothing for a model without entities", () => {
    expect(declaredReferences({} as unknown as KIRDocument)).toEqual([]);
  });
});
