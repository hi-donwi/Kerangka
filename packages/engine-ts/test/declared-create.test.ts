import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { loadEngine, type Effect } from "../src/index.js";

/** An action called `create`, `update` or `delete` is that operation, as the model wants it (ADR-0064). */
const engine = loadEngine(
  compile({
    kerangka: "0.1",
    app: "shop",
    roles: ["clerk", "system"],
    entities: {
      Invoice: {
        fields: { id: "string!", total: "int = 1", twice: { type: "int", compute: "total * 2" }, note: "string", tenantId: "string" },
        permissions: { create: { system: "total < 100" }, read: ["clerk"] },
        actions: {
          create: { roles: ["system"], input: { reason: "string" }, do: [{ set: { note: "concat(id, input.reason)" } }], emit: ["Made"] },
          update: { when: "total == 1" },
          read: { roles: ["system"] },
        },
      },
      Note: { key: "code", fields: { code: "string", text: "string! = new" } },
      Named: { fields: { id: "string!" } },
      Refund: { fields: { id: "string!" }, actions: { create: { roles: ["system"] }, delete: { roles: ["system"] } } },
      Stray: { fields: { id: "string!", tenantId: "string" }, actions: { create: { do: [{ set: { tenantId: "'globex'" } }] } } },
    },
    events: { Made: {} },
  } as never)
);
const system = { id: "s", roles: ["system"] };
const clerk = { id: "c", roles: ["clerk"] };

describe("canOperate", () => {
  it("holds the roles of a declared create, update or delete, and of no other action", () => {
    for (const operation of ["create", "delete"]) {
      expect(engine.canOperate("Refund", operation, clerk)).toMatchObject({ allowed: false, code: "PERMISSION_DENIED" });
      expect(engine.canOperate("Refund", operation).allowed).toBe(false);
      expect(engine.canOperate("Refund", operation, system).allowed).toBe(true);
    }
    expect(engine.canOperate("Invoice", "create", clerk, { total: 1 }).allowed).toBe(false);
    expect(engine.canOperate("Invoice", "create", system, { total: 1 }).allowed).toBe(true);
    expect(engine.canOperate("Invoice", "create", system, { total: 100 }).allowed).toBe(false);
    expect(engine.canOperate("Invoice", "update", clerk).allowed).toBe(true);
    expect(engine.canOperate("Invoice", "read", clerk).allowed).toBe(true);
  });
});

describe("an empty list of roles", () => {
  const closed = loadEngine(
    compile({
      kerangka: "0.1",
      app: "closed",
      entities: {
        Task: {
          fields: { id: "string!", status: "string! = 'open'" },
          workflow: { field: "status", transitions: { finish: { from: "open", to: "done", roles: [] } } },
          actions: { create: { roles: [] }, bump: { roles: [], do: [{ set: { status: "'new'" } }] } },
        },
      },
    } as never),
  );
  const task = { id: "t-1", status: "open" };

  it("lets nobody run the action or the transition, nor create a record", () => {
    for (const actor of [undefined, { id: "a", roles: ["admin"] }]) {
      expect(closed.canOperate("Task", "create", actor)).toMatchObject({ allowed: false, code: "PERMISSION_DENIED" });
      for (const operation of ["finish", "bump"]) {
        expect(closed.can("Task", task, operation, actor)).toMatchObject({ allowed: false, code: "PERMISSION_DENIED" });
      }
    }
  });
});

describe("canChange", () => {
  it("holds the guard of a declared action, and allows what the model says nothing about", () => {
    expect(engine.canChange("Invoice", "update", { id: "i", total: 1 }, {}, clerk).allowed).toBe(true);
    expect(engine.canChange("Invoice", "update", { id: "i", total: 2 }, {}, clerk)).toMatchObject({ allowed: false, code: "GUARD_FAILED" });
    expect(engine.canChange("Invoice", "delete", { id: "i", total: 2 }, {}, clerk).allowed).toBe(true);
  });
});

describe("newRecord", () => {
  it("runs the declared create, and hands over what it emits", () => {
    const made = engine.newRecord("Invoice", { id: "i-1", total: 4, reason: "!" }, { actor: system });
    expect(made).toMatchObject({ ok: true, record: { id: "i-1", total: 4, twice: 8, note: "i-1!" } });
    expect(made.ok && made.events.map((event) => event.type)).toEqual([expect.stringMatching(/Made$/)]);
  });

  it("uses the key of the host where there is none, but not for a key that the model requires", () => {
    const note = (input: Record<string, unknown>) => engine.newRecord("Note", input, { newKey: "made" });
    expect(note({})).toMatchObject({ ok: true, record: { code: "made", text: "new" }, events: [], effects: [] });
    expect(note({ code: "mine" })).toMatchObject({ ok: true, record: { code: "mine" } });
    expect(engine.newRecord("Named", {}, { newKey: "made" })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
  });

  it("puts the record in the tenant it is made for, and refuses another", () => {
    const made = (input: Record<string, unknown>) => engine.newRecord("Invoice", { id: "i", total: 1, ...input }, { actor: system, tenantId: "acme" });
    expect(made({})).toMatchObject({ ok: true, record: { tenantId: "acme" } });
    expect(made({ tenantId: "globex" })).toMatchObject({ ok: false, code: "PERMISSION_DENIED" });
    // Nor does an action move it there.
    expect(engine.newRecord("Stray", { id: "s" }, { tenantId: "acme" })).toMatchObject({ ok: false, code: "PERMISSION_DENIED" });
  });

  it("refuses a value that the caller cannot set, field by field", () => {
    const refused = engine.newRecord("Named", { id: "n", nope: 1 });
    expect(refused).toMatchObject({ ok: false, errors: [expect.objectContaining({ field: "nope" })] });
  });
});

describe("createdRecords", () => {
  const persist = (entity: string, record: Record<string, unknown>): Effect => ({ type: "persist", entity, record });

  it("leaves out the record of the run, which is persisted last", () => {
    const effects = [persist("Note", { code: "a" }), persist("Named", { id: "n" })];
    expect(engine.createdRecords(effects)).toEqual({ ok: true, records: [{ entity: "Note", record: { code: "a" } }] });
    expect(engine.createdRecords(effects.slice(1))).toEqual({ ok: true, records: [] });
    expect(engine.createdRecords(undefined)).toEqual({ ok: true, records: [] });
  });

  it("holds each to the tenant of the run", () => {
    const created = (record: Record<string, unknown>, tenantId?: string) =>
      engine.createdRecords([persist("Invoice", record), persist("Named", { id: "n" })], tenantId);
    expect(created({ id: "i" }, "acme")).toMatchObject({ ok: true, records: [{ record: { id: "i", tenantId: "acme" } }] });
    expect(created({ id: "i", tenantId: "globex" }, "acme")).toMatchObject({ ok: false, code: "PERMISSION_DENIED" });
    expect(created({ id: "i" })).toMatchObject({ ok: false, code: "TENANT_REQUIRED" });
  });
});

describe("deletesRecord", () => {
  const model = (action: object | undefined, workflow?: object) =>
    loadEngine(
      compile({
        kerangka: "0.1",
        app: "drafts",
        entities: {
          Draft: { fields: { id: "string!", state: "enum(open, gone)! = open", tags: "list<string> = []" }, workflow, actions: { ...(action && { delete: action }), drop: {} } },
        },
        events: { Gone: {} },
      } as never)
    );
  const move = { field: "state", initial: "open", transitions: { retire: { from: "open", to: "gone" } } };

  it.each<[string, object]>([
    ["a guard alone", { when: "state == 'open'" }],
    ["what it emits", { do: [{ emit: "Gone" }] }],
    ["a refusal", { do: [{ if: "state == 'gone'", then: [{ fail: { code: "GONE", message: "It is gone." } }] }] }],
  ])("is so for a delete with %s", (_, action) => {
    expect(model(action).deletesRecord("Draft", "delete")).toBe(true);
    expect(model(action).deletesRecord("Draft", "drop")).toBe(false);
  });

  it.each<[string, object, object?]>([
    ["a short run", { run: { state: "'gone'" } }],
    ["a set", { do: [{ set: { state: "'gone'" } }] }],
    ["an append", { do: [{ append: { tags: "'gone'" } }] }],
    ["a remove", { do: [{ remove: { tags: "'open'" } }] }],
    ["a transition", { do: [{ transition: "retire" }] }, move],
    ["a set in a branch", { do: [{ if: "state == 'open'", then: [{ emit: "Gone" }], else: [{ set: { state: "'gone'" } }] }] }],
  ])("is not so for a delete that changes its record by %s", (_, action, workflow) => {
    expect(model(action, workflow).deletesRecord("Draft", "delete")).toBe(false);
  });

  it("is not so without an action of that name, or for a transition", () => {
    expect(model(undefined).deletesRecord("Draft", "delete")).toBe(false);
    expect(model(undefined).deletesRecord("Nothing", "delete")).toBe(false);
    const both = { ...move, transitions: { ...move.transitions, delete: { from: "open", to: "gone" } } };
    expect(model({ when: "true" }, both).deletesRecord("Draft", "delete")).toBe(false);
  });
});
