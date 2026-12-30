import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { evaluatePublication, isIntactModel, validateModel } from "../src/index.js";
import { baseModel, changed, compiled, type Json } from "./registry-fixtures.js";

afterEach(() => vi.restoreAllMocks());

const rejectionOf = (model: Json | string, maxBytes?: number) => {
  const result = evaluatePublication({ model, published: null, maxBytes });
  expect(result).toMatchObject({ decision: "hold", status: "rejected" });
  expect(result.candidate).toBeUndefined();
  return result.diagnostics.map((one) => one.code);
};

describe("identity of a compiled model", () => {
  it("is the same for the same content, however its keys are ordered and whenever it is compiled", () => {
    vi.useFakeTimers({ now: new Date("2027-01-01T00:00:00Z") });
    const first = compiled(baseModel());
    vi.setSystemTime(new Date("2027-02-01T00:00:00Z"));
    const reversed = Object.fromEntries(Object.entries(baseModel()).reverse());
    const second = compiled(reversed);
    vi.useRealTimers();
    expect(first.kir.meta.compiledAt).not.toBe(second.kir.meta.compiledAt);
    expect(second.identity).toEqual(first.identity);
  });

  it("differs between versions, and between two contents under one version label", () => {
    const one = compiled(baseModel()).identity;
    const relabelled = compiled(changed((m) => (m.meta.version = "2.0.0"))).identity;
    const rewritten = compiled(changed((m) => m.entities.Order.permissions.read.push("viewer"))).identity;
    expect(new Set([one.key, relabelled.key, rewritten.key]).size).toBe(3);
    expect(rewritten.modelVersion).toBe(one.modelVersion);
    expect(one.key).toBe(`kir-0.1:registry-demo@1.0.0:sha256-${one.hash}`);
  });

  it("names the packages the model was compiled with", () => {
    const plain = compiled(baseModel()).identity;
    const withPack = compiled(changed((m) => (m.packages = { "@kerangka/erp-core": "^0.1" }))).identity;
    expect(plain.dependencies.map((one) => one.name)).toEqual(["@kerangka/std"]);
    expect(withPack.dependencies.map((one) => one.name)).toEqual(["@kerangka/erp-core", "@kerangka/std"]);
    expect(withPack.dependencies.every((one) => one.integrity.startsWith("sha256-"))).toBe(true);
    expect(withPack.key).not.toBe(plain.key);
  });

  it("stays intact when the host stores the model as JSON", () => {
    expect(isIntactModel(JSON.parse(JSON.stringify(compiled(baseModel()))))).toBe(true);
  });

  it("does not change the submitted object", () => {
    const model = baseModel();
    compiled(model);
    expect(model).toEqual(baseModel());
  });
});

describe("a submission that is held because it cannot be trusted", () => {
  it.each([
    ["an unknown package", { "@missing/pack": "^1.0.0" }, "PACKAGE_NOT_FOUND"],
    ["a package of a folder", { "@acme/local": "file:../.." }, "PACKAGE_NOT_FOUND"],
    ["a version that is not shipped", { "@kerangka/erp-core": "^9.0.0" }, "PACKAGE_VERSION_MISMATCH"],
    ["a standard library that is not shipped", { "@kerangka/std": "^9.0.0" }, "PACKAGE_VERSION_MISMATCH"],
  ])("rejects %s", (_name, packages, code) => {
    expect(rejectionOf(changed((m) => (m.packages = packages)))).toEqual([code]);
  });

  it("rejects context files, unknown languages, unknown keys and values that JSON cannot keep", () => {
    expect(rejectionOf(changed((m) => (m.contexts = ["billing"])))).toEqual(["CONTEXT_NOT_FOUND"]);
    expect(rejectionOf(changed((m) => (m.kerangka = "9.9")))).toEqual(["SCHEMA_INVALID"]);
    expect(rejectionOf(changed((m) => (m.entities.Order.feilds = {})))).toContain("UNKNOWN_KEY");
    expect(rejectionOf(changed((m) => (m.entities.Order.fields.total = { type: "int", default: Infinity })))).toEqual(["SCHEMA_INVALID"]);
    const yaml = "kerangka: '0.1'\napp: a\nentities:\n  A:\n    fields:\n      n: { type: int, default: .inf }\n";
    expect(rejectionOf(yaml)).toEqual(["SCHEMA_INVALID"]);
  });

  it("rejects text that is no document, with the position of a syntax error", () => {
    expect(rejectionOf("{ not json")).toEqual(["PARSE_ERROR"]);
    expect(rejectionOf("- a list")).toEqual(["SCHEMA_INVALID"]);
    expect(validateModel("kerangka: '0.1'\napp: [unclosed\n").diagnostics[0]!.line).toBeGreaterThan(1);
  });

  it("rejects a model over the size limit", () => {
    expect(rejectionOf(baseModel(), 100)).toEqual(["SCHEMA_INVALID"]);
  });

  it("is not approved by naming it", () => {
    const model = changed((m) => (m.packages = { "@missing/pack": "1.0.0" }));
    const approval = { candidate: compiled(baseModel()).identity.key, baseline: null };
    expect(evaluatePublication({ model, published: null, approval }).decision).toBe("hold");
  });
});

describe("portability", () => {
  const src = fileURLToPath(new URL("../src/", import.meta.url));
  const packages = fileURLToPath(new URL("../../", import.meta.url));

  /** The files and packages that the registry loads, followed from its entry. */
  function loaded(file: string, seen = new Set<string>(), external = new Set<string>()) {
    if (seen.has(file)) return { seen, external };
    seen.add(file);
    const source = readFileSync(file, "utf8");
    const statements = source.matchAll(/^(?:import|export)\s+(?!type\b)(?:[^;'"]*?\sfrom\s+)?["']([^"']+)["']/gm);
    for (const [, specifier] of statements) {
      if (specifier!.startsWith(".")) loaded(new URL(specifier!.replace(/\.js$/, ".ts"), `file://${file}`).pathname, seen, external);
      else if (specifier!.startsWith("@kerangka/")) loaded(`${packages}${specifier!.slice(10)}/src/index.ts`, seen, external);
      else external.add(specifier!);
    }
    return { seen, external };
  }

  it("imports no Node module and nothing but the YAML parser from outside the workspace", () => {
    const { seen, external } = loaded(`${src}registry/index.ts`);
    expect(seen.size).toBeGreaterThan(20);
    expect([...external]).toEqual(["yaml"]);
  });

  it("decides without asking the runtime for a filesystem", () => {
    const asked = vi.spyOn(process, "getBuiltinModule");
    const model = changed((m) => (m.packages = { "@kerangka/erp-core": "^0.1" }));
    expect(evaluatePublication({ model, published: compiled(baseModel()) }).candidate).toBeDefined();
    expect(asked.mock.calls.flat()).not.toContain("node:fs");
    expect(asked.mock.calls.flat()).not.toContain("node:path");
  });

  it("works where the runtime has no Node modules at all", () => {
    const expected = compiled(baseModel()).identity;
    vi.spyOn(process, "getBuiltinModule").mockReturnValue(undefined as never);
    expect(compiled(baseModel()).identity).toEqual(expected);
  });

  const examples = fileURLToPath(new URL("../../../examples/", import.meta.url));
  it.each(readdirSync(examples).filter((name) => name.endsWith(".kerangka.json")))("accepts the reference model %s", (name) => {
    const validation = validateModel(readFileSync(`${examples}${name}`, "utf8"));
    expect(validation.diagnostics.filter((one) => one.severity === "error")).toEqual([]);
    expect(validation.ok).toBe(true);
  });
});
