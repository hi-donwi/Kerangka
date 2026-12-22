import { describe, expect, it } from "vitest";
import { defaultRegistry, DocumentSchema } from "uidl-runtime";
import { editorCatalog, parsePropertyValue } from "./editor-catalog";
import { editorThemes } from "./editor-themes";

describe("runtime-driven inspector metadata", () => {
  it("retains literal strings instead of opportunistic JSON coercion", () => {
    expect(parsePropertyValue({ name: "label", type: "string" }, "false")).toBe("false");
  });
  it("validates enum, numeric, boolean and structured inputs", () => {
    expect(parsePropertyValue({ name: "size", type: "enum", values: ["small", "large"] }, "large")).toBe("large");
    expect(() => parsePropertyValue({ name: "size", type: "enum", values: ["small"] }, "other")).toThrow();
    expect(parsePropertyValue({ name: "min", type: "number" }, "1.5")).toBe(1.5);
    expect(parsePropertyValue({ name: "disabled", type: "boolean" }, "false")).toBe(false);
    expect(() => parsePropertyValue({ name: "rows", type: "array" }, "{}")).toThrow();
    expect(parsePropertyValue({ name: "rows", type: "array" }, "[]")).toEqual([]);
    expect(() => parsePropertyValue({ name: "style", type: "object" }, "{")).toThrow("valid JSON");
  });
  it("preserves explicit binding values", () => {
    expect(parsePropertyValue({ name: "value", type: "string", bindable: true }, '{"$bind":"state.title"}', true)).toEqual({ $bind: "state.title" });
  });
  it("exports the actual installed registry and theme variants for the trusted service", () => {
    const catalog = editorCatalog();
    expect(catalog.components.Button?.props.find((prop) => prop.name === "disabled")?.type).toBe("boolean");
    expect(catalog.themes.map((theme) => theme.id)).toEqual(editorThemes.map((theme) => theme.id));
    expect(catalog.themes[0]?.variants.button).toContain("danger");
  });

  it("preserves every public UIDL widget descriptor needed by a configurable card", () => {
    const catalog = editorCatalog();
    const expected = Object.fromEntries(defaultRegistry.list().map((widget) => [widget.type, {
      category: widget.category,
      acceptsChildren: widget.acceptsChildren,
      slots: widget.slots ?? [],
      props: widget.propDescriptors ?? [],
      events: widget.events ?? [],
      eventDescriptors: widget.eventDescriptors ?? [],
      ...(widget.defaultProps ? { defaultProps: widget.defaultProps } : {}),
      ...(widget.propSchema ? { propSchema: widget.propSchema } : {}),
      ...(widget.hideFromPalette === undefined ? {} : { hideFromPalette: widget.hideFromPalette }),
    }]));

    expect(catalog.components).toEqual(expected);
  });

  it("pins the complete UIDL document and node field inventory to the public runtime schema", () => {
    const documentShape = (DocumentSchema as unknown as { shape: Record<string, unknown> }).shape;
    const nodeShape = (documentShape.root as { shape: Record<string, unknown> }).shape;

    expect(Object.keys(documentShape)).toEqual([
      "$schema", "version", "id", "name", "route", "theme", "presentationPreset", "layout",
      "state", "dataSources", "definitions", "root",
    ]);
    expect(Object.keys(nodeShape)).toEqual([
      "id", "type", "name", "props", "style", "children", "slots", "responsive", "visibility",
      "bindings", "events", "repeat", "ref", "componentId", "themeRef", "testId",
    ]);
  });
});
