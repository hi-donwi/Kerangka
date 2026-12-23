import { describe, expect, it } from "vitest";
import { compile, declaredKeys, declaredStoreRules, declaredUniques } from "../src/index.js";

const kir = compile({
  kerangka: "0.1",
  app: "store-rules",
  entities: {
    // The first unique field becomes the key, so `code` is the identity and `email` is a constraint.
    Contact: { fields: { code: "string! unique", email: "string unique", name: "string!" } },
    Note: { fields: { id: "string!", title: "string unique", contact: "ref(Contact)" } },
    Tag: { fields: { label: "string!" } },
  },
} as never);

describe("declaredKeys", () => {
  it("names the key of every entity, id when the model says nothing else", () => {
    expect(declaredKeys(kir)).toEqual({ Contact: "code", Note: "id", Tag: "id" });
  });
});

describe("declaredUniques", () => {
  it("lists the unique fields that are not the key, in declaration order", () => {
    expect(declaredUniques(kir)).toEqual([
      { entity: "Contact", field: "email" },
      { entity: "Note", field: "title" },
    ]);
  });
});

describe("declaredStoreRules", () => {
  it("bundles references, unique fields and keys as the options of a memory store", () => {
    expect(declaredStoreRules(kir)).toEqual({
      references: [{ entity: "Note", field: "contact", target: "Contact" }],
      uniques: [
        { entity: "Contact", field: "email" },
        { entity: "Note", field: "title" },
      ],
      keys: { Contact: "code", Note: "id", Tag: "id" },
      multitenant: false,
    });
    expect(declaredStoreRules({ ...kir, multitenancy: { strategy: "discriminator" } }).multitenant).toBe(true);
  });
});
