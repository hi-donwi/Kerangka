import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { assertSupportedDocumentVersion } from "uidl-runtime";
import { readOnlyAdapter } from "./preview-adapter";
import { preparePreview, previewPayload, supportedDocumentVersion } from "./preview-policy";
import type { ScreenInfo } from "../../../packages/studio-server/src/contracts.js";
import { inspectProject } from "../../../packages/studio-server/src/inspection.js";

const screen = (document: unknown): ScreenInfo => ({
  id: "help",
  label: "Help",
  kind: "authored",
  route: "",
  source: "help.uidl.json",
  pointer: "/root",
  document,
});
const doc = () => ({
  version: "1.0",
  id: "help",
  name: "Help",
  root: { id: "root", type: "Container", children: [{ id: "text", type: "Text", props: { value: "Synthetic help" } }] },
});

describe("synthetic static preview admission", () => {
  it("removes authored state/inline records and handlers without modifying source", () => {
    const input = screen({
      ...doc(),
      state: { secret: "PRIVATE_RECORD_MARKER" },
      dataSources: { rows: [{ name: "PRIVATE_RECORD_MARKER" }] },
      root: { ...doc().root, events: { onMount: [{ api: { url: "https://outside.invalid" } }] } },
    });
    const before = structuredClone(input);
    const prepared = preparePreview(input);
    expect(JSON.stringify(prepared)).not.toContain("PRIVATE_RECORD_MARKER");
    expect(JSON.stringify(prepared)).not.toContain("outside.invalid");
    expect(input).toEqual(before);
  });

  it("leaves out the editor of embedded rows, and still refuses any other custom node", () => {
    const rows = { id: "rows-lines", type: "custom", props: { component: "EmbeddedRows", field: "lines", columns: [] } };
    const withRows = (child: unknown) => screen({ ...doc(), root: { ...doc().root, children: [...doc().root.children, child] } });
    const prepared = preparePreview(withRows(rows));
    expect(JSON.stringify(prepared)).not.toContain("EmbeddedRows");
    expect(JSON.stringify(prepared)).toContain("Synthetic help");
    expect(() => preparePreview(withRows({ id: "x", type: "custom", props: { component: "Anything" } }))).toThrow(/outside the static P1 preview profile/);
  });

  it("draws the text box of a datetime field in place of its picker, and keeps a date's own input type", () => {
    const text = { id: "form-Task-field-doneAt", type: "TextField", props: { placeholder: "YYYY-MM-DDTHH:MM:SSZ", value: "2026-12-06T04:50:10.000Z" } };
    const picker = { id: "form-Task-field-doneAt-picker", type: "custom", props: { component: "DateTimeInput", field: "doneAt" }, children: [text] };
    const day = { id: "form-Task-field-dueOn", type: "TextField", props: { type: "date", value: "2026-12-06" } };
    const prepared = preparePreview(screen({ ...doc(), root: { ...doc().root, children: [...doc().root.children, picker, day] } }));
    const ids = JSON.stringify(prepared);
    expect(ids).not.toContain("DateTimeInput");
    expect(ids).not.toContain("-picker");
    expect(ids).toContain("form-Task-field-doneAt");
    expect(prepared.root.children?.find((child) => child.id === "form-Task-field-doneAt")?.props).toMatchObject({ readOnly: true, disabled: true });
    expect(prepared.root.children?.find((child) => child.id === "form-Task-field-dueOn")?.props).toMatchObject({ type: "date", readOnly: true });
  });

  it("admits the standard recipe popover without enabling its event handlers", () => {
    const input = screen({
      ...doc(),
      root: { id: "popover", type: "Popover", props: { open: false }, children: doc().root.children },
    });
    expect(preparePreview(input).root.type).toBe("Popover");
  });

  it("sends only admitted document data across the preview boundary", () => {
    const input = screen({
      ...doc(),
      state: { record: "PRIVATE_RECORD_MARKER" },
      root: { ...doc().root, events: { onMount: [{ api: { url: "https://outside.invalid" } }] } },
    });
    const before = structuredClone(input);
    const payload = previewPayload(input, "revision-1", {}, "frame-channel");
    expect(Object.keys(payload.screen).sort()).toEqual(["document", "kind"]);
    expect(JSON.stringify(payload)).not.toContain("PRIVATE_RECORD_MARKER");
    expect(JSON.stringify(payload)).not.toContain("outside.invalid");
    expect(payload.channel).toBe("frame-channel");
    expect(input).toEqual(before);
  });

  it.each([
    { id: "node", type: "Image", props: { src: "https://outside.invalid/image" } },
    { id: "node", type: "Button", props: { href: "https://outside.invalid" } },
    { id: "node", type: "Text", style: { backgroundImage: "url(https://outside.invalid)" } },
    { id: "node", type: "Container", componentId: "recursive" },
    { id: "node", type: "Text", repeat: { dataSource: [] } },
  ])("refuses an unsupported or network-bearing node %#", (root) => {
    expect(() => preparePreview(screen({ ...doc(), root }))).toThrow();
  });

  it("refuses unknown majors, component definitions, and excessive node counts", () => {
    expect(() => preparePreview(screen({ ...doc(), version: "2.0" }))).toThrow();
    expect(() => preparePreview(screen({ ...doc(), definitions: { unsafe: doc().root } }))).toThrow();
    expect(() =>
      preparePreview(
        screen({
          ...doc(),
          root: {
            id: "root",
            type: "Container",
            children: Array.from({ length: 501 }, (_, i) => ({ id: `n-${i}`, type: "Text" })),
          },
        }),
      ),
    ).toThrow();
  });

  it.each(["1.0", "1.0.0", "1.7", "1.12.3", "0.9", "2.0", "01.0", "10.0", "1", "1.", "1.0.", "1.0-beta", " 1.0", "1.0\n", "v1.0", ""])(
    "agrees with the runtime on document version %j",
    (version) => {
      let runtime = true;
      try {
        assertSupportedDocumentVersion(version);
      } catch {
        runtime = false;
      }
      expect(supportedDocumentVersion(version)).toBe(runtime);
    },
  );

  it("allows synthetic reads but refuses all adapter writes", async () => {
    const adapter = readOnlyAdapter({ Request: [{ id: "preview-1", title: "Synthetic Request" }] });
    expect((await adapter.query({ collection: "Request" })).rows).toHaveLength(1);
    await expect(adapter.create({ collection: "Request" })).rejects.toThrow("read-only");
    await expect(adapter.update({ collection: "Request", id: "preview-1" })).rejects.toThrow("read-only");
    await expect(adapter.remove("Request", "preview-1")).rejects.toThrow("read-only");
    await expect(adapter.transition({ collection: "Request", transition: "approve" })).rejects.toThrow("read-only");
  });
});

// The preview admits a fixed catalog. Every screen the projector draws for a shipped model,
// and every per-role variant of it, must fit that catalog, or the Frontend canvas would show
// "source-only" where it should show the screen.
describe("projected screens fit the preview catalog", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  const approval = JSON.parse(read("../../../packages/cli/test/fixtures/studio/approval.kerangka.json"));
  const models: Array<[string, string]> = [
    ...["expense-approval", "inventory", "invoicing", "leave-request", "todo"].map(
      (name): [string, string] => [name, read(`../../../examples/${name}.kerangka.json`)],
    ),
    [
      "approval with role navigation",
      JSON.stringify({
        ...approval,
        views: { ...approval.views, summary: { dashboard: [{ kpi: "Requests", count: "Request" }] } },
        navigation: ["requests", { view: "summary", roles: ["manager"] }],
      }),
    ],
  ];

  it.each(models)("%s", async (_name, text) => {
    const result = await inspectProject({
      entry: "app.json",
      revision: "test-revision",
      excluded: 0,
      sources: { "app.json": { format: "json", text } },
    });
    expect(result.inspection, JSON.stringify(result.diagnostics)).not.toBeNull();
    const screens = result.inspection!.screens;
    expect(screens.length).toBeGreaterThan(0);
    for (const item of screens) {
      expect(() => preparePreview(item), item.label).not.toThrow();
      for (const group of item.roleDocuments ?? [])
        expect(() => preparePreview({ kind: item.kind, document: group.document }), `${item.label} as ${group.roles.join(", ")}`).not.toThrow();
    }
  }, 20_000);
});
