import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compile, declaredStoreRules, type KIRDocument } from "@kerangka/compiler";
import { evaluateWhereInMemory, fieldTypeLookup, listMatching } from "@kerangka/adapter-hono";
import { PostgresStore } from "@kerangka/adapter-postgres";
import { SqliteStore } from "@kerangka/adapter-sqlite";
import { MemoryStore, type StorePort } from "@kerangka/ports";
import { Pool } from "pg";

/**
 * One model, one set of records, and every store: what is written is read back, and a list is the
 * list the engine would make. A store that answers a predicate itself (ADR-0058) is right only if
 * no reader can tell, so every predicate below is answered twice, by the store and by the engine
 * over all of the records.
 */
const connectionString = process.env.KERANGKA_POSTGRES_URL;
const SCHEMA = "store_parity";

const kir = compile({
  kerangka: "0.1",
  app: "store-parity",
  entities: {
    // Declared before what it refers to, and referred to by it: tables come in no useful order.
    Item: {
      fields: {
        id: "string!",
        qty: "int!",
        stock: "int",
        price: "decimal(12,2)!",
        cost: "decimal(12,2)",
        ratio: "float!",
        share: "float",
        active: "bool!",
        hidden: "bool",
        label: "string!",
        note: "text",
        mail: "email",
        grade: "enum(a, b, c)",
        due: "date",
        at: "datetime",
        meta: "json",
        tags: "list<string>",
        place: "Place",
        fee: "std:Money",
        team: "ref(Team)",
        slot: "ref(Slot)",
      },
    },
    Team: { fields: { id: "uuid!", name: "string!", first: "ref(Item)" } },
    Slot: { key: "no", fields: { no: "int!", name: "string!" } },
    Place: { embedded: true, fields: { city: "string!", floor: "int" } },
  },
} as never);

const TEAM = "6f1f7c52-6a0e-4c0b-8d0e-0a4c1d2e3f40";
const full = {
  id: "full",
  qty: 5,
  stock: -3,
  price: 20.5,
  cost: 0,
  ratio: 0.1,
  share: 2.5,
  active: true,
  hidden: false,
  label: "Closed",
  note: "[1,2]",
  mail: "a@example.com",
  grade: "b",
  due: "2026-03-01",
  at: "2026-03-01T10:20:30.000Z",
  meta: { deep: [1, { two: "2" }], text: "x" },
  tags: ["one", "two"],
  place: { city: "Bandung", floor: 3 },
  fee: { amount: "12.50", currency: "IDR" },
  team: TEAM,
  slot: 7,
};

/** Few values for each field, so that every comparison has records on both of its sides and on neither. */
function records(): Record<string, unknown>[] {
  const pick = <T>(values: readonly T[], index: number): T => values[index % values.length]!;
  return Array.from({ length: 60 }, (_, index) => {
    const record: Record<string, unknown> = {
      id: `r-${String(index).padStart(2, "0")}`,
      qty: pick([-1, 0, 5, 10, 2147483647], index),
      stock: pick([null, 0, 5, 10], index),
      price: pick([0, 9.5, 20, 100, 9999999999.99], index),
      cost: pick([null, 9.5, 100], index),
      ratio: pick([0.1, 0.5, 1, 1e-7], index),
      share: pick([null, 0.1, 0.3], index),
      active: index % 2 === 0,
      hidden: pick([null, true, false], index),
      label: pick(["open", "Open", "closed", "", " open"], index),
      note: pick([null, "", "open", "{}", "null"], index),
      grade: pick([null, "a", "b", "c"], index),
      team: pick([null, TEAM], index),
      slot: pick([null, 7], index),
    };
    for (const [field, value] of Object.entries(record)) if (value === null) delete record[field];
    return record;
  });
}

const get = (field: string) => ["get", field];
const LITERALS: Record<string, readonly unknown[]> = {
  qty: [0, 5, 10.5, 2147483648, "5", null, true],
  stock: [0, 5, -1, "5", null],
  price: [9.5, 20, 9999999999.99, "20", null],
  cost: [9.5, 0, null],
  ratio: [0.1, 0.5, 0.0000001],
  share: [0.1, 0.2, null],
  active: [true, false, null, 1],
  hidden: [true, false, null],
  label: ["open", "OPEN", "", null],
  note: ["", "open", "{}", null],
  grade: ["b", "z", null],
  team: [TEAM, "none", null],
  slot: [7, "7", null],
};
const OPERATORS = ["==", "!=", "<>", "<", "<=", ">", ">="] as const;

function predicates(): unknown[] {
  const simple: unknown[] = [];
  for (const [field, values] of Object.entries(LITERALS)) {
    for (const value of values) {
      for (const operator of OPERATORS) simple.push([operator, get(field), value], [operator, value, get(field)]);
    }
    const listed = values.filter((value) => value !== null);
    simple.push(["in", get(field), ["literal", listed]], ["in", get(field), ["literal", []]]);
    simple.push(["in", get(field), ["literal", values.slice(0, 1)]], ["is_null", get(field)], get(field));
  }
  const all: unknown[] = [true, false, ["==", get("qty"), get("stock")], ["==", get("at"), "2026"], ...simple];
  all.push(...simple.map((predicate) => ["not", predicate]));
  // Every pair would be a hundred thousand; a fixed stride pairs each predicate with a few others.
  simple.forEach((predicate, index) => {
    const other = simple[(index * 37 + 11) % simple.length];
    const third = simple[(index * 53 + 29) % simple.length];
    all.push(["and", predicate, other], ["or", predicate, other]);
    all.push(["not", ["or", predicate, ["not", ["and", other, third]]]]);
  });
  return all;
}

const stores: Array<{ name: string; skip?: boolean; open: () => Promise<{ store: StorePort; close: () => Promise<void> }> }> = [
  {
    name: "MemoryStore",
    open: async () => ({ store: new MemoryStore(undefined, declaredStoreRules(kir)), close: async () => undefined }),
  },
  {
    name: "SqliteStore",
    open: async () => {
      const store = new SqliteStore({ kir });
      store.initSchema();
      return { store, close: async () => store.db.close() };
    },
  },
  {
    name: "SqliteStore, on tables made from the data",
    open: async () => {
      const store = new SqliteStore({ kir });
      return { store, close: async () => store.db.close() };
    },
  },
  { name: "PostgresStore", skip: !connectionString, open: () => openPostgres(kir) },
];

async function openPostgres(model: KIRDocument): Promise<{ store: StorePort; close: () => Promise<void> }> {
  const pool = new Pool({ connectionString, max: 4, options: `-c search_path=${SCHEMA}` });
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}`);
  const store = new PostgresStore({ kir: model, executor: pool });
  await store.initSchema();
  return {
    store,
    close: async () => {
      await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
      await pool.end();
    },
  };
}

for (const { name, skip, open } of stores) {
  describe.skipIf(skip ?? false)(`${name} and the engine`, () => {
    let store: StorePort;
    let close: () => Promise<void>;
    let everything: Record<string, unknown>[];

    beforeAll(async () => {
      ({ store, close } = await open());
      await store.create("Team", { id: TEAM, name: "Core" });
      await store.create("Slot", { no: 7, name: "Seven" });
      for (const record of records()) await store.create("Item", record);
      everything = (await store.find<Record<string, unknown>>("Item")).items;
    });

    afterAll(() => close());

    it("reads back what was written, for every type of field", async () => {
      await store.transaction(async (tx) => {
        await tx.create("Item", full);
        const read = (await tx.get<Record<string, unknown>>("Item", "full"))!;
        for (const [field, value] of Object.entries(full)) {
          // A decimal may come back as the text that holds all of its digits.
          const got = kir.entities.Item!.fields[field]!.type === "decimal" ? Number(read[field]) : read[field];
          expect(got, field).toEqual(value);
        }
        throw new Error("undo");
      }).catch((error: Error) => {
        if (error.message !== "undo") throw error;
      });
      expect(await store.get("Item", "full")).toBeNull();
    });

    it("lists what the engine lists, page by page, for every predicate", async () => {
      expect(everything).toHaveLength(60);
      const typeOf = fieldTypeLookup(kir, "Item");
      const wrong: string[] = [];
      let exact = 0;
      const cases = predicates();
      for (const where of cases) {
        const expected = evaluateWhereInMemory(everything, where, undefined, typeOf).map((record) => record.id);
        const answered = await store.find<Record<string, unknown>>("Item", undefined, { where, exactPage: { limit: 1000, offset: 0 } });
        const ids = answered.items.map((record) => record.id);
        const missing = expected.filter((id) => !ids.includes(id));
        if (missing.length > 0) wrong.push(`${JSON.stringify(where)} loses ${missing.join(" ")}`);
        if (!answered.exact) continue;
        exact += 1;
        if (ids.length !== expected.length || answered.total !== expected.length) {
          wrong.push(`${JSON.stringify(where)} is not exact: ${ids.length} of ${expected.length}`);
        }
      }
      expect(wrong).toEqual([]);
      // A store that answered nothing by itself would pass, and read the whole table for each page.
      if (name !== "MemoryStore") expect(exact / cases.length).toBeGreaterThan(0.25);
      // Thousands of questions to a database, which a busy machine does not answer in five seconds.
    }, 60_000);

    it("pages through a list without a gap or a repeat", async () => {
      const where = ["or", [">", get("stock"), 0], ["==", get("hidden"), false]];
      const expected = evaluateWhereInMemory(everything, where, undefined, fieldTypeLookup(kir, "Item"));
      for (const orderBy of [undefined, [{ field: "active", direction: "desc" as const }], [{ field: "grade", direction: "asc" as const }]]) {
        const seen: unknown[] = [];
        for (let offset = 0; offset < 60; offset += 7) {
          const page = await listMatching(store, kir, "Item", { where, orderBy, limit: 7, offset });
          expect(page.total).toBe(expected.length);
          seen.push(...page.items.map((record) => record.id));
        }
        expect(seen).toHaveLength(expected.length);
        expect(new Set(seen).size).toBe(expected.length);
      }
    });

    it("answers a question about a value no record can have with nothing", async () => {
      expect(await store.get("Team", "not-a-uuid")).toBeNull();
      expect((await store.find("Team", { id: "not-a-uuid" })).items).toEqual([]);
      expect((await store.find("Item", undefined, { search: "OPEN" })).total).toBeGreaterThan(0);
      expect((await store.find("Slot", undefined, { search: "sev" })).total).toBe(1);
    });

    it("does not find a record by a field that is not searched", async () => {
      const found = async (search: string, unsearched?: string[]) => (await store.find("Slot", undefined, { search, unsearched })).total;
      expect(await found("sev", ["name"])).toBe(0);
      expect(await found("7", ["name"])).toBe(1);
      expect(await found("sev", [])).toBe(1);
    });
  });
}
