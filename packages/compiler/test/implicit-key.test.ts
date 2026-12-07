/**
 * Which field identifies a record when the model declares no `key` (PLAN.md section 5). An
 * optional unique field was taken too, so a record saved without it was given a generated id in
 * that field, and the SQL schema made it the primary key.
 */

import { describe, expect, it } from "vitest";
import { compile, generateDDL } from "../src/index.js";

const keyOf = (fields: Record<string, string>, key?: string) =>
  compile({
    kerangka: "0.1",
    app: "implicit-key",
    entities: { Thing: { ...(key ? { key } : {}), fields } },
  } as never).entities.Thing!.key;

describe("the key of an entity that declares none", () => {
  it("is a required unique field where there is no id", () => {
    expect(keyOf({ sku: "string! unique", name: "string" })).toBe("sku");
  });

  it("is not an optional unique field", () => {
    expect(keyOf({ name: "string!", mail: "email unique" })).toBe("id");
  });

  it("passes over an optional unique field to a required one", () => {
    expect(keyOf({ mail: "email unique", code: "string! unique" })).toBe("code");
  });

  it("is id where the entity declares one", () => {
    expect(keyOf({ id: "string!", sku: "string! unique" })).toBe("id");
  });

  it("is what the model says where it says", () => {
    expect(keyOf({ mail: "email unique" }, "mail")).toBe("mail");
  });

  it("leaves an optional unique field a unique column beside an id primary key", () => {
    const kir = compile({
      kerangka: "0.1",
      app: "implicit-key",
      entities: { Thing: { fields: { name: "string!", mail: "email unique" } } },
    } as never);
    const ddl = generateDDL(kir, { dialect: "postgres" });
    expect(ddl).toContain('"id" TEXT NOT NULL');
    expect(ddl).toContain('"mail" TEXT UNIQUE');
    expect(ddl).toContain('PRIMARY KEY ("id")');
  });
});
