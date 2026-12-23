import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { compile, generateDDL } from "../src/index.js";

describe("SQL DDL Generator", () => {
  const examplesDir = resolve(__dirname, "../../../examples");

  it("generates PostgreSQL DDL for invoicing model", () => {
    const raw = readFileSync(resolve(examplesDir, "invoicing.kerangka.json"), "utf8");
    const kir = compile(raw);
    const ddl = generateDDL(kir, { dialect: "postgres" });

    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS "customer"');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS "invoice"');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS "line"');

    // Exact decimal types
    expect(ddl).toContain('"credit_limit" NUMERIC(12, 2)');
    expect(ddl).toContain('"unit_price" NUMERIC(12, 2)');

    // Enum check constraint
    expect(ddl).toContain('CHECK ("status" IN (\'draft\', \'sent\', \'paid\', \'void\'))');

    // Foreign key constraint
    expect(ddl).toContain('CONSTRAINT "fk_invoice_customer" FOREIGN KEY ("customer") REFERENCES "customer" ("id")');

    // Audit and runtime system columns
    expect(ddl).toContain('"created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP');
    expect(ddl).toContain('"version" INTEGER NOT NULL DEFAULT 1');
    expect(ddl).toContain('"deleted" BOOLEAN NOT NULL DEFAULT FALSE');
    expect(ddl).toContain('"deleted_at" TIMESTAMPTZ');
    expect(ddl).toContain('ALTER TABLE "invoice" ADD COLUMN IF NOT EXISTS "version" INTEGER NOT NULL DEFAULT 1;');
  });

  it("generates SQLite DDL for multitenant inventory model", () => {
    const raw = readFileSync(resolve(examplesDir, "inventory.kerangka.json"), "utf8");
    const kir = compile(raw);
    const ddl = generateDDL(kir, { dialect: "sqlite" });

    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS "stock_item"');

    // Multitenant composite primary key
    expect(ddl).toContain('"tenant_id" VARCHAR(64) NOT NULL');
    expect(ddl).toContain('CONSTRAINT "pk_stock_item" PRIMARY KEY ("tenant_id", "sku")');
    expect(ddl).toContain('CREATE INDEX IF NOT EXISTS "idx_stock_item_tenant" ON "stock_item" ("tenant_id");');

    // Check constraint on min
    expect(ddl).toContain('"quantity" INTEGER NOT NULL CHECK ("quantity" >= 0)');

    // SQLite audit and runtime system columns
    expect(ddl).toContain('"version" INTEGER NOT NULL DEFAULT 1');
    expect(ddl).toContain('"deleted" INTEGER NOT NULL DEFAULT 0');
    expect(ddl).toContain('"deleted_at" TEXT');
    expect(ddl).toContain('"created_at" TEXT NOT NULL DEFAULT (datetime(\'now\'))');
  });

  it("maps temporal SQL types and function defaults consistently", async () => {
    const raw = JSON.stringify({
      kerangka: "0.1",
      app: "ddl-compatibility",
      meta: { title: "DDL Compatibility" },
      roles: ["system"],
      entities: {
        LogEntry: {
          fields: {
            id: "uuid!",
            occurredOn: "date! = today()",
            recordedAt: "datetime! = now()",
            observedAt: "instant! = now()",
            localTime: "time",
          },
        },
      },
    });
    const ddl = generateDDL(compile(raw), { dialect: "sqlite" });
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(":memory:");

    try {
      db.exec(ddl);
      db.prepare("INSERT INTO log_entry (id) VALUES (?)").run("entry-1");

      const row = db.prepare("SELECT occurred_on, recorded_at, observed_at, local_time FROM log_entry").get() as {
        occurred_on: string;
        recorded_at: string;
        observed_at: string;
        local_time: string | null;
      };
      expect(row.occurred_on).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(row.recorded_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
      expect(row.observed_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(row.local_time).toBeNull();
      const postgresDdl = generateDDL(compile(raw), { dialect: "postgres" });
      expect(postgresDdl).toContain('"observed_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP');
      expect(postgresDdl).toContain('"local_time" TIME');
      expect(ddl).toContain('DEFAULT (strftime(\'%Y-%m-%dT%H:%M:%fZ\', \'now\'))');
    } finally {
      db.close();
    }
  });

  it("quotes reserved SQL identifiers in SQLite DDL", async () => {
    const raw = JSON.stringify({
      kerangka: "0.1",
      app: "ddl-identifier-compatibility",
      meta: { title: "DDL Identifier Compatibility" },
      roles: ["system"],
      entities: {
        LogEntry: {
          fields: {
            id: "uuid!",
            values: "json",
          },
        },
      },
    });
    const ddl = generateDDL(compile(raw), { dialect: "sqlite" });
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(":memory:");

    try {
      db.exec(ddl);
      db.prepare('INSERT INTO log_entry (id, "values") VALUES (?, ?)').run("entry-1", "{}");
      const row = db.prepare('SELECT "values" AS option_values FROM log_entry').get() as {
        option_values: string;
      };
      expect(row.option_values).toBe("{}");
    } finally {
      db.close();
    }
  });

  it("omits PostgreSQL CASCADE syntax from SQLite drop statements", () => {
    const raw = readFileSync(resolve(examplesDir, "inventory.kerangka.json"), "utf8");
    const kir = compile(raw);
    const sqliteDdl = generateDDL(kir, { dialect: "sqlite", includeDrop: true });
    const postgresDdl = generateDDL(kir, { dialect: "postgres", includeDrop: true });

    expect(sqliteDdl).toContain('DROP TABLE IF EXISTS "stock_item";');
    expect(sqliteDdl).not.toContain(" CASCADE;");
    expect(postgresDdl).toContain('DROP TABLE IF EXISTS "stock_item" CASCADE;');
  });

  it("escapes quotes in SQL enum values and string defaults", async () => {
    const raw = JSON.stringify({
      kerangka: "0.1",
      app: "ddl-string-literal-compatibility",
      meta: { title: "DDL String Literal Compatibility" },
      roles: ["system"],
      entities: {
        LogEntry: {
          fields: {
            id: "uuid!",
            state: { type: "enum", values: ["draft", "owner's"], default: "owner's" },
            label: { type: "string", default: "O'Reilly" },
            callableLabel: { type: "string", default: "literal()" },
          },
        },
      },
    });
    const kir = compile(raw);
    const sqliteDdl = generateDDL(kir, { dialect: "sqlite" });
    const postgresDdl = generateDDL(kir, { dialect: "postgres" });

    expect(sqliteDdl).toContain(`CHECK ("state" IN ('draft', 'owner''s'))`);
    expect(sqliteDdl).toContain(`DEFAULT 'owner''s'`);
    expect(sqliteDdl).toContain(`DEFAULT 'O''Reilly'`);
    expect(sqliteDdl).toContain(`DEFAULT 'literal()'`);
    expect(postgresDdl).toContain(`CHECK ("state" IN ('draft', 'owner''s'))`);
    expect(postgresDdl).toContain(`DEFAULT 'O''Reilly'`);
    expect(postgresDdl).toContain(`DEFAULT 'literal()'`);

    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(sqliteDdl);
      db.prepare("INSERT INTO log_entry (id) VALUES (?)").run("entry-1");
      const row = db.prepare("SELECT state, label, callable_label FROM log_entry").get() as {
        state: string;
        label: string;
        callable_label: string;
      };
      expect(row).toEqual({ state: "owner's", label: "O'Reilly", callable_label: "literal()" });
    } finally {
      db.close();
    }
  });

  it("does not duplicate generated audit columns declared by the model", async () => {
    const raw = JSON.stringify({
      kerangka: "0.1",
      app: "ddl-audit-columns",
      meta: { title: "DDL Audit Columns" },
      roles: ["system"],
      entities: {
        Record: {
          fields: {
            id: "uuid!",
            createdAt: "datetime! = now()",
            updatedAt: "datetime! = now()",
            createdBy: "string",
            updatedBy: "string",
          },
        },
      },
    });
    const ddl = generateDDL(compile(raw), { dialect: "sqlite" });
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(":memory:");

    try {
      db.exec(ddl);
      const columns = db.prepare('PRAGMA table_info("record")').all() as Array<{ name: string }>;
      expect(columns.map((column) => column.name)).toEqual([
        "id",
        "created_at",
        "updated_at",
        "created_by",
        "updated_by",
        "version",
        "deleted",
        "deleted_at",
      ]);
    } finally {
      db.close();
    }
  });

  describe("references", () => {
    const model = (entities: Record<string, unknown>, multitenancy?: unknown) =>
      compile({ kerangka: "0.1", app: "refs", entities, ...(multitenancy ? { multitenancy } : {}) } as never);

    it("adds a foreign key once the table it points at is there", () => {
      const kir = model({
        Person: { fields: { id: "string!", team: "ref(Team)" } },
        Team: { fields: { id: "string!", lead: "ref(Person)", parent: "ref(Team)" } },
      });
      const ddl = generateDDL(kir, { dialect: "postgres" });
      const person = ddl.slice(ddl.indexOf('CREATE TABLE IF NOT EXISTS "person"'), ddl.indexOf('CREATE TABLE IF NOT EXISTS "team"'));
      expect(person).not.toContain("FOREIGN KEY");
      expect(ddl.indexOf('ALTER TABLE "person" ADD CONSTRAINT "fk_person_team"')).toBeGreaterThan(ddl.indexOf('CREATE TABLE IF NOT EXISTS "team"'));
      expect(ddl).toContain('  CONSTRAINT "fk_team_lead" FOREIGN KEY ("lead") REFERENCES "person" ("id")');
      expect(ddl).toContain('  CONSTRAINT "fk_team_parent" FOREIGN KEY ("parent") REFERENCES "team" ("id")');
      // SQLite looks the table up when a row is written, and cannot add a constraint afterwards.
      expect(generateDDL(kir, { dialect: "sqlite" })).toContain('  CONSTRAINT "fk_person_team" FOREIGN KEY ("team") REFERENCES "team" ("id")');
    });

    it("keeps a reference inside its tenant", () => {
      const tenancy = { strategy: "discriminator", field: "orgId" };
      const kir = model({ Team: { fields: { id: "string!" } }, Person: { fields: { id: "string!", team: "ref(Team)" } } }, tenancy);
      for (const dialect of ["postgres", "sqlite"] as const) {
        const ddl = generateDDL(kir, { dialect });
        expect(ddl).toContain('CONSTRAINT "fk_person_team" FOREIGN KEY ("org_id", "team") REFERENCES "team" ("org_id", "id")');
        expect(ddl).toContain('"idx_person_team" ON "person" ("org_id", "team")');
      }
    });

    it("gives a reference the type of the key it holds", () => {
      const kir = model({
        Team: { fields: { id: "uuid!" } },
        Slot: { key: "no", fields: { no: "int!" } },
        Badge: { key: "person", fields: { person: "ref(Person)!" } },
        Person: { fields: { id: "string!", team: "ref(Team)", slot: "ref(Slot)", badge: "ref(Badge)" } },
      });
      const ddl = generateDDL(kir, { dialect: "postgres" });
      expect(ddl).toContain('"team" UUID');
      expect(ddl).toContain('"slot" INTEGER');
      expect(ddl).toContain('"badge" TEXT');
    });

    it("stores an embedded record in the row, with nothing to point at", () => {
      const kir = model({
        Place: { embedded: true, fields: { city: "string!" } },
        Shop: { fields: { id: "string!", place: "ref(Place)" } },
      });
      const ddl = generateDDL(kir, { dialect: "postgres" });
      expect(ddl).toContain('"place" TEXT');
      expect(ddl).not.toContain("fk_shop_place");
    });

    it("uses the tenant field a model declares instead of adding a second one", () => {
      const kir = model({ Team: { fields: { id: "string!", tenantId: "string" } } }, { strategy: "discriminator", field: "tenantId" });
      const ddl = generateDDL(kir, { dialect: "postgres" });
      expect(ddl.match(/"tenant_id" /g)).toHaveLength(1);
      expect(ddl).toContain('"tenant_id" TEXT NOT NULL');
    });
  });
});
