import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { inspectProject, type SourceSnapshot } from "../src/index.js";

const snapshot = (text: string, format: "json" | "yaml" = "json"): SourceSnapshot => ({
  entry: `app.${format}`,
  revision: "test-revision",
  excluded: 0,
  sources: { [`app.${format}`]: { format, text } },
});
const overLimit =
  "Studio has no setting for this limit. It does not stop editing or saving, but the screens, the preview, and the API flow stay empty until the model is under it.";
const model = {
  kerangka: "0.1",
  app: "inspection-probe",
  roles: ["employee"],
  entities: {
    Request: {
      fields: { id: "string!", title: "string!", status: "enum(draft, submitted) = draft" },
      workflow: {
        field: "status",
        transitions: { submit: { from: "draft", to: "submitted", roles: ["employee"] } },
      },
    },
  },
  views: { requests: { list: "Request" }, request: { form: "Request" } },
};

describe("bounded Studio inspection subprocess", () => {
  it("reuses the compiler/projector and produces synthetic presentation metadata", async () => {
    const result = await inspectProject(snapshot(JSON.stringify(model)));
    expect(result.diagnostics.filter((item) => item.severity === "error")).toEqual([]);
    expect(result.inspection?.app).toBe("inspection-probe");
    expect(result.inspection?.entities[0]?.fields.map((field) => field.name)).toContain("title");
    expect(result.inspection?.outputs.openapi).toContain("/api/request");
    expect(result.inspection?.outputs.postgres).toContain("CREATE TABLE");
    expect(result.inspection?.screens.map((screen) => screen.label)).toEqual(
      expect.arrayContaining(["requests", "request"]),
    );
    expect(result.inspection?.synthetic.Request?.[0]?.title).toBe("Synthetic Request 1");
    expect(result.inspection?.sandbox).toMatchObject({ filesystemWrites: false, childProcesses: false });
  });

  it("returns source-linked sanitized compiler diagnostics", async () => {
    const text =
      '{\n "kerangka":"0.1",\n "app":"broken",\n "entities":{"Request":{"fields":{"title":{"required":true}}}}\n}';
    const result = await inspectProject(snapshot(text));
    expect(result.inspection).toBeNull();
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "MISSING_FIELD_TYPE",
          source: "app.json",
          path: "/entities/Request/fields/title",
        }),
      ]),
    );
    expect(result.diagnostics[0]?.line).toBeGreaterThan(0);
    expect(JSON.stringify(result)).not.toMatch(/\/Users\/|node:fs|stack|ERR_ACCESS_DENIED/);
  });

  it.each([
    ['{"kerangka":"0.1","app":"first","app":"second"}', "json", "STUDIO_PARSE_ERROR"],
    ["kerangka: '0.1'\napp: alias\na: &ref {x: 1}\nb: *ref\n", "yaml", "STUDIO_ALIAS_DENIED"],
    [JSON.stringify({ ...model, contexts: ["../outside"] }), "json", "STUDIO_CONTEXTS_UNSUPPORTED"],
    [
      JSON.stringify({ ...model, packages: { "../outside": "file:/private/unknown" } }),
      "json",
      "STUDIO_PACKAGE_UNSUPPORTED",
    ],
    [JSON.stringify({ ...model, packages: ["file:/private/unknown"] }), "json", "STUDIO_PACKAGE_UNSUPPORTED"],
    [JSON.stringify({ ...model, meta: { constructor: { prototype: {} } } }), "json", "STUDIO_KEY_UNSUPPORTED"],
  ] as const)("does not execute or resolve unsafe input %#", async (text, format, code) => {
    const input = snapshot(text, format);
    const before = structuredClone(input);
    const result = await inspectProject(input);
    expect(result.inspection).toBeNull();
    expect(result.diagnostics.map((item) => item.code)).toContain(code);
    expect(input).toEqual(before);
    expect(JSON.stringify(result)).not.toContain("/private/unknown");
  });

  it("keeps valid YAML text unchanged and supports only shipped official packs", async () => {
    const input = snapshot(
      "# preserve\nkerangka: '0.1'\napp: yaml-probe\npackages:\n  '@kerangka/identity': '^0.1'\n",
      "yaml",
    );
    const result = await inspectProject(input);
    expect(result.inspection?.app).toBe("yaml-probe");
    expect(input.sources["app.yaml"]?.text).toContain("# preserve");
  });

  it("inspects the shipped @kerangka/erp-core reference model without errors", async () => {
    const text = await readFile(new URL("../../../examples/erp-core.kerangka.json", import.meta.url), "utf8");
    const result = await inspectProject(snapshot(text));
    expect(result.diagnostics.filter((item) => item.severity === "error")).toEqual([]);
    expect(result.inspection?.app).toBe("erp-core");
  });

  it("inspects the shipped @kerangka/agent-missions reference model without errors", async () => {
    const text = await readFile(new URL("../../../examples/agent-missions.kerangka.json", import.meta.url), "utf8");
    const result = await inspectProject(snapshot(text));
    expect(result.diagnostics.filter((item) => item.severity === "error")).toEqual([]);
    expect(result.inspection?.app).toBe("agent-missions");
  });

  it("rejects deep parse graphs before semantic compilation", async () => {
    const text = '{"kerangka":"0.1","app":"deep","meta":{"data":' + "[".repeat(40) + "0" + "]".repeat(40) + "}}";
    const { inspection, diagnostics } = await inspectProject(snapshot(text));
    expect(inspection).toBeNull();
    expect(diagnostics).toEqual([
      expect.objectContaining({
        code: "STUDIO_JOB_LIMIT",
        message: "The source is nested more than 32 levels deep, the most Studio inspects.",
        hint: overLimit,
      }),
    ]);
    // The position is where the limit is passed, not the start of the file.
    expect(diagnostics[0]?.column).toBeGreaterThan(text.indexOf("[["));
  });

  it("says how large a parsed source may be", async () => {
    const meta = { data: Array.from({ length: 10000 }, (_, i) => i) };
    const { diagnostics } = await inspectProject(snapshot(JSON.stringify({ kerangka: "0.1", app: "wide", meta })));
    expect(diagnostics).toEqual([
      expect.objectContaining({
        code: "STUDIO_JOB_LIMIT",
        message: "The source has more than 10,000 nodes, the most Studio inspects. A list item counts as one, a key with its value as three.",
        hint: overLimit,
      }),
    ]);
  });

  it("keeps the model when only a page file is over a limit", async () => {
    const input = snapshot(JSON.stringify(model));
    input.sources["deep.uidl.json"] = { format: "json", text: `{"root":${"[".repeat(40)}0${"]".repeat(40)}}` };
    const { inspection, diagnostics } = await inspectProject(input);
    expect(inspection?.app).toBe("inspection-probe");
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code: "STUDIO_JOB_LIMIT",
        source: "deep.uidl.json",
        hint: "Studio has no setting for this limit. It does not stop editing or saving, but this page has no preview until its file is under it.",
      }),
    );
  });

  it.each([
    { label: "views alone", views: 101, pages: 0, message: "The model has 101 screens. Studio inspects at most 100." },
    { label: "views and page files", views: 100, pages: 1, message: "The model and its page files have 101 screens. Studio inspects at most 100." },
  ])("states the limit and the count of screens over the budget: $label", async ({ views, pages, message }) => {
    const lists = Object.fromEntries(Array.from({ length: views - 1 }, (_, i) => [`list${i}`, { list: "Request" }]));
    const input = snapshot(JSON.stringify({ ...model, views: { ...lists, request: { form: "Request" } } }));
    for (let i = 0; i < pages; i++) input.sources[`page${i}.uidl.json`] = { format: "json", text: "{}" };
    const { inspection, diagnostics } = await inspectProject(input);
    expect(inspection).toBeNull();
    expect(diagnostics).toEqual([expect.objectContaining({ code: "STUDIO_JOB_LIMIT", path: "/views", message, hint: overLimit })]);
  });

  it("projects each screen once per group of roles that see the same navigation (ADR-0052)", async () => {
    const nodes = (node: unknown): string[] => {
      if (typeof node !== "object" || node === null) return [];
      const { id, children, slots } = node as { id?: string; children?: unknown[]; slots?: Record<string, unknown[]> };
      return [
        ...(typeof id === "string" && /-nav-/.test(id) ? [id.replace(/^.*-nav-/, "")] : []),
        ...(children ?? []).flatMap(nodes),
        ...Object.values(slots ?? {}).flat().flatMap(nodes),
      ];
    };
    const items = (document: unknown) => nodes((document as { root?: unknown }).root);
    const filtered = {
      ...model,
      roles: ["employee", "intern", "manager"],
      views: { ...model.views, summary: { dashboard: [{ kpi: "Requests", count: "Request" }] } },
      navigation: ["requests", { view: "summary", roles: ["manager"] }],
    };
    const result = await inspectProject(snapshot(JSON.stringify(filtered)));
    expect(result.inspection, JSON.stringify(result.diagnostics)).not.toBeNull();
    expect(result.inspection?.rolePreview).toBe("projected");
    const requests = result.inspection!.screens.find((screen) => screen.label === "requests")!;
    expect(items(requests.document)).toEqual(["requests", "summary"]);
    // The employee and the intern see the same entries and share one document; the manager
    // sees every entry, which is the screen's own document.
    expect(requests.roleDocuments?.map((group) => group.roles)).toEqual([["employee", "intern"]]);
    expect(items(requests.roleDocuments![0]!.document)).toEqual(["requests"]);
    for (const screen of result.inspection!.screens) expect(screen.roleDocuments).toHaveLength(1);

    const plain = await inspectProject(snapshot(JSON.stringify({ ...filtered, navigation: ["requests", "summary"] })));
    expect(plain.inspection?.rolePreview).toBeUndefined();
    expect(plain.inspection?.screens.some((screen) => screen.roleDocuments)).toBe(false);
  });

  it("leaves per-role screens out when the roles and screens exceed the projection budget", async () => {
    const count = 70;
    const roles = Array.from({ length: count }, (_, i) => `role${i}`);
    const crowded = {
      ...model,
      roles,
      views: Object.fromEntries(roles.map((role, i) => [`list${i}`, { list: "Request" }])),
      navigation: roles.map((role, i) => ({ view: `list${i}`, roles: [role] })),
    };
    const result = await inspectProject(snapshot(JSON.stringify(crowded)));
    expect(result.inspection, JSON.stringify(result.diagnostics)).not.toBeNull();
    expect(result.inspection?.rolePreview).toBe("over-budget");
    expect(result.inspection?.screens.some((screen) => screen.roleDocuments)).toBe(false);
  });

  it("inspects the accepted 50-entity and 500-field reference scale", async () => {
    const fields = {
      id: "string!",
      title: "string!",
      ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`field${i}`, "string"])),
    };
    const entities = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`Entity${i}`, { fields }]));
    const result = await inspectProject(
      snapshot(JSON.stringify({ kerangka: "0.1", app: "reference-scale", entities })),
    );
    expect(result.inspection, JSON.stringify(result.diagnostics)).not.toBeNull();
    expect(result.inspection?.entities).toHaveLength(50);
    expect(result.inspection?.entities.reduce((count, item) => count + item.fields.length, 0)).toBe(500);
    expect(result.inspection?.screens).toHaveLength(100);
  });

  it.each([
    { entities: 51, fields: 2, message: "The model has 51 entities and 102 fields. Studio inspects at most 50 entities and 500 fields." },
    { entities: 50, fields: 11, message: "The model has 50 entities and 550 fields. Studio inspects at most 50 entities and 500 fields." },
  ])("states the limit and the count of a model over the budget: $entities entities", async ({ entities, fields, message }) => {
    const definition = { id: "string!", ...Object.fromEntries(Array.from({ length: fields - 1 }, (_, i) => [`field${i}`, "string"])) };
    const crowded = Object.fromEntries(Array.from({ length: entities }, (_, i) => [`Entity${i}`, { fields: definition }]));
    const result = await inspectProject(snapshot(JSON.stringify({ kerangka: "0.1", app: "over-budget", entities: crowded })));
    expect(result.inspection).toBeNull();
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ severity: "error", code: "STUDIO_JOB_LIMIT", path: "/entities", message, hint: overLimit }),
    ]);
  });

  it("reads what acts on its own: events, emits and calls, policies, schedules, timers, and connectors", async () => {
    const text = await readFile(new URL("../../cli/test/fixtures/studio/automations.kerangka.json", import.meta.url), "utf8");
    const result = await inspectProject(snapshot(text));
    expect(result.diagnostics.filter((item) => item.severity === "error")).toEqual([]);
    const automations = result.inspection!.automations;
    expect(automations.events).toEqual([
      { name: "RequestSubmitted", pointer: "/events/RequestSubmitted", fields: ["request"] },
      { name: "RequestApproved", pointer: "/events/RequestApproved", fields: ["request"] },
    ]);
    expect(automations.operations).toEqual([
      {
        id: "Request.submit",
        entity: "Request",
        operation: "submit",
        kind: "transition",
        pointer: "/entities/Request/workflow/transitions/submit",
        emits: ["RequestSubmitted"],
        calls: [],
      },
      {
        id: "Request.approve",
        entity: "Request",
        operation: "approve",
        kind: "transition",
        pointer: "/entities/Request/workflow/transitions/approve",
        // The emit sits inside an `if`; the walk reaches it.
        emits: ["RequestApproved"],
        calls: ["notifyRequester"],
      },
      {
        id: "Request.expire",
        entity: "Request",
        operation: "expire",
        kind: "transition",
        pointer: "/entities/Request/workflow/transitions/expire",
        emits: [],
        calls: [],
        timer: { from: ["submitted"], after: "P7D" },
      },
      {
        id: "Reminder.create",
        entity: "Reminder",
        operation: "create",
        kind: "action",
        pointer: "/entities/Reminder/actions/create",
        emits: [],
        calls: [],
      },
    ]);
    expect(automations.policies).toEqual([
      {
        name: "remindManager",
        pointer: "/policies/remindManager",
        on: "RequestSubmitted",
        run: "Reminder.create",
        with: ["id", "request", "note"],
      },
    ]);
    expect(automations.schedules).toEqual([
      { name: "weeklyDigest", pointer: "/schedules/weeklyDigest", cron: "0 8 * * 1", run: "Reminder.create" },
    ]);
    expect(automations.connectors).toEqual([
      { name: "notifyRequester", pointer: "/extensions/notifyRequester", mode: "after-commit", input: ["request"] },
    ]);
  });

  it("reads automations from a YAML model and names what a policy runs and the model lacks", async () => {
    const yaml = [
      'kerangka: "0.1"',
      "app: automation-yaml",
      "entities:",
      "  Task:",
      "    fields:",
      "      id: string!",
      "      title: string!",
      "schedules:",
      "  nightly:",
      '    cron: "0 2 * * *"',
      "    run: Task.delete",
      '    for: "true"',
      "policies:",
      "  tidy:",
      "    on: task.done",
      "    run: Task.archive",
      "",
    ].join("\n");
    const result = await inspectProject(snapshot(yaml, "yaml"));
    expect(result.inspection?.automations.schedules).toEqual([
      { name: "nightly", pointer: "/schedules/nightly", cron: "0 2 * * *", run: "Task.delete", for: "true" },
    ]);
    expect(result.inspection?.automations.operations.filter((operation) => operation.kind === "missing")).toEqual([
      { id: "Task.archive", entity: "Task", operation: "archive", kind: "missing", pointer: "/entities/Task", emits: [], calls: [] },
    ]);
    // A schedule is refused with the place to correct: it would come due and do nothing.
    const refused = await inspectProject(snapshot(yaml.replace("Task.delete", "Task.archive"), "yaml"));
    expect(refused.diagnostics).toContainEqual(
      expect.objectContaining({ code: "UNKNOWN_OPERATION", path: "/schedules/nightly/run", severity: "error" })
    );
    // A model with nothing automated still answers with empty lists.
    const plain = await inspectProject(snapshot(JSON.stringify(model)));
    expect(plain.inspection?.automations).toEqual({ events: [], operations: [], policies: [], schedules: [], connectors: [] });
  });
});

