import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteStore } from "@kerangka/adapter-sqlite";
import { compile } from "@kerangka/compiler";
import { MemoryScheduler, MemoryStore, type StorePort } from "@kerangka/ports";
import { KerangkaServer, type ServerOptions } from "../src/server.js";

/** A shop in Jakarta, where 01:00 is 18:00 UTC of the day before. */
const model = (schedules: Record<string, object>, rest: Record<string, unknown> = {}) =>
  compile({
    kerangka: "0.1",
    app: "shop",
    meta: { timezone: "Asia/Jakarta" },
    roles: ["clerk", "system"],
    entities: {
      Invoice: {
        fields: {
          id: "string!",
          status: "enum(sent, late)! = sent",
          due: "date",
          reminders: "int = 0",
          note: "string",
        },
        workflow: { field: "status", initial: "sent", transitions: { expire: { from: "sent", to: "late" } } },
        actions: {
          remind: { input: { note: "string" }, do: [{ set: { reminders: "reminders + 1", note: "input.note" } }] },
          audit: { roles: ["clerk"], do: [{ set: { note: "audited" } }] },
          report: { do: [{ create: { entity: "Report", values: { id: "concat('r-', id)", title: "status" } } }] },
        },
      },
      Report: { fields: { id: "string!", title: "string!" } },
      Digest: {
        fields: { id: "string!", title: "string!", by: "string" },
        actions: { create: { roles: ["system"], do: [{ set: { by: "actor.id" } }] } },
      },
      Refund: { fields: { id: "string!" }, actions: { create: { roles: ["clerk"] } } },
    },
    schedules,
    ...rest,
  } as never);

const NIGHTLY = { cron: "0 1 * * *" };
const BEFORE = "2026-09-28T17:59:00.000Z";
const DUE = "2026-09-28T18:00:00.000Z";
const NEXT = "2026-09-29T18:00:00.000Z";
/** A run is one tick, and what it does on each record the next. */
const run = async (server: KerangkaServer, at: string) => (await server.runner.tick(at)) + (await server.runner.tick(at));

const invoice = (id: string, due?: string, rest: object = {}) => ({ id, status: "sent", reminders: 0, ...(due ? { due } : {}), ...rest });

afterEach(() => vi.restoreAllMocks());

describe.each<[string, (kir: ReturnType<typeof model>) => Pick<ServerOptions, "store" | "scheduler">]>([
  ["memory", () => ({ store: new MemoryStore() })],
  ["memory with a scheduler of its own", () => ({ store: new MemoryStore(), scheduler: new MemoryScheduler() })],
  ["SQLite", (kir) => {
    const store = new SqliteStore({ kir });
    store.initSchema();
    return { store };
  }],
])("the schedules of a model over %s", (_, make) => {
  const setup = (schedules: Record<string, object>) => {
    const kir = model(schedules);
    const options = make(kir);
    const servers = [1, 2].map(() => new KerangkaServer(kir, { ...options, quiet: true }));
    return { servers, server: servers[0]!, store: options.store as StorePort };
  };

  it("run on the records they pick, at each time, with their input", async () => {
    const { server, store } = setup({
      nightly: { ...NIGHTLY, run: "Invoice.remind", for: "due < today()", input: { note: "please pay" } },
    });
    await store.create("Invoice", invoice("old", "2026-09-01"));
    // Yesterday in Jakarta, and today still in UTC.
    await store.create("Invoice", invoice("yesterday", "2026-09-28"));
    await store.create("Invoice", invoice("later", "2026-10-15"));
    await store.create("Invoice", invoice("never"));
    const reminders = async () => {
      const { items } = await store.find<{ id: string; reminders: number }>("Invoice");
      return Object.fromEntries(items.map((item) => [item.id, item.reminders]));
    };

    expect(await run(server, BEFORE)).toBe(0);
    expect(await run(server, DUE)).toBe(3);
    expect(await reminders()).toEqual({ old: 1, yesterday: 1, later: 0, never: 0 });
    expect(await store.get("Invoice", "old")).toMatchObject({ note: "please pay" });
    expect(await run(server, "2026-09-28T18:05:00.000Z")).toBe(0);
    expect(await run(server, NEXT)).toBe(3);
    expect(await reminders()).toEqual({ old: 2, yesterday: 2, later: 0, never: 0 });
  });

  it("run once however many servers there are, and also after one starts again", async () => {
    const { servers, store } = setup({ nightly: { ...NIGHTLY, run: "Invoice.remind", for: "true" } });
    for (let n = 0; n < 20; n++) await store.create("Invoice", invoice(`i${n}`));
    const all = async (at: string) => void (await Promise.all(servers.map((server) => server.runner.tick(at))));
    for (const at of [BEFORE, DUE, DUE, DUE]) await all(at);
    const { items } = await store.find<{ reminders: number }>("Invoice", {}, { limit: 100 });
    expect(items.map((item) => item.reminders)).toEqual(Array(20).fill(1));
  });

  it("make up for one run that was missed, not for each", async () => {
    const { servers, store } = setup({ nightly: { ...NIGHTLY, run: "Invoice.remind", for: "true" } });
    await store.create("Invoice", invoice("a"));
    await servers[0]!.runner.tick(BEFORE);
    // A week later, on a server that did not see the plan being made.
    await run(servers[1]!, "2026-10-05T12:00:00.000Z");
    expect(await store.get("Invoice", "a")).toMatchObject({ reminders: 1 });
    await run(servers[1]!, "2026-10-05T18:00:00.000Z");
    expect(await store.get("Invoice", "a")).toMatchObject({ reminders: 2 });
  });

  it("create a record a run, and delete those they pick", async () => {
    const { server, store } = setup({
      report: { ...NIGHTLY, run: "Report.create", input: { title: "Sales" } },
      clean: { ...NIGHTLY, run: "Invoice.delete", for: "status == 'late'" },
    });
    await store.create("Invoice", invoice("a", undefined, { status: "late" }));
    await store.create("Invoice", invoice("b"));
    await run(server, BEFORE);
    await run(server, DUE);
    const titles = async () => (await store.find<{ title: string }>("Report")).items.map((item) => item.title);
    expect(await titles()).toEqual(["Sales"]);
    expect((await store.find<{ id: string }>("Invoice")).items.map((item) => item.id)).toEqual(["b"]);
    await run(server, NEXT);
    expect(await titles()).toEqual(["Sales", "Sales"]);
  });

  it("create a record with the action that the model declares for it", async () => {
    const { server, store } = setup({ digest: { ...NIGHTLY, run: "Digest.create", input: { title: "Sales" } } });
    await run(server, BEFORE);
    await run(server, DUE);
    expect((await store.find("Digest")).items).toEqual([expect.objectContaining({ title: "Sales", by: "system" })]);
  });

  it("store the records that an action makes", async () => {
    const { server, store } = setup({ report: { ...NIGHTLY, run: "Invoice.report", for: "true" } });
    await store.create("Invoice", invoice("a"));
    await run(server, BEFORE);
    await run(server, DUE);
    expect((await store.find("Report")).items).toEqual([expect.objectContaining({ id: "r-a", title: "sent" })]);
  });

  it("move a workflow on, and tell those who watch the records", async () => {
    const { server, store } = setup({ nightly: { ...NIGHTLY, run: "Invoice.expire", for: "true" } });
    await store.create("Invoice", invoice("a"));
    await store.create("Invoice", invoice("b", undefined, { status: "late" }));
    const told = vi.spyOn(server as never as { broadcastChange: () => void }, "broadcastChange");
    await run(server, BEFORE);
    await run(server, DUE);
    expect(await store.get("Invoice", "a")).toMatchObject({ status: "late" });
    expect(told).toHaveBeenCalledTimes(1);
    expect(told).toHaveBeenCalledWith("Invoice", expect.objectContaining({ operation: "action", id: "a", action: "expire" }), expect.anything());
  });
});

describe("a schedule that cannot do what it says", () => {
  const start = async (schedules: Record<string, object>, records: object[], rest?: Record<string, unknown>) => {
    const store = new MemoryStore();
    for (const record of records) await store.create("Invoice", record as { id: string });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const server = new KerangkaServer(model(schedules, rest), { store });
    await run(server, BEFORE);
    const done = await run(server, DUE);
    return { store, server, done, said: warn.mock.calls.map((call) => String(call[0])) };
  };

  it("says what was refused, once, and does the rest", async () => {
    const { said, done, server } = await start({ nightly: { ...NIGHTLY, run: "Invoice.audit", for: "true" } }, [invoice("a")]);
    expect(done).toBe(2);
    expect(said).toEqual([expect.stringContaining("'Invoice.audit' was due on 'a' and is refused")]);
    expect(await server.runner.tick("2026-09-28T19:00:00.000Z")).toBe(0);
  });

  it("says that it may not create what the model has another role create", async () => {
    const { said, store } = await start({ refund: { ...NIGHTLY, run: "Refund.create" } }, []);
    expect(said).toEqual([expect.stringMatching(/'Refund\.create' was due .* refused.*PERMISSION_DENIED/)]);
    expect((await store.find("Refund")).items).toEqual([]);
  });

  it("tries a record again that failed for another reason, and only that one", async () => {
    vi.useFakeTimers({ now: Date.parse(BEFORE) });
    try {
      const store = new MemoryStore();
      for (const id of ["a", "b"]) await store.create("Invoice", invoice(id));
      const failed = vi.spyOn(console, "warn").mockImplementation(() => {});
      const server = new KerangkaServer(model({ nightly: { ...NIGHTLY, run: "Invoice.remind", for: "true" } }), { store });
      const update = store.update.bind(store);
      let down = true;
      store.update = (async (entity: string, id: string, ...rest: [never, never]) => {
        if (down && id === "a") throw new Error("disk is full");
        return update(entity, id, ...rest);
      }) as never;
      await run(server, BEFORE);
      vi.setSystemTime(Date.parse(DUE));
      await run(server, DUE);
      expect(await store.get("Invoice", "a")).toMatchObject({ reminders: 0 });
      expect(await store.get("Invoice", "b")).toMatchObject({ reminders: 1 });
      expect(String(failed.mock.calls[0]?.join(" "))).toContain("disk is full");
      down = false;
      vi.setSystemTime(Date.parse(DUE) + 2000);
      expect(await server.runner.tick()).toBe(1);
      expect(await store.get("Invoice", "a")).toMatchObject({ reminders: 1 });
      expect(await store.get("Invoice", "b")).toMatchObject({ reminders: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the tenants of the records apart", async () => {
    const multitenancy = { strategy: "discriminator", field: "orgId" };
    const store = new MemoryStore();
    const server = new KerangkaServer(
      model({ nightly: { ...NIGHTLY, run: "Invoice.remind", for: "true" } }, { multitenancy }),
      { store, quiet: true }
    );
    await store.create("Invoice", invoice("a", undefined, { orgId: "one" }), { tenantId: "one" });
    await store.create("Invoice", invoice("b", undefined, { orgId: "two" }), { tenantId: "two" });
    const run = vi.spyOn(server.engine, "run");
    await server.runner.tick(BEFORE);
    await server.runner.tick(DUE);
    await server.runner.tick(DUE);
    expect(run.mock.calls.map((call) => (call[4] as { tenantId?: string }).tenantId).sort()).toEqual(["one", "two"]);
    expect(await store.get("Invoice", "a", { tenantId: "one" })).toMatchObject({ reminders: 1, orgId: "one" });
    expect(await store.get("Invoice", "b", { tenantId: "two" })).toMatchObject({ reminders: 1, orgId: "two" });
  });
});
