import { NODE_PROPERTY_DESCRIPTORS, defaultRegistry } from "uidl-runtime";
import { editorThemes } from "./editor-themes";

// Generated into the trusted host assets at build time, never supplied by a document.
export function editorCatalog() {
  return {
    components: Object.fromEntries(defaultRegistry.list().map((widget) => [widget.type, {
      category: widget.category,
      acceptsChildren: widget.acceptsChildren,
      slots: widget.slots ?? [],
      props: widget.propDescriptors ?? [],
      events: widget.events ?? [],
      eventDescriptors: widget.eventDescriptors ?? [],
      ...(widget.defaultProps ? { defaultProps: widget.defaultProps } : {}),
      ...(widget.propSchema ? { propSchema: widget.propSchema } : {}),
      ...(widget.hideFromPalette === undefined ? {} : { hideFromPalette: widget.hideFromPalette }),
    }])),
    themes: editorThemes.map((theme) => ({
      id: theme.id,
      variants: Object.fromEntries(Object.entries(theme.variants).map(([type, variants]) => [type, variants.map((variant) => variant.name)])),
    })),
    nodeProperties: NODE_PROPERTY_DESCRIPTORS,
  };
}
