import { describe, expect, it } from "vitest";
import { compile, generateDDL } from "@kerangka/compiler";
import { PostgresQueryBuilder, PostgresStore } from "../src/index.js";

/**
 * What a real PostgreSQL database showed that a faked driver had not: every update through the
 * server failed, a `date` moved a day back each time it was saved, and `float` and `json` came
 * back as text.
 */
const kir = compile({
  kerangka: "0.1",
  app: "pg-runtime",
  entities: {
    Task: {
      fields: {
        id: "string!",
        title: "string!",
        due: "date",
        at: "datetime",
        ratio: "float",
        meta: "json",
        tags: "list<string>",
      },
    },
  },
} as never);

/** The columns an `UPDATE` assigns, in order. */
const assignedColumns = (sql: string) =>
  sql
    .slice(sql.indexOf(" SET ") + 5, sql.indexOf(" WHERE "))
    .split(", ")
    .map((assignment) => assignment.split(" = ")[0]);

describe("an update that sends the whole record back", () => {
  const builder = new PostgresQueryBuilder(kir);
  const record = {
    id: "t1",
    title: "two",
    createdAt: "2026-01-01T00:00:00.000Z",
    updated_at: "2025-05-05T00:00:00.000Z",
    updated_by: "someone",
    version: 4,
  };

  it("assigns each column once", () => {
    const { sql } = builder.buildUpdate("Task", "t1", record, { actor: { id: "dev" }, expectedVersion: 4 });
    const columns = assignedColumns(sql);
    expect(new Set(columns).size).toBe(columns.length);
    expect(columns).toEqual(expect.arrayContaining(["title", "updated_at", "updated_by", "version"]));
  });

  it("sets the time, the actor and the next version itself, whatever the record held", () => {
    const { sql, values } = builder.buildUpdate("Task", "t1", record, { actor: { id: "dev" }, expectedVersion: 4 });
    expect(sql).toContain("updated_at = CURRENT_TIMESTAMP");
    expect(sql).toContain("version = version + 1");
    expect(values).toContain("dev");
    expect(values).not.toContain("someone");
    expect(values).not.toContain("2025-05-05T00:00:00.000Z");
  });

  it("keeps what the record holds where the statement sets nothing of its own", () => {
    const { sql, values } = builder.buildUpdate("Task", "t1", record);
    const columns = assignedColumns(sql);
    expect(new Set(columns).size).toBe(columns.length);
    expect(columns).toContain("updated_by");
    expect(values).toContain("someone");
  });

  it("counts the change although nobody asked for a check, so that the next one who does sees it", () => {
    const { sql, values } = builder.buildUpdate("Task", "t1", record);
    expect(sql).toContain("version = version + 1");
    expect(values).not.toContain(4);
  });
});

describe("values on their way into a statement", () => {
  const builder = new PostgresQueryBuilder(kir);
  const bound = (patch: Record<string, unknown>) => builder.buildUpdate("Task", "t1", patch).values[0];

  it("writes a json document and a list as JSON text, a string included", () => {
    expect(bound({ meta: { k: [1] } })).toBe('{"k":[1]}');
    expect(bound({ meta: "abc" })).toBe('"abc"');
    expect(bound({ meta: 3 })).toBe("3");
    expect(bound({ tags: ["a"] })).toBe('["a"]');
  });

  it("writes a Date in a date field as the day it stands for, and elsewhere as its instant", () => {
    expect(bound({ due: new Date(2026, 2, 1) })).toBe("2026-03-01");
    expect(bound({ at: new Date("2026-03-01T10:20:30.000Z") })).toBe("2026-03-01T10:20:30.000Z");
  });
});

describe("a row on its way out of the database", () => {
  /** An executor that answers every statement with one row, as the `pg` driver would build it. */
  const answering = (row: Record<string, unknown>) => ({
    async query(): Promise<{ rows: never[] }> {
      return { rows: [row as never] };
    },
  });

  const read = async (row: Record<string, unknown>) =>
    new PostgresStore({ executor: answering(row), kir }).get<Record<string, unknown>>("Task", "t1");

  it("gives a date back as the day that was stored, not the day before in UTC", async () => {
    // `pg` builds a `date` as midnight local time, which is what `new Date(y, m, d)` makes.
    const task = await read({ id: "t1", due: new Date(2026, 2, 1) });
    expect(task!.due).toBe("2026-03-01");
  });

  it("gives timestamps back as text", async () => {
    const task = await read({
      id: "t1",
      at: new Date("2026-03-01T10:20:30.000Z"),
      created_at: new Date("2026-01-02T03:04:05.000Z"),
    });
    expect(task!.at).toBe("2026-03-01T10:20:30.000Z");
    expect(task!.created_at).toBe("2026-01-02T03:04:05.000Z");
  });

  it("gives a float from a table that stored it as text back as a number", async () => {
    expect((await read({ id: "t1", ratio: "0.5" }))!.ratio).toBe(0.5);
    expect((await read({ id: "t1", ratio: 0.5 }))!.ratio).toBe(0.5);
    expect((await read({ id: "t1", ratio: null }))!.ratio).toBeNull();
    expect((await read({ id: "t1", title: "12" }))!.title).toBe("12");
  });
});

describe("column types", () => {
  const columns = (dialect: "postgres" | "sqlite") => generateDDL(kir, { dialect });

  it("makes a float a number and a json document jsonb in PostgreSQL", () => {
    expect(columns("postgres")).toContain('"ratio" DOUBLE PRECISION');
    expect(columns("postgres")).toContain('"meta" JSONB');
  });

  it("makes a float REAL and a json document TEXT in SQLite", () => {
    expect(columns("sqlite")).toContain('"ratio" REAL');
    expect(columns("sqlite")).toContain('"meta" TEXT');
  });
});

describe("a json field in a table that an earlier version made", () => {
  const TEXT = 25;
  const JSONB = 3802;
  const readFrom = (dataTypeID: number | undefined, meta: unknown) => {
    const fields = dataTypeID === undefined ? undefined : [{ name: "meta", dataTypeID }];
    const executor = { query: async () => ({ rows: [{ id: "t1", meta }], fields }) as never };
    return new PostgresStore({ kir, executor }).get<{ meta: unknown }>("Task", "t1").then((record) => record!.meta);
  };

  it("reads the document out of a TEXT column", async () => {
    expect(await readFrom(TEXT, '{"k":[1]}')).toEqual({ k: [1] });
    expect(await readFrom(TEXT, "not a document")).toBe("not a document");
    expect(await readFrom(TEXT, null)).toBeNull();
  });

  it("compares a float column as it is unless it is text", async () => {
    const statements: string[] = [];
    const storeOver = (dataTypeID: number) =>
      new PostgresStore({
        kir,
        executor: {
          query: async (sql: string) => {
            statements.push(sql);
            return { rows: [], fields: [{ name: "ratio", dataTypeID }] } as never;
          },
        },
      });

    // A cast would keep PostgreSQL from using an index on the column.
    const current = storeOver(701);
    await current.find("Task", { ratio: 1 }, { sort: { ratio: "asc" } });
    await current.find("Task", { ratio: 2 });
    expect(statements.join()).not.toContain("::double precision");
    expect(statements.filter((sql) => sql.includes("LIMIT 0"))).toHaveLength(1);

    statements.length = 0;
    await storeOver(TEXT).find("Task");
    expect(statements).toHaveLength(1);
  });

  it("leaves what the driver has read from a JSONB column", async () => {
    // A document can be a text that looks like another document.
    expect(await readFrom(JSONB, '{"k":[1]}')).toBe('{"k":[1]}');
    expect(await readFrom(undefined, '{"k":[1]}')).toBe('{"k":[1]}');
  });
});
