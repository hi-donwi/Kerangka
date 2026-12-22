import { describe, expect, it } from "vitest";
import type { StudioBundle } from "../../../../packages/studio-server/src/contracts.js";
import { exportBundle, parseImportedBundle } from "../../../../packages/studio-server/src/export.js";
import { bundleName, bundleOf, compareSources, importSummary } from "./transfer";

const sources = {
  "app.kerangka.json": { format: "json" as const, text: '{"app":"synthetic"}' },
  "theme.kerangka.yaml": { format: "yaml" as const, text: "app: synthetic\n" },
  "empty.uidl.json": { format: "json" as const, text: "" },
};
const open: StudioBundle = {
  kind: "kerangka.studio.source",
  version: "0.1",
  revision: "sha256:draft",
  entry: "app.kerangka.json",
  sources,
  application: { pages: {}, routes: [], preview: { profile: "read", data: "synthetic" } },
};

describe("bundle transfer", () => {
  it("writes the bundle the host exports and reads", () => {
    const written = JSON.parse(JSON.stringify(bundleOf(open)));
    const exported = exportBundle({ entry: open.entry, revision: open.revision, sources, excluded: 0 });
    expect(written).toEqual(JSON.parse(JSON.stringify(exported)));
    expect(parseImportedBundle(written)).toEqual({ entry: open.entry, sources });
  });

  it.each([
    ["app.kerangka.json", "app.bundle.json"],
    ["app.kerangka.yaml", "app.bundle.json"],
    ["kerangka.json", "kerangka.bundle.json"],
    ["model.v2.json", "model.v2.bundle.json"],
  ])("names the bundle of %s so that a project never reads it as a source", (entry, name) => {
    expect(bundleName(entry)).toBe(name);
    // The names Studio discovers: packages/studio-server/src/project.ts.
    expect(name).not.toMatch(/(?:\.kerangka\.(?:json|yaml|yml)|\.uidl\.json|\.journey\.json)$|^kerangka\.(?:json|yaml|yml|lock)$/);
  });

  it("compares a bundle with the open sources", () => {
    const imported = {
      "app.kerangka.json": { format: "json" as const, text: '{"app":"other"}' },
      "theme.kerangka.yaml": sources["theme.kerangka.yaml"],
      "help.uidl.json": { format: "json" as const, text: "{}" },
    };
    expect(compareSources(sources, imported)).toEqual({ changed: ["app.kerangka.json"], added: ["help.uidl.json"], kept: 1 });
    expect(compareSources(sources, sources)).toEqual({ changed: [], added: [], kept: 0 });
  });

  it.each([
    [{ changed: ["a"], added: [], kept: 0 }, "Imported app.bundle.json as an unsaved change: 1 file changed."],
    [{ changed: [], added: ["a", "b"], kept: 1 }, "Imported app.bundle.json as an unsaved change: 2 files added. 1 file that is not in the bundle stays as it is."],
    [{ changed: ["a", "b"], added: ["c"], kept: 2 }, "Imported app.bundle.json as an unsaved change: 2 files changed, 1 file added. 2 files that are not in the bundle stay as they are."],
  ])("says what an import did", (comparison, text) => {
    expect(importSummary("app.bundle.json", comparison)).toBe(text);
  });
});
