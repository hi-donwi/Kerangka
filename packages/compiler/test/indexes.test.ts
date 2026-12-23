import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { compile, CompilerError, diffDatabaseSchema, generateDDL, validateModelStructure } from "../src/index.js";

const model = (indexes?: unknown, rest: Record<string, unknown> = {}) => ({
  kerangka: "0.1",
  app: "shop",
  entities: {
    Customer: { fields: { id: "string!", email: "string! unique" } },
    Line: { embedded: true, fields: { id: "string!", sku: "string" } },
    Order: {
      ...(indexes === undefined ? {} : { indexes }),
      fields: {
        id: "string!",
        status: "enum(open, paid)!",
        dueDate: "date",
        code: "string unique",
        customer: "ref(Customer)",
        note: "text",
        tags: "json",
        lines: "list(Line)",
      },
    },
  },
  ...rest,
});
const kirOf = (...args: Parameters<typeof model>) => compile(model(...args) as never);
const created = (sql: string) => sql.split("\n").filter((line) => line.startsWith("CREATE INDEX") && line.includes('"order"'));

const refusals = (indexes: unknown, rest?: Record<string, unknown>) => {
  try {
    kirOf(indexes, rest);
  } catch (err) {
    return (err as CompilerError).diagnostics.map(({ code, path, message }) => `${code} ${path} ${message}`);
  }
  return [];
};

describe("the indexes of an entity (ADR-0060)", () => {
  it("compiles every way to write one to the same form", () => {
    expect(kirOf(["status", ["status", "-dueDate"], ["+status", "dueDate desc", "createdAt asc"]]).entities.Order!.indexes).toEqual([
      { fields: [{ field: "status", direction: "asc" }] },
      { fields: [{ field: "status", direction: "asc" }, { field: "dueDate", direction: "desc" }] },
      {
        fields: [
          { field: "status", direction: "asc" },
          { field: "dueDate", direction: "desc" },
          { field: "createdAt", direction: "asc" },
        ],
      },
    ]);
    expect(kirOf().entities.Order).not.toHaveProperty("indexes");
    expect(kirOf([]).entities.Order).not.toHaveProperty("indexes");
  });

  it("refuses what is not an index", () => {
    const at = (indexes: unknown) => validateModelStructure(model(indexes)).map(({ code, path }) => `${code} ${path}`);
    expect(at("status")).toEqual(["SCHEMA_INVALID /entities/Order/indexes"]);
    for (const wrong of [[], 1, null, "", "status down", ["status", 1], { fields: ["status"] }]) {
      expect(at(["status", wrong]), JSON.stringify(wrong)).toEqual(["SCHEMA_INVALID /entities/Order/indexes/1"]);
    }
  });

  it("refuses an index that cannot be built, or that is there already", () => {
    expect(refusals([["status", "dueDat"]])).toEqual([
      "UNKNOWN_FIELD /entities/Order/indexes/0 'dueDat' is not a field of Order",
    ]);
    for (const [index, why] of [
      ["note", "a long text does not fit"],
      ["tags", "holds a document"],
      [["status", "lines"], "holds a document"],
      [["status", "-status"], "names a field twice"],
      ["id", "because it is the key"],
      ["code", "because it is unique"],
      ["-customer", "because it is a reference"],
    ] as const) {
      const found = refusals([index]);
      expect(found, String(index)).toHaveLength(1);
      expect(found[0]).toContain("INDEX_INVALID /entities/Order/indexes/0");
      expect(found[0]).toContain(why);
    }
    expect(refusals([["status", "dueDate"], ["status", "dueDate asc"]])).toEqual([
      "INDEX_INVALID /entities/Order/indexes/1 Order declares the same index twice",
    ]);
    expect(refusals(undefined, { entities: { Line: { embedded: true, indexes: ["sku"], fields: { sku: "string" } } } })[0])
      .toContain("Line is embedded");
    // With another field, the key and a reference are worth an index.
    expect(refusals([["customer", "-dueDate"], ["dueDate", "id"]])).toEqual([]);
  });

  it("creates them, within the tenant where there is one", () => {
    const plain = created(generateDDL(kirOf([["status", "-dueDate"]])));
    expect(plain.at(-1)).toMatch(/^CREATE INDEX IF NOT EXISTS "idx_order_status_due_date_[0-9a-f]{8}" ON "order" \("status", "due_date" DESC\);$/);
    const tenants = { multitenancy: { strategy: "discriminator" } };
    expect(created(generateDDL(kirOf(["status"], tenants))).at(-1)).toContain('ON "order" ("tenant_id", "status");');
  });

  it("names each index apart from every other, within the length PostgreSQL keeps", () => {
    const long = "aFieldWithAVeryLongNameThatGoesOnAndOnAndOnForever";
    const fields = { id: "string!", a: "string", b: "string", a_b: "string", [`${long}One`]: "string", [`${long}Two`]: "string" };
    const kir = compile({
      kerangka: "0.1", app: "x",
      entities: { Order: { indexes: ["a_b", ["a", "b"], ["a", "-b"], `${long}One`, `${long}Two`], fields } },
    } as never);
    const names = created(generateDDL(kir)).map((sql) => /EXISTS "([^"]+)"/.exec(sql)![1]!);
    expect(new Set(names).size).toBe(5);
    expect(Math.max(...names.map((name) => name.length))).toBeLessThanOrEqual(63);
  });

  it("migrates from one set of indexes to another", () => {
    const steps = (from: unknown, to: unknown, options = {}) => diffDatabaseSchema(kirOf(from), kirOf(to), options);
    const { steps: changes, summary, hasDestructiveSteps } = steps(["status", "dueDate"], ["dueDate", "-status"]);
    expect(changes.map(({ type, phase }) => `${phase} ${type}`)).toEqual(["expand create_index", "contract drop_index"]);
    expect(changes[0]!.sql).toContain('("status" DESC);');
    expect(changes[1]!.sql).toMatch(/^DROP INDEX IF EXISTS "idx_order_status_/);
    expect([summary.indexesCreated, summary.indexesDropped, hasDestructiveSteps]).toEqual([1, 1, false]);
    expect(steps(["status"], ["status"]).steps).toEqual([]);
    expect(steps([], ["status"], { phase: "contract" }).steps).toEqual([]);
  });

  it.each([true, false])("runs on SQLite, which drops no column that is indexed (of a reference: %s)", (reference) => {
    const dialect = "sqlite" as const;
    const fields = { id: "string!", status: "string" };
    const kir = (extra: Record<string, string>, indexes: unknown[]) =>
      compile({ kerangka: "0.1", app: "x", entities: { Team: { fields: { id: "string!" } }, Order: { indexes, fields: { ...fields, ...extra } } } } as never);
    const before = kir({}, ["status"]);
    const between = reference ? kir({ team: "ref(Team)" }, ["status"]) : kir({ team: "string" }, ["status", "team"]);
    const db = new DatabaseSync(":memory:");
    const indexed = () => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY sql").all().map(({ sql }) => /\(.*\)/.exec(String(sql))![0]);
    db.exec(generateDDL(before, { dialect }));
    db.exec(diffDatabaseSchema(before, between, { dialect }).sql);
    expect(indexed().sort()).toEqual(['("status")', '("team")']);
    db.exec(diffDatabaseSchema(between, before, { dialect }).sql);
    expect(indexed()).toEqual(['("status")']);
    db.close();
  });
});
