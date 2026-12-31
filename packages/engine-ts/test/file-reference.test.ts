import { compile } from "@kerangka/compiler";
import { describe, expect, it } from "vitest";
import { loadEngine } from "../src/index.js";

const kir = compile({
  kerangka: "0.1",
  app: "file-reference-engine",
  entities: {
    Asset: {
      fields: {
        id: "string!",
        cover: "file",
        gallery: "list<file>",
      },
    },
  },
} as never);

describe("file reference validation (M2-K06, U11/U40/U63)", () => {
  it("denies file IDs without a request-scoped verifier", () => {
    const result = loadEngine(kir).validate("Asset", { id: "a1", cover: "file-1", gallery: ["file-2"] });
    expect(result.errors.map(({ code, field }) => ({ code, field }))).toEqual([
      { code: "REFERENCE_NOT_FOUND", field: "cover" },
      { code: "REFERENCE_NOT_FOUND", field: "gallery.0" },
    ]);
  });

  it("accepts only verified IDs and refuses full FileRef objects", () => {
    const engine = loadEngine(kir, { fileRefVerifier: { verifyFileRef: (id) => id === "file-clean" } });
    expect(engine.validate("Asset", { id: "a1", cover: "file-clean", gallery: ["file-clean"] }).valid).toBe(true);
    expect(engine.validate("Asset", { id: "a1", cover: "file-blocked", gallery: [] }).errors).toMatchObject([
      { code: "REFERENCE_NOT_FOUND", field: "cover" },
    ]);
    expect(engine.validate("Asset", {
      id: "a1",
      cover: { id: "file-clean", objectKey: "private/path", url: "https://example.invalid/file" },
      gallery: [],
    }).errors).toMatchObject([{ code: "TYPE_MISMATCH", field: "cover" }]);
  });

  it("treats verifier exceptions as denied references", () => {
    const engine = loadEngine(kir, { fileRefVerifier: { verifyFileRef: () => { throw new Error("lookup failed"); } } });
    expect(engine.validate("Asset", { id: "a1", cover: "file-1" }).errors).toMatchObject([
      { code: "REFERENCE_NOT_FOUND", field: "cover" },
    ]);
  });
});
