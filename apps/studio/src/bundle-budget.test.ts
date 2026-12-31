import { describe, expect, it } from "vitest";
import { checkBundle, type BuiltChunk } from "./bundle-budget";

const KIB = 1024;
const chunk = (fileName: string, kib: number, over: Partial<BuiltChunk> = {}): BuiltChunk => ({
  fileName,
  code: "x".repeat(kib * KIB),
  imports: [],
  dynamicImports: [],
  moduleIds: [],
  facadeModuleId: null,
  ...over,
});

/** The shape of the real build: shared files, one file per canvas, and the preview on demand. */
const build = (): Record<"main" | "react" | "map" | "graph" | "frontend" | "frame" | "nodes" | "policy" | "preview", BuiltChunk> => ({
  main: chunk("main.js", 35, { imports: ["react.js"], dynamicImports: ["map.js", "frontend.js"], facadeModuleId: "/repo/apps/studio/index.html", moduleIds: ["/repo/node_modules/@xyflow/react/dist/style.css"] }),
  react: chunk("react.js", 215),
  map: chunk("map.js", 8, { imports: ["react.js", "graph.js"], facadeModuleId: "/repo/apps/studio/src/views/MapView.tsx" }),
  graph: chunk("graph.js", 174, { imports: ["react.js"], moduleIds: ["/repo/node_modules/@xyflow/react/dist/esm/index.js"] }),
  frontend: chunk("frontend.js", 28, { imports: ["react.js", "graph.js"], dynamicImports: ["frame.js", "nodes.js"], facadeModuleId: "/repo/apps/studio/src/views/FrontendView.tsx" }),
  frame: chunk("frame.js", 2, { imports: ["react.js", "policy.js"], facadeModuleId: "/repo/apps/studio/src/views/PreviewFrame.tsx" }),
  nodes: chunk("nodes.js", 14, { imports: ["react.js", "policy.js"], facadeModuleId: "/repo/apps/studio/src/views/NodeProperties.tsx" }),
  policy: chunk("policy.js", 105, { moduleIds: ["/repo/node_modules/zod/v4/core/core.js", "/repo/node_modules/uidl-runtime/dist/schemas/document.mjs"] }),
  preview: chunk("preview.js", 200, { imports: ["react.js", "policy.js"], facadeModuleId: "/repo/apps/studio/preview.html", moduleIds: ["/repo/node_modules/uidl-runtime/dist/renderer/renderDocument.mjs"] }),
});
const check = (chunks: ReturnType<typeof build>) => checkBundle(Object.values(chunks));

describe("console bundle budget", () => {
  it("counts each file once, in the step that fetches it first, and leaves the frame out", () => {
    const { steps, problems } = check(build());
    expect(problems).toEqual([]);
    expect(steps.map((step) => step.bytes / KIB)).toEqual([250, 182, 107, 14]);
  });

  it("refuses a step over its budget", () => {
    const chunks = build();
    chunks.main.code = "x".repeat(70 * KIB);
    expect(check(chunks).problems).toEqual(["Open the console: 285.0 KiB is over the 280.0 KiB budget."]);
  });

  it("refuses the renderer or the schema library outside the preview, however small", () => {
    const first = build();
    first.main.imports.push("policy.js");
    expect(check(first).problems).toContain("The console outside the preview holds node_modules/zod/v4/core/core.js.");

    // A canvas opened later counts too, though no step measures it.
    const later = build();
    later.frontend.imports.push("policy.js");
    expect(check(later).problems).toEqual(["The console outside the preview holds node_modules/zod/v4/core/core.js."]);
  });

  it("refuses the component registry on the console side of the preview", () => {
    const chunks = build();
    chunks.policy.moduleIds.push("/repo/node_modules/uidl-runtime/dist/registry/defaults.mjs");
    expect(check(chunks).problems).toEqual([
      "The console side of the preview holds node_modules/uidl-runtime/dist/registry/defaults.mjs.",
      "The page node editor holds node_modules/uidl-runtime/dist/registry/defaults.mjs.",
    ]);
  });

  it("refuses a canvas that is loaded with the console again", () => {
    const chunks = build();
    chunks.main.moduleIds.push("/repo/apps/studio/src/views/MapView.tsx");
    chunks.map.facadeModuleId = null;
    expect(check(chunks).problems).toEqual([
      "Show the first canvas: /src/views/MapView.tsx is no longer a file of its own, so it is fetched too early.",
      "The first load holds src/views/MapView.tsx.",
    ]);
  });
});
