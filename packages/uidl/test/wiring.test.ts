import { describe, expect, it, vi } from "vitest";
import { routeParams, seedFormFromRecord, seedRouteParams, withReferenceLabels, withRowRoutes } from "../src/wiring.js";
import type { DataAdapter, Query, QueryResult } from "../src/types.js";

function createFakeStore(initial: Record<string, unknown> = {}) {
  let state: Record<string, unknown> = { ...initial };
  const listeners = new Set<() => void>();
  return {
    get state() {
      return state;
    },
    setState(path: string, value: unknown) {
      const keys = path.split(".");
      const last = keys.pop()!;
      let cursor = state;
      for (const key of keys) {
        if (typeof cursor[key] !== "object" || cursor[key] === null) cursor[key] = {};
        cursor = cursor[key] as Record<string, unknown>;
      }
      cursor[last] = value;
      listeners.forEach((listener) => listener());
    },
    getValue(path?: string) {
      if (!path) return state;
      let cursor: unknown = state;
      for (const key of path.split(".")) {
        if (cursor === null || typeof cursor !== "object" || !(key in (cursor as Record<string, unknown>))) {
          return undefined;
        }
        cursor = (cursor as Record<string, unknown>)[key];
      }
      return cursor;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

describe("routeParams", () => {
  it("extracts named segments and decodes them", () => {
    expect(routeParams("/invoice/:id", "/invoice/INV%201")).toEqual({ id: "INV 1" });
  });

  it("returns an empty object when the pattern is static and matches", () => {
    expect(routeParams("/invoices", "/invoices")).toEqual({});
  });

  it("returns undefined when the path does not match", () => {
    expect(routeParams("/invoice/:id", "/invoice")).toBeUndefined();
    expect(routeParams("/invoice/:id", "/customer/C-1")).toBeUndefined();
  });

  it("ignores trailing slashes", () => {
    expect(routeParams("/invoice/:id/", "/invoice/INV-1/")).toEqual({ id: "INV-1" });
  });
});

describe("seedRouteParams", () => {
  it("writes state.params when the path matches", () => {
    const store = createFakeStore();
    expect(seedRouteParams(store, "/invoice/:id", "/invoice/INV-1")).toBe(true);
    expect(store.getValue("params")).toEqual({ id: "INV-1" });
  });

  it("leaves state.params alone when the path does not match", () => {
    const store = createFakeStore();
    expect(seedRouteParams(store, "/invoice/:id", "/invoices")).toBe(false);
    expect(store.getValue("params")).toBeUndefined();
  });
});

describe("seedFormFromRecord", () => {
  it("copies the first record row into state.form", () => {
    const store = createFakeStore({ $data: { record: { rows: [{ id: "INV-1", number: "A-1" }] } } });
    seedFormFromRecord(store);
    expect(store.getValue("form")).toEqual({ id: "INV-1", number: "A-1" });
  });

  it("seeds a blank form when the record query has no rows", () => {
    const store = createFakeStore({ $data: { record: { rows: [] } } });
    seedFormFromRecord(store);
    expect(store.getValue("form")).toEqual({});
  });

  it("keeps the form in step when the record resolves again", () => {
    const store = createFakeStore({ $data: { record: { rows: [] } } });
    seedFormFromRecord(store);
    store.setState("$data.record.rows", [{ id: "INV-1" }]);
    expect(store.getValue("form")).toEqual({ id: "INV-1" });
  });

  it("applies the transform before writing state.form", () => {
    const store = createFakeStore({ $data: { record: { rows: [{ id: "INV-1", total: 5 }] } } });
    seedFormFromRecord(store, { transform: (record) => ({ ...record, total: Number(record.total) * 100 }) });
    expect(store.getValue("form")).toEqual({ id: "INV-1", total: 500 });
  });

  it("does not write again for an unchanged record (no self-triggered loop)", () => {
    const store = createFakeStore({ $data: { record: { rows: [{ id: "INV-1" }] } } });
    const setState = vi.spyOn(store, "setState");
    seedFormFromRecord(store);
    store.setState("$data.record.rows", [{ id: "INV-1" }]);
    expect(setState.mock.calls.filter(([path]) => path === "form")).toHaveLength(1);
  });

  it("unsubscribes when the returned function is called", () => {
    const store = createFakeStore({ $data: { record: { rows: [] } } });
    const stop = seedFormFromRecord(store);
    stop();
    store.setState("$data.record.rows", [{ id: "INV-1" }]);
    expect(store.getValue("form")).toEqual({});
  });
});

describe("withRowRoutes", () => {
  function fakeAdapter(result: QueryResult): DataAdapter {
    return {
      query: async <T = Record<string, unknown>>() => result as QueryResult<T>,
      get: async <T = Record<string, unknown>>() => undefined as { record: T; meta: { version: number } } | undefined,
      create: async <T = Record<string, unknown>>() => ({ record: {} as T, meta: { version: 1 } }),
      update: async <T = Record<string, unknown>>() => ({ record: {} as T, meta: { version: 1 } }),
      remove: async () => {},
      transition: async <T = Record<string, unknown>>() => ({ record: {} as T, meta: { version: 1 } }),
      report: async <T = unknown>() => undefined as T,
    };
  }

  it("decorates rows with the route the template builds", async () => {
    const adapter = withRowRoutes(fakeAdapter({ rows: [{ id: "INV-1" }], total: 1, page: 1, pageSize: 20 }), () =>
      "/invoice/:id",
    );
    const result = await adapter.query({ collection: "Invoice" });
    expect(result.rows).toEqual([{ id: "INV-1", route: "/invoice/INV-1" }]);
  });

  it("leaves rows alone when routeFor returns undefined", async () => {
    const rows = [{ id: "INV-1" }];
    const adapter = withRowRoutes(fakeAdapter({ rows, total: 1, page: 1, pageSize: 20 }), () => undefined);
    const result = await adapter.query({ collection: "Invoice" });
    expect(result.rows).toEqual(rows);
  });

  it("passes the query through so routeFor can decide by collection", async () => {
    const seen: Query[] = [];
    const adapter = withRowRoutes(fakeAdapter({ rows: [], total: 0, page: 1, pageSize: 20 }), (query) => {
      seen.push(query);
      return undefined;
    });
    await adapter.query({ collection: "Customer" });
    expect(seen).toEqual([{ collection: "Customer" }]);
  });

  it("forwards non-query operations to the wrapped adapter", async () => {
    const remove = vi.fn(async () => {});
    const adapter = withRowRoutes({ ...fakeAdapter({ rows: [], total: 0, page: 1, pageSize: 20 }), remove }, () => undefined);
    await adapter.remove("Invoice", "INV-1");
    expect(remove).toHaveBeenCalledWith("Invoice", "INV-1", undefined);
  });
});

describe("withReferenceLabels", () => {
  const customers: Record<string, Record<string, unknown>> = {
    "c-1": { id: "c-1", name: "Acme", email: "billing@acme.test" },
    "c-2": { id: "c-2", name: "Globex", email: "ap@globex.test" },
  };
  const references = [{ field: "customer", entity: "Customer", fields: ["name", "email"] }];

  function adapterOf(rows: Record<string, unknown>[], get = vi.fn(async (_: string, id: string) => (customers[id] ? { record: customers[id]!, meta: { version: 1 } } : undefined))) {
    const adapter: DataAdapter = {
      query: async <T = Record<string, unknown>>() => ({ rows: rows as T[], total: rows.length, page: 1, pageSize: 20 }),
      get: get as unknown as DataAdapter["get"],
      create: async <T = Record<string, unknown>>() => ({ record: {} as T, meta: { version: 1 } }),
      update: async <T = Record<string, unknown>>() => ({ record: {} as T, meta: { version: 1 } }),
      remove: async () => {},
      transition: async <T = Record<string, unknown>>() => ({ record: {} as T, meta: { version: 1 } }),
      report: async <T = unknown>() => undefined as T,
    };
    return { adapter, get };
  }

  it("gives each row the target fields its columns read, and keeps the row's own fields", async () => {
    const { adapter } = adapterOf([{ id: "INV-1", customer: "c-1" }, { id: "INV-2", customer: "c-2" }]);
    const result = await withReferenceLabels(adapter, () => references).query({ collection: "Invoice" });
    expect(result.rows).toEqual([
      { id: "INV-1", customer: "c-1", "customer.name": "Acme", "customer.email": "billing@acme.test" },
      { id: "INV-2", customer: "c-2", "customer.name": "Globex", "customer.email": "ap@globex.test" },
    ]);
    expect(result.total).toBe(2);
  });

  it("reads each distinct target once per query", async () => {
    const { adapter, get } = adapterOf([{ id: "1", customer: "c-1" }, { id: "2", customer: "c-1" }, { id: "3", customer: "c-2" }]);
    await withReferenceLabels(adapter, () => references).query({ collection: "Invoice" });
    expect(get.mock.calls.map((call) => call[1]).sort()).toEqual(["c-1", "c-2"]);
  });

  it("leaves the cells empty for a target that is gone or that the caller may not read", async () => {
    const get = vi.fn(async (_: string, id: string) => {
      if (id === "c-2") throw new Error("forbidden");
      return customers[id] ? { record: customers[id]!, meta: { version: 1 } } : undefined;
    });
    const { adapter } = adapterOf([{ id: "1", customer: "c-1" }, { id: "2", customer: "c-2" }, { id: "3", customer: "c-404" }, { id: "4", customer: "" }, { id: "5" }], get);
    const result = await withReferenceLabels(adapter, () => references).query({ collection: "Invoice" });
    expect(result.rows.map((row) => (row as Record<string, unknown>)["customer.name"])).toEqual(["Acme", undefined, undefined, undefined, undefined]);
    expect(get.mock.calls.map((call) => call[1]).sort()).toEqual(["c-1", "c-2", "c-404"]);
  });

  it("decides by query, and leaves other collections alone", async () => {
    const { adapter, get } = adapterOf([{ id: "1", customer: "c-1" }]);
    const wrapped = withReferenceLabels(adapter, (query) => (query.collection === "Invoice" ? references : undefined));
    expect((await wrapped.query({ collection: "Customer" })).rows).toEqual([{ id: "1", customer: "c-1" }]);
    expect(get).not.toHaveBeenCalled();
  });

  it("forwards the other operations to the wrapped adapter", async () => {
    const remove = vi.fn(async () => {});
    const { adapter } = adapterOf([]);
    await withReferenceLabels({ ...adapter, remove }, () => references).remove("Invoice", "INV-1");
    expect(remove).toHaveBeenCalledWith("Invoice", "INV-1", undefined);
  });
});
