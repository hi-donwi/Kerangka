/**
 * The query builder wrote property names into its statements as they came. They come from
 * requests, so a filter name could close the tenant condition and open another, and a body key
 * could end the statement and start one of its own.
 */

import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { UnknownFieldError } from "@kerangka/ports";
import { PostgresQueryBuilder, PostgresStore } from "../src/index.js";

const kir = compile({
  kerangka: "0.1",
  app: "field-names",
  multitenancy: { strategy: "discriminator", field: "orgId" },
  entities: {
    Leave: { fields: { title: "string!", daysOff: "int", status: "enum(draft, approved) = draft" } },
    Order: { fields: { group: "string", price: "decimal(12,2)!" } },
  },
} as never);

const builder = new PostgresQueryBuilder(kir);

describe("property names in a statement", () => {
  it("refuses a filter, a sort, an insert or an update that carries SQL in a name", () => {
    const names = ["1=1)or(id", "(select/**/1)", "id)values($1);drop/**/table/**/leave;", "status=$$approved$$,title", 'title"', "title;"];
    for (const name of names) {
      expect(() => builder.buildFind("Leave", { [name]: "x" }, { tenantId: "A" }), name).toThrow(UnknownFieldError);
      expect(() => builder.buildFind("Leave", undefined, { sort: { [name]: "asc" } }), name).toThrow(UnknownFieldError);
      expect(() => builder.buildInsert("Leave", { id: "1", [name]: "x" }), name).toThrow(UnknownFieldError);
      expect(() => builder.buildUpdate("Leave", "1", { [name]: "x" }), name).toThrow(UnknownFieldError);
    }
  });

  it("refuses a sort direction that is not one, and a page that is not a whole number", () => {
    expect(() => builder.buildFind("Leave", undefined, { sort: { title: "asc; select 1" as "asc" } })).toThrow(RangeError);
    expect(() => builder.buildFind("Leave", undefined, { limit: Number.NaN })).toThrow(RangeError);
    expect(() => builder.buildFind("Leave", undefined, { limit: 5, offset: 1.5 })).toThrow(RangeError);
  });

  it("quotes a table or a column that is an SQL word, as the generated DDL does", () => {
    expect(builder.buildGet("Order", "o-1").sql).toBe('SELECT * FROM "order" WHERE id = $1 AND (deleted = FALSE OR deleted IS NULL)');
    expect(builder.buildFind("Order", { group: "g" }, { sort: { group: "asc" } }).dataQuery.sql).toContain('"group" = $1 ORDER BY "group" ASC');
    expect(builder.buildInsert("Order", { id: "o-1", group: "g" }).sql).toBe('INSERT INTO "order" (id, "group") VALUES ($1, $2) RETURNING *');
    expect(builder.buildUpdate("Order", "o-1", { group: "g" }).sql).toContain('UPDATE "order" SET "group" = $1');
    expect(builder.buildDelete("Order", "o-1").sql).toBe('DELETE FROM "order" WHERE id = $1 RETURNING id');
  });

  it("finds the tenant column by the name every caller scopes with", () => {
    expect(builder.buildFind("Leave", { tenantId: "A" }).dataQuery.sql).toContain("org_id = $1");
  });

  it("keeps a scoped write inside its tenant", () => {
    const insert = builder.buildInsert("Leave", { id: "1", title: "A", tenantId: "B" }, { tenantId: "A" });
    expect(insert.sql).toBe("INSERT INTO leave (id, title, org_id) VALUES ($1, $2, $3) RETURNING *");
    expect(insert.values).toEqual(["1", "A", "A"]);
    const update = builder.buildUpdate("Leave", "1", { title: "A", orgId: "B" }, { tenantId: "A" });
    expect(update.sql).toBe("UPDATE leave SET title = $1, updated_at = CURRENT_TIMESTAMP, version = version + 1 WHERE id = $2 AND org_id = $3 RETURNING *");
    expect(update.values).toEqual(["A", "1", "A"]);
  });
});

describe("a column the database does not have", () => {
  it("is an unknown field, not a database error", async () => {
    const executor = {
      async query(): Promise<{ rows: never[] }> {
        throw Object.assign(new Error('column "nope" of relation "leave" does not exist'), { code: "42703" });
      },
    };
    const store = new PostgresStore({ executor, kir });
    for (const run of [
      () => store.find("Leave", { nope: "1" }),
      () => store.create("Leave", { id: "1", nope: "1" }),
      () => store.update("Leave", "1", { nope: "1" }),
    ]) {
      const err = await run().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UnknownFieldError);
      expect((err as UnknownFieldError).field).toBe("nope");
    }
  });
});
