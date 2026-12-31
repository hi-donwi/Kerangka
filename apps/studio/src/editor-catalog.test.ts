import { describe, expect, it } from "vitest";
import { NODE_PROPERTY_DESCRIPTORS, defaultRegistry, DocumentSchema } from "uidl-runtime";
import { editorCatalog } from "./editor-catalog";
import { editorThemes } from "./editor-themes";

describe("runtime-driven inspector metadata", () => {
  it("exports the actual installed registry and theme variants for the trusted service", () => {
    const catalog = editorCatalog();
    expect(catalog.components.Button?.props.find((prop) => prop.name === "disabled")?.type).toBe("boolean");
    expect(catalog.themes.map((theme) => theme.id)).toEqual(editorThemes.map((theme) => theme.id));
    expect(catalog.themes[0]?.variants.button).toContain("danger");
    expect(catalog.nodeProperties).toEqual(NODE_PROPERTY_DESCRIPTORS);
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
      "bindings", "events", "repeat", "ref", "componentId", "args", "themeRef", "testId",
    ]);
  });
});
