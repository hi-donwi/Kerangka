import { describe, expect, it } from "vitest";
import { applyDraftOperations, sourceRevision, type DraftOperation, type SourceSnapshot } from "../src/index.js";
import type { EditorCatalog } from "../src/editor-catalog.js";

/** The property groups of a page node: what the host writes, takes away, and refuses. */
const page = `{
  "version": "1.0", "id": "help", "name": "Help",
  "root": {
    "id": "root", "type": "Container",
    "children": [
      { "id": "title", "type": "Text", "style": { "gap": "gap-2" }, "responsive": { "gap": { "md": "gap-4" } }, "bindings": { "value": "state.title" } }
    ]
  }
}
`;

const catalog: EditorCatalog = {
  components: {},
  themes: [],
  nodeProperties: [
    { key: "style", allowedKeys: ["gap", "padding"], breakpoints: ["base", "md"] },
    { key: "responsive", allowedKeys: ["gap", "padding"], breakpoints: ["base", "md"] },
    { key: "visibility", allowedKeys: ["condition", "breakpoints"] },
    { key: "bindings", bounds: { maxEntries: 2 } },
  ],
};

function apply(operation: DraftOperation) {
  const sources = {
    "app.kerangka.json": { format: "json" as const, text: '{"kerangka":"0.1","app":"probe"}' },
    "help.uidl.json": { format: "json" as const, text: page },
  };
  const before: SourceSnapshot = { entry: "app.kerangka.json", revision: sourceRevision(sources), sources, excluded: 0 };
  const result = applyDraftOperations(before, { expectedRevision: before.revision, operations: [operation] }, { catalog });
  const text = result.sources["help.uidl.json"]!.text;
  return { result, text, node: JSON.parse(text).root.children[0] };
}

const at = { source: "help.uidl.json", node: "title" };

function refused(operation: DraftOperation, message: string) {
  const { result, text } = apply(operation);
  expect(result.applied).toEqual([]);
  expect(result.diagnostics.map((item) => [item.code, item.message])).toContainEqual(["STUDIO_UIDL_PROPERTY", message]);
  expect(text).toBe(page);
}

describe("property groups of a page node", () => {
  it("writes a whole group and leaves the rest of the source as it was", () => {
    const value = { breakpoints: ["mobile"] };
    const { node, text } = apply({ op: "uidlSetNodeGroup", ...at, group: "visibility", value });
    expect(node.visibility).toEqual(value);
    expect(text).toContain('"version": "1.0", "id": "help", "name": "Help"');
    expect(apply({ op: "uidlSetNodeGroup", ...at, group: "bindings", value: { label: "state.label" } }).node.bindings).toEqual({ label: "state.label" });
  });

  it("takes a value away with the objects it leaves empty, and nothing else", () => {
    expect(apply({ op: "uidlSetNodeGroup", ...at, group: "bindings", value: null }).node).not.toHaveProperty("bindings");
    expect(apply({ op: "uidlSetNodeStyle", ...at, field: "gap", value: null }).node).toEqual({
      id: "title",
      type: "Text",
      responsive: { gap: { md: "gap-4" } },
      bindings: { value: "state.title" },
    });
    expect(apply({ op: "uidlSetNodeResponsive", ...at, field: "gap", breakpoint: "md", value: null }).node).not.toHaveProperty("responsive");
  });

  it("changes nothing when the value to take away is not there", () => {
    expect(apply({ op: "uidlSetNodeStyle", ...at, field: "padding", value: null }).text).toBe(page);
  });

  it("refuses a style or a breakpoint the runtime does not have", () => {
    refused({ op: "uidlSetNodeStyle", ...at, field: "cursor", value: "pointer" }, "'cursor' is not a style the runtime draws.");
    refused({ op: "uidlSetNodeResponsive", ...at, field: "gap", breakpoint: "3xl", value: "gap-1" }, "'3xl' is not a breakpoint the runtime has.");
  });

  it("refuses an unknown key, a reserved key at any depth, and a value over the bounds", () => {
    refused({ op: "uidlSetNodeGroup", ...at, group: "visibility", value: { script: "x" } }, "'script' is not part of 'visibility'.");
    refused(
      { op: "uidlSetNodeGroup", ...at, group: "events", value: JSON.parse('{"onClick":{"__proto__":{}}}') as Record<string, unknown> },
      "'__proto__' is not a key a node can carry.",
    );
    refused({ op: "uidlSetNodeGroup", ...at, group: "bindings", value: { a: "state.a", b: "state.b", c: "state.c" } }, "'bindings' holds at most 2 entries.");
    refused({ op: "uidlSetNodeGroup", ...at, group: "events", value: { onClick: "x".repeat(17_000) } }, "The value of 'events' is larger than Studio writes.");
  });
});
