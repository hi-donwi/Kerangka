import { describe, expect, it } from "vitest";
import { analyzeImpact, type KIRDocument } from "../src/index.js";
import { baseModel, compiled, type Json } from "./registry-fixtures.js";

/** Every object and value of a document, by its path. */
function paths(value: unknown, at: string[] = []): string[][] {
  if (value === null || typeof value !== "object") return [at];
  return [at, ...Object.entries(value).flatMap(([key, child]) => paths(child, [...at, key]))];
}

function edited(kir: KIRDocument, path: string[], edit: (parent: any, key: string) => void): KIRDocument {
  const copy = structuredClone(kir) as any;
  const parent = path.slice(0, -1).reduce((node, key) => node[key], copy);
  edit(parent, path.at(-1)!);
  return copy;
}

const other = (value: unknown): unknown =>
  typeof value === "boolean" ? !value : typeof value === "number" ? value + 1 : typeof value === "string" ? `${value}_x` : "x";

describe("no difference between two KIR documents goes unreported", () => {
  const model: Json = baseModel();
  model.queries = { drafts: { from: "Order", where: "status == 'draft'" } };
  const kir = compiled(model).kir;
  const every = paths(kir).filter((path) => path.length > 0 && path.join(".") !== "meta.compiledAt");

  /** A document too broken to analyze throws, which holds publication and so is not silent. */
  const silent = (candidate: KIRDocument) => {
    try {
      return analyzeImpact(kir, candidate).length === 0;
    } catch (error) {
      expect(error).toBeInstanceOf(TypeError);
      return false;
    }
  };

  it("reports every changed value", () => {
    const missed = every.filter((path) => {
      const value = path.reduce((node: any, key) => node[key], kir as any);
      if (value !== null && typeof value === "object") return false;
      return silent(edited(kir, path, (parent, key) => (parent[key] = other(value))));
    });
    expect(missed.map((path) => path.join("."))).toEqual([]);
  });

  it("reports every removed key and item", () => {
    const missed = every.filter((path) =>
      silent(edited(kir, path, (parent, key) => (Array.isArray(parent) ? parent.splice(Number(key), 1) : delete parent[key])))
    );
    expect(missed.map((path) => path.join("."))).toEqual([]);
  });

  it("holds every unknown key, at every depth", () => {
    const objects = paths(kir).filter((path) => {
      const node = path.reduce((value: any, key) => value[key], kir as any);
      // A new name in `events` is a new event, which may be published.
      return node !== null && typeof node === "object" && !Array.isArray(node) && path.join(".") !== "events";
    });
    const published = objects.filter((path) => {
      const candidate = structuredClone(kir) as any;
      path.reduce((node, key) => node[key], candidate).zzUnknown = { any: true };
      return !analyzeImpact(kir, candidate).some((one) => !["safe", "restricting"].includes(one.level));
    });
    expect(published.map((path) => path.join("."))).toEqual([]);
  });
});
