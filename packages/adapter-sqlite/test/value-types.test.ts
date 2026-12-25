import { DatabaseSync } from "node:sqlite";
import { compile, diffDatabaseSchema, generateDDL } from "@kerangka/compiler";
import { describe, expect, it } from "vitest";
import { SqliteStore } from "../src/index.js";

const kir = compile(
  JSON.stringify({
    kerangka: "0.1",
    app: "value-types",
    types: { Score: "int >= 0", Open: "boolean" },
    entities: { Doc: { fields: { score: "Score", open: "Open", total: "std:Money", stops: "list(Money)" } } },
  })
);

/** The same model as 0.8.1 compiled it: each named type kept its name and had a TEXT column. */
const before = structuredClone(kir);
before.entities.Doc!.fields.score = { type: "Score", required: false };
before.entities.Doc!.fields.open = { type: "Open", required: false };
before.entities.Doc!.fields.total = { type: "std:Money", required: false };
before.types = { "std:Money": kir.types!.Money! };

describe("named types in a database", () => {
  it("gives a scalar type its base column and an object type a JSON column", () => {
    expect(generateDDL(kir, { dialect: "postgres" })).toMatch(/"score" INTEGER[\s\S]*"open" BOOLEAN[\s\S]*"total" JSONB[\s\S]*"stops" JSONB/);
    expect(generateDDL(kir, { dialect: "sqlite" })).toMatch(/"total" TEXT/);
  });

  it("does not change the column of an object type that was stored before", () => {
    const steps = diffDatabaseSchema(before, kir, { dialect: "postgres", allowDestructive: true }).steps;
    expect(steps.filter((s) => s.type === "alter_column_type").map((s) => s.column)).toEqual(["score", "open"]);
  });

  it("reads and writes a table that 0.8.1 made", async () => {
    const database = new DatabaseSync(":memory:");
    database.exec(generateDDL(before, { dialect: "sqlite" }));
    const store = new SqliteStore({ kir, database });
    store.initSchema();
    await store.create("Doc", { id: "d1", score: 50, open: false, total: { amount: 1, currency: "USD" } });
    expect(await store.get("Doc", "d1")).toMatchObject({ score: 50, open: false, total: { amount: 1, currency: "USD" } });
    const found = await store.find("Doc", { score: 50 });
    expect(found.items).toHaveLength(1);
    // A number that stands in the text column as it was sent, and a blank, which is none.
    database.exec("INSERT INTO doc (id, score, open) VALUES ('d2', '7', '0'), ('d3', '', '')");
    const ids = async (filter: Record<string, unknown>) => (await store.find("Doc", filter)).items.map((doc) => doc.id);
    expect(await ids({ score: 7 })).toEqual(["d2"]);
    expect(await ids({ score: 0 })).toEqual([]);
    expect((await ids({ open: false })).sort()).toEqual(["d1", "d2"]);
  });
});
