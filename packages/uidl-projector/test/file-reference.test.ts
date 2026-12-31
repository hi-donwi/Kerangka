import { compile } from "@kerangka/compiler";
import { describe, expect, it } from "vitest";
import { RecipeProjector } from "../src/project.js";

const kir = compile({
  kerangka: "0.1",
  app: "file-reference-screen",
  entities: {
    Asset: {
      fields: {
        id: "string!",
        title: "string",
        cover: "file",
        gallery: "list<file>",
      },
    },
  },
  views: {
    assetList: { list: "Asset", columns: ["id", "cover", "gallery"] },
    assetForm: { form: "Asset", sections: [["title", "cover", "gallery"]] },
  },
} as never);

describe("FileRef screen projection (M2-K06, U11/U40/U63)", () => {
  it("omits file fields from generic lists and forms, including record state", () => {
    const projector = new RecipeProjector(kir);
    const list = JSON.stringify(projector.list("assetList"));
    const form = JSON.stringify(projector.form("assetForm", {
      id: "asset-1",
      version: 1,
      data: {
        id: "asset-1",
        title: "Synthetic",
        cover: { id: "file-1", objectKey: "private/path", url: "https://example.invalid/file" },
        gallery: [{ id: "file-2", objectKey: "private/list", url: "https://example.invalid/list" }],
      },
    }));
    expect(list).not.toContain("cover");
    expect(list).not.toContain("gallery");
    expect(form).not.toContain("cover");
    expect(form).not.toContain("gallery");
    expect(form).not.toContain("objectKey");
    expect(form).not.toContain("https://");
  });
});
