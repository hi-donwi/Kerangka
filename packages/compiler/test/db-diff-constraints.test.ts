import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { compile, diffDatabaseSchema, generateDDL, impliedConstraintName, loadSqlSchemaSource, type KIRDocument } from "../src/index.js";

/** What a migration does about the constraints of a column. PostgreSQL runs it in `adapter-postgres`. */
type Fields = Record<string, unknown>;
const modelWith = (fields: Fields, rest: object = {}) =>
  compile({
    kerangka: "0.1",
    app: "shop",
    entities: { Customer: { fields: { id: "string!" } }, Item: { key: "id", fields: { id: "string!", ...fields } } },
    ...rest,
  } as never);
const tenants = { multitenancy: { strategy: "discriminator", field: "orgId" } };
const sqlite = { dialect: "sqlite" } as const;

function migrated(from: KIRDocument, to: KIRDocument): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(generateDDL(from, sqlite));
  db.exec(diffDatabaseSchema(from, to, sqlite).sql);
  return db;
}

describe("a migration of an SQLite database", () => {
  it("has a reference that is added checked", () => {
    const db = migrated(modelWith({}), modelWith({ customer: "ref(Customer)" }));
    db.exec(`INSERT INTO customer (id) VALUES ('c'); INSERT INTO item (id, customer) VALUES ('1', 'c')`);
    expect(() => db.exec(`INSERT INTO item (id, customer) VALUES ('2', 'gone')`)).toThrow(/FOREIGN KEY/);
    db.close();
  });

  it("says so where SQLite cannot have it checked", () => {
    const { steps } = diffDatabaseSchema(modelWith({}, tenants), modelWith({ customer: "ref(Customer)" }, tenants), sqlite);
    expect(steps[0]!.description).toContain("[without its foreign key]");
    expect(steps[0]!.sql).toMatch(/^-- SQLite cannot add this foreign key/);
    const db = migrated(modelWith({}, tenants), modelWith({ customer: "ref(Customer)" }, tenants));
    db.exec(`INSERT INTO item (org_id, id, customer) VALUES ('one', '1', 'gone')`);
    db.close();
  });

  it.each([{}, tenants])("adds a unique and a limited column, and drops them again (%o)", (rest) => {
    const [bare, full] = [modelWith({}, rest), modelWith({ mail: "string unique", size: { type: "int", min: 1 } }, rest)];
    const db = migrated(bare, full);
    const org = "multitenancy" in rest;
    const insert = (id: string, mail: string, size = 1, tenant = "one") =>
      db.exec(`INSERT INTO item (${org ? "org_id, " : ""}id, mail, size) VALUES (${org ? `'${tenant}', ` : ""}'${id}', '${mail}', ${size})`);
    insert("1", "a");
    expect(() => insert("2", "a")).toThrow(/UNIQUE/);
    expect(() => insert("2", "b", 0)).toThrow(/CHECK/);
    if (org) insert("1", "a", 1, "two");
    db.exec(diffDatabaseSchema(full, bare, sqlite).sql);
    expect(db.prepare("SELECT name FROM pragma_table_info('item')").all().map(({ name }) => name)).not.toContain("mail");
    db.close();
  });

  it("makes a field unique, and refuses what takes a new table", () => {
    const from = modelWith({ name: "string", kind: "enum(a, b)", code: "string unique", owner: "ref(Customer)" });
    const to = (fields: Fields) => modelWith({ name: "string", kind: "enum(a, b)", code: "string unique", owner: "ref(Customer)", ...fields });
    const db = migrated(from, to({ name: "string unique" }));
    db.exec(`INSERT INTO item (id, name) VALUES ('1', 'x')`);
    expect(() => db.exec(`INSERT INTO item (id, name) VALUES ('2', 'x')`)).toThrow(/UNIQUE/);
    db.close();

    const refuses = (fields: Fields, phase: "expand" | "contract") =>
      expect(() => diffDatabaseSchema(from, to(fields), { ...sqlite, phase })).toThrow(/table recreation is required/);
    refuses({ kind: "enum(a, b, c)" }, "expand");
    refuses({ kind: "enum(a)" }, "contract");
    refuses({ code: "string" }, "expand");
    expect(diffDatabaseSchema(from, to({ kind: "enum(a)" }), { ...sqlite, phase: "expand" }).steps).toEqual([]);
  });

  it("keeps a renamed unique column unique within a tenant", () => {
    const [from, to] = [modelWith({ mail: "string unique" }, tenants), modelWith({ email: { type: "string", unique: true, renamedFrom: "mail" } }, tenants)];
    const db = migrated(from, to);
    db.exec(diffDatabaseSchema(to, modelWith({ email: "string" }, tenants), sqlite).sql);
    db.exec(`INSERT INTO item (org_id, id, email) VALUES ('one', '1', 'a'), ('one', '2', 'a')`);
    db.close();
  });
});

describe("the steps of a migration", () => {
  it("lets more in before the new version, and less in after the old one", () => {
    const fields = (kind: string, qty: object, name: string) => modelWith({ kind, qty: { type: "int", ...qty }, name });
    const { steps } = diffDatabaseSchema(
      fields("enum(a, b)", { min: 2, max: 9 }, "string"),
      fields("enum(b, c)", { min: 1, max: 5 }, "string unique")
    );
    expect(steps.map(({ phase, type, column, destructive }) => `${phase} ${type} ${column} ${destructive}`)).toEqual([
      "expand alter_column_check kind false",
      "expand alter_column_check qty false",
      "contract alter_column_check kind true",
      "contract alter_column_check qty true",
      "contract create_index name true",
    ]);
    expect(steps[0]!.sql).toContain(`CHECK ("kind" IN ('a', 'b', 'c'))`);
    expect(steps[1]!.sql).toContain(`CHECK ("qty" >= 1 AND "qty" <= 9)`);
  });

  it("refuses to change what tells records apart", () => {
    const plain = modelWith({ code: "string!" });
    expect(() => diffDatabaseSchema(plain, modelWith({ code: "string!" }, tenants))).toThrow(/tenant column from none to org_id/);
    const keyed = JSON.parse(JSON.stringify(plain)) as KIRDocument;
    keyed.entities["Item"]!.key = "code";
    expect(() => diffDatabaseSchema(plain, keyed)).toThrow(/the key from id to code/);
  });

  it("takes nothing for a change that a table cannot tell", () => {
    const model = modelWith({ code: "string unique", qty: { type: "int", min: 1, default: 3 }, name: "string" }, tenants);
    const steps = diffDatabaseSchema(loadSqlSchemaSource(generateDDL(model)), model).steps;
    expect(steps.filter(({ column }) => ["code", "qty", "name"].includes(column ?? ""))).toEqual([]);
  });

  it("names a constraint as PostgreSQL does", () => {
    expect(impliedConstraintName("item", "code", "key")).toBe("item_code_key");
    expect(impliedConstraintName("t".repeat(50), "c".repeat(20), "check")).toBe(`${"t".repeat(36)}_${"c".repeat(20)}_check`);
  });
});

describe("the default of a column", () => {
  it("is left out when only the engine can work it out", () => {
    const ddl = generateDDL(
      modelWith({ owner: "string = 'x'", by: { type: "string", default: "actor.id" }, at: { type: "string", default: "now()" }, tag: { type: "string", default: "o-7" } })
    );
    expect(ddl).toContain(`"owner" TEXT DEFAULT 'x'`);
    expect(ddl).toMatch(/"by" TEXT,/);
    expect(ddl).toMatch(/"at" TEXT,/);
    expect(ddl).toContain(`"tag" TEXT DEFAULT 'o-7'`);
  });
});
