/**
 * Property names reach a store from requests: a query parameter, a key of a JSON body, a field of
 * a cursor. The store quoted them without looking inside, so a name holding a double quote ended
 * the identifier and the rest of it ran as SQL: a list crossed tenants, and a body key created or
 * dropped a table. A plain unknown name in a body added a column to the table for good.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { UnknownFieldError } from "@kerangka/ports";
import { SqliteStore } from "../src/index.js";

const kir = compile({
  kerangka: "0.1",
  app: "field-names",
  multitenancy: { strategy: "discriminator", field: "tenantId" },
  entities: {
    Leave: { fields: { title: "string!", daysOff: "int", status: "enum(draft, approved) = draft" } },
    Order: { fields: { group: "string", select: "int" } },
  },
} as never);

const columnsOf = (store: SqliteStore, table: string) =>
  (store.db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((c) => c.name);
const tables = (store: SqliteStore) =>
  (store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);

const refusal = async (run: () => Promise<unknown>) => run().then(() => undefined, (err: unknown) => err);

describe.each([
  ["with a schema from the model", true],
  ["with a table built from the first record", false],
])("field names in SQL, %s", (_name, schema) => {
  let store: SqliteStore;

  beforeEach(async () => {
    store = new SqliteStore({ kir });
    if (schema) store.initSchema();
    await store.create("Leave", { id: "a-1", title: "A", daysOff: 3 }, { tenantId: "A" });
    await store.create("Leave", { id: "b-1", title: "B", daysOff: 9 }, { tenantId: "B" });
  });

  it("does not run a filter name as SQL", async () => {
    for (const name of ['id"=?or"id"is/**/not/**/null/**/or"id', 'title" = "title" OR "title', "title;--", "title'"]) {
      const err = await refusal(() => store.find("Leave", { [name]: "zzz" }, { tenantId: "A" }));
      expect(err, name).toBeInstanceOf(UnknownFieldError);
    }
  });

  it("does not run a sort name or a sort direction as SQL", async () => {
    const byName = await refusal(() => store.find("Leave", undefined, { sort: { '(select/**/1)"': "asc" } }));
    expect(byName).toBeInstanceOf(UnknownFieldError);
    const byDirection = await refusal(() =>
      store.find("Leave", undefined, { sort: { title: "asc, (SELECT 1)" as "asc" } })
    );
    expect(byDirection).toBeInstanceOf(RangeError);
  });

  it("does not run a created or updated property name as SQL", async () => {
    const before = tables(store);
    const drop = 'x"/**/text);drop/**/table/**/_timers;--';
    const add = 'x"/**/text;create/**/table/**/pwned(a);--';
    for (const name of [drop, add]) {
      expect(await refusal(() => store.create("Leave", { id: "x", title: "X", [name]: 1 }))).toBeInstanceOf(UnknownFieldError);
      expect(await refusal(() => store.update("Leave", "a-1", { [name]: 1 }))).toBeInstanceOf(UnknownFieldError);
    }
    expect(tables(store)).toEqual(before);
  });

  it("does not add a column for a property the model does not declare", async () => {
    const before = columnsOf(store, "leave");
    expect(await refusal(() => store.update("Leave", "a-1", { evil_col: "1" }))).toBeInstanceOf(UnknownFieldError);
    expect(await refusal(() => store.create("Leave", { id: "x", title: "X", evilCol: "1" }))).toBeInstanceOf(UnknownFieldError);
    expect(columnsOf(store, "leave")).toEqual(before);
  });

  it("names the entity and the field in the refusal", async () => {
    const err = (await refusal(() => store.find("Leave", { nope: "1" }))) as UnknownFieldError;
    expect(err.entityName).toBe("Leave");
    expect(err.field).toBe("nope");
  });

  it("still filters and sorts by a declared property, a key, and what the store keeps itself", async () => {
    expect((await store.find("Leave", { daysOff: 3 })).total).toBe(1);
    expect((await store.find("Leave", { id: "b-1" })).total).toBe(1);
    expect((await store.find("Leave", { version: 1 }, { sort: { daysOff: "desc", createdAt: "asc" } })).items.map((r) => r.id)).toEqual(["b-1", "a-1"]);
  });

  it("matches nothing, rather than failing, on a declared property no stored record has had yet", async () => {
    expect((await store.find("Leave", { status: "approved" })).total).toBe(0);
    expect((await store.find("Leave", undefined, { sort: { status: "asc" } })).total).toBe(2);
  });

  it("refuses a page size or an offset that is not a whole number", async () => {
    for (const page of [{ limit: Number.NaN }, { limit: 1.5 }, { limit: 10, offset: Number.NaN }]) {
      expect(await refusal(() => store.find("Leave", undefined, page))).toBeInstanceOf(RangeError);
    }
  });

  it("stores and finds an entity and fields named with SQL words", async () => {
    await store.create("Order", { id: "o-1", group: "g", select: 2 }, { tenantId: "A" });
    await store.update("Order", "o-1", { select: 3 }, { tenantId: "A" });
    expect((await store.find("Order", { group: "g" }, { sort: { select: "asc" } })).items).toMatchObject([{ id: "o-1", select: 3 }]);
  });
});

describe("a store without a model", () => {
  it("builds columns from ordinary names and refuses any other", async () => {
    const store = new SqliteStore();
    await store.create("Thing", { id: "t-1", unitPrice: 2 });
    await store.update("Thing", "t-1", { extraNote: "n" });
    expect(await store.get("Thing", "t-1")).toMatchObject({ id: "t-1", unit_price: 2, extra_note: "n" });
    expect(await refusal(() => store.create("Thing", { id: "t-2", 'a" text);--': 1 }))).toBeInstanceOf(UnknownFieldError);
    expect(await refusal(() => store.create('T"hing', { id: "t-3" }))).toBeUndefined();
  });
});

describe("a write inside a tenant", () => {
  it("cannot place or move a record outside it", async () => {
    const store = new SqliteStore({ kir });
    store.initSchema();
    await store.create("Leave", { id: "a-1", title: "A", tenantId: "B" }, { tenantId: "A" });
    expect(await store.get("Leave", "a-1", { tenantId: "B" })).toBeNull();
    await store.update("Leave", "a-1", { tenantId: "B", title: "moved" }, { tenantId: "A" });
    expect(await store.get("Leave", "a-1", { tenantId: "B" })).toBeNull();
    expect(await store.get("Leave", "a-1", { tenantId: "A" })).toMatchObject({ title: "moved", tenantId: "A" });
  });
});
