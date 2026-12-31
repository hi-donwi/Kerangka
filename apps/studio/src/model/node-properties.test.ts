import { describe, expect, it } from "vitest";
import { normalizeNodeResponsive, type UIDLNode } from "uidl-runtime";
import { applyDraftOperations, sourceRevision, type DraftOperation, type SourceSnapshot } from "../../../../packages/studio-server/src/index.js";
import type { EditorCatalog } from "../../../../packages/studio-server/src/editor-catalog.js";
import { editorCatalog } from "../editor-catalog";
import { editedAsJson, pageNodes, parseGroup, parseProp, parseStyle, styleAt, styleOperation, stylesAt } from "./node-properties";

const text: UIDLNode = { id: "title", type: "Text", props: { value: "Hello" }, style: { padding: "p-4", gap: { base: "gap-2", lg: "gap-6" } }, responsive: { padding: { md: "p-6" } } };
const page = {
  version: "1.0",
  id: "help",
  name: "Help",
  root: { id: "root", type: "Container", children: [text], slots: { header: [{ id: "head", type: "Text" }] } },
};

/** The catalog as the host reads it: the JSON the build wrote. */
const catalog = JSON.parse(JSON.stringify(editorCatalog())) as EditorCatalog;

/** Send one operation through the real host edit and read the node back. */
function applied(operation: DraftOperation): UIDLNode {
  const sources = {
    "app.kerangka.json": { format: "json" as const, text: '{"kerangka":"0.1","app":"probe"}' },
    "help.uidl.json": { format: "json" as const, text: JSON.stringify(page, null, 2) },
  };
  const snapshot: SourceSnapshot = { entry: "app.kerangka.json", revision: sourceRevision(sources), sources, excluded: 0 };
  const result = applyDraftOperations(snapshot, { expectedRevision: snapshot.revision, operations: [operation] }, { catalog });
  expect(result.applied, JSON.stringify(result.diagnostics)).toHaveLength(1);
  return pageNodes(JSON.parse(result.sources["help.uidl.json"]!.text)).find((item) => item.node.id === "title")!.node;
}

const set = (field: string, breakpoint: string, value: unknown) => applied(styleOperation("help.uidl.json", text, { field, breakpoint, value }));

describe("page nodes", () => {
  it("lists children and slots in reading order with their depth", () => {
    expect(pageNodes(page).map((item) => [item.node.id, item.depth])).toEqual([["root", 0], ["title", 1], ["head", 1]]);
    expect(pageNodes({ root: "not a node" })).toEqual([]);
  });
});

describe("styles", () => {
  it("reads a style where the node keeps it, at each breakpoint", () => {
    expect(stylesAt(text, "base")).toEqual([{ field: "gap", value: "gap-2" }, { field: "padding", value: "p-4" }]);
    expect(styleAt(text, "padding", "md")).toBe("p-6");
    expect(styleAt(text, "gap", "lg")).toBe("gap-6");
    expect(styleAt(text, "gap", "md")).toBeUndefined();
  });

  it("takes text or a number as the runtime's schema asks, and says why it refuses", () => {
    expect(parseStyle("padding", " p-8 ")).toEqual({ value: "p-8" });
    expect(parseStyle("opacity", "50")).toEqual({ value: 50 });
    expect(parseStyle("flexDirection", "sideways")).toHaveProperty("problem");
    expect(parseStyle("padding", "  ")).toHaveProperty("problem");
  });

  it("writes each breakpoint in the shape the runtime draws", () => {
    for (const [field, breakpoint] of [["padding", "base"], ["padding", "md"], ["padding", "xl"], ["gap", "base"], ["gap", "md"], ["margin", "sm"]] as const) {
      const node = set(field, breakpoint, "x-1");
      expect(styleAt(node, field, breakpoint)).toBe("x-1");
      const drawn = normalizeNodeResponsive(node).style?.[field];
      expect(typeof drawn === "object" ? (drawn as Record<string, unknown>)[breakpoint] : drawn).toBe("x-1");
    }
  });

  it("removes one breakpoint and keeps the others, with no empty object left behind", () => {
    expect(set("gap", "lg", null).style?.gap).toEqual({ base: "gap-2" });
    const node = set("padding", "md", null);
    expect(node.responsive).toBeUndefined();
    expect(node.style?.padding).toBe("p-4");
  });
});

describe("property groups", () => {
  it("accepts what the runtime's schema accepts", () => {
    expect(parseGroup("visibility", '{"breakpoints":["mobile"]}')).toEqual({ value: { breakpoints: ["mobile"] } });
    expect(parseGroup("repeat", '{"dataSource":"data.items","maxItems":10}')).toHaveProperty("value");
  });

  it("refuses text that is not JSON, a wrong shape, and an unknown key", () => {
    expect(parseGroup("visibility", "{")).toEqual({ problem: "Enter valid JSON for this value." });
    expect(parseGroup("bindings", "[]")).toEqual({ problem: "Enter a JSON object." });
    expect(parseGroup("visibility", '{"script":"alert(1)"}')).toHaveProperty("problem");
    expect(parseGroup("repeat", '{"maxItems":100000}')).toHaveProperty("problem");
  });
});

describe("component props", () => {
  it("retains literal strings instead of opportunistic JSON coercion", () => {
    expect(parseProp({ name: "label", type: "string" }, "false")).toEqual({ value: "false" });
  });

  it("validates enum, numeric, boolean and structured inputs", () => {
    expect(parseProp({ name: "size", type: "enum", values: ["small", "large"] }, "large")).toEqual({ value: "large" });
    expect(parseProp({ name: "size", type: "enum", values: ["small"] }, "other")).toHaveProperty("problem");
    expect(parseProp({ name: "min", type: "number" }, "1.5")).toEqual({ value: 1.5 });
    expect(parseProp({ name: "disabled", type: "boolean" }, "false")).toEqual({ value: false });
    expect(parseProp({ name: "rows", type: "array" }, "{}")).toHaveProperty("problem");
    expect(parseProp({ name: "rows", type: "array" }, "[]")).toEqual({ value: [] });
    expect(parseProp({ name: "style", type: "object" }, "{")).toEqual({ problem: "Enter valid JSON for this value." });
  });

  it("preserves explicit binding values and edits them as JSON", () => {
    const prop = { name: "value", type: "string", bindable: true } as const;
    expect(parseProp(prop, '{"$bind":"state.title"}', true)).toEqual({ value: { $bind: "state.title" } });
    expect(editedAsJson(prop, { $bind: "state.title" })).toBe(true);
    expect(editedAsJson(prop, "Hello")).toBe(false);
  });
});
