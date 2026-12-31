import { describe, expect, it } from "vitest";
import { compile, generateJSONSchema, generateOpenAPI, generateUIDL } from "../src/index.js";

const model = compile({
  kerangka: "0.1",
  app: "file-reference-model",
  entities: {
    Asset: {
      fields: {
        id: "string!",
        title: "string!",
        cover: "file",
        gallery: "list<file> >= 1 <= 4",
      },
    },
  },
  views: {
    assetList: { list: "Asset", columns: ["id", "cover", "gallery"] },
    assetForm: { form: "Asset", sections: [["title", "cover", "gallery"]] },
  },
} as never);

describe("typed file references (M2-K06, U11/U40/U63)", () => {
  it("compiles file and list<file> as ID references without URL or storage metadata", () => {
    expect(model.entities.Asset?.fields.cover).toMatchObject({ type: "file" });
    expect(model.entities.Asset?.fields.gallery).toMatchObject({
      type: "list",
      element: { type: "file", required: true },
      min: 1,
      max: 4,
    });
    const jsonSchema = generateJSONSchema(model).$defs as Record<string, { properties: Record<string, unknown> }>;
    expect(jsonSchema.Asset?.properties.cover).toMatchObject({
      type: "string",
      "x-kerangka-file-ref": true,
    });
    expect(jsonSchema.Asset?.properties.gallery).toMatchObject({
      type: "array",
      items: { type: "string", "x-kerangka-file-ref": true },
      minItems: 1,
      maxItems: 4,
    });
    const api = generateOpenAPI(model) as { components: { schemas: Record<string, { properties?: Record<string, unknown> }> } };
    expect(api.components.schemas.Asset?.properties?.cover).toMatchObject({ type: "string", "x-kerangka-file-ref": true });
  });

  it("omits file references from generic UIDL list and form projections", () => {
    const docs = generateUIDL(model);
    const list = docs.assetList!;
    const form = docs.assetForm!;
    const listJson = JSON.stringify(list);
    const formJson = JSON.stringify(form);
    expect(listJson).not.toContain("cover");
    expect(listJson).not.toContain("gallery");
    expect(formJson).not.toContain("cover");
    expect(formJson).not.toContain("gallery");
    expect(formJson).not.toContain("objectKey");
    expect(formJson).not.toContain("url");
  });
});
