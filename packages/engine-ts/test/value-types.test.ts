import { compile } from "@kerangka/compiler";
import { describe, expect, it } from "vitest";
import { loadEngine } from "../src/index.js";

const kir = compile(
  JSON.stringify({
    kerangka: "0.1",
    app: "value-types",
    types: {
      Score: { type: "integer", min: 0, max: 100 },
      Stop: { fields: { at: "Address!", score: "Score" } },
    },
    entities: {
      Doc: {
        fields: { score: "Score", ship: "Address", total: "Money", stay: "Period", route: "list(Stop)" },
        actions: { rate: { input: { score: "Score", tip: "Money" }, run: { score: "input.score" } }, tip: { input: { tip: "Money" } } },
      },
    },
  })
);
const engine = loadEngine(kir);
const address = { street: "Jalan 1", city: "Bandung", postalCode: "40111", country: "ID" };
const problems = (record: Record<string, unknown>) => engine.validate("Doc", record).errors.map((e) => `${e.code} ${e.field}`);

describe("values of named types", () => {
  it("takes what the types allow", () => {
    expect(problems({ score: 50, ship: address, total: { amount: "1.00" }, stay: { startDate: "2026-05-01", endDate: "2026-05-01" }, route: [{ at: address, score: 3 }] })).toEqual([]);
  });

  it.each([
    [{ score: 101 }, ["MAX_CONSTRAINT score"]],
    [{ ship: "here" }, ["TYPE_MISMATCH ship"]],
    [{ ship: { ...address, street: 5 } }, ["TYPE_MISMATCH ship.street"]],
    [{ total: { amount: "1.00", currency: "TOOLONG" } }, ["RULE_FAILED total"]],
    [{ total: { currency: "USD" } }, ["REQUIRED_FIELD total.amount"]],
    [{ total: { amount: "1.00", extra: 1 } }, ["UNKNOWN_FIELD total.extra"]],
    [{ stay: { startDate: "2026-05-02", endDate: "2026-05-01" } }, ["RULE_FAILED stay"]],
    [{ route: [{ at: { ...address, city: 1 }, score: 200 }] }, ["TYPE_MISMATCH route.0.at.city", "MAX_CONSTRAINT route.0.score"]],
  ])("refuses %j", (record, expected) => {
    expect(problems(record)).toEqual(expected);
  });

  it("stores the defaults of a type", () => {
    const made = engine.newRecord("Doc", { total: { amount: "1.00" } });
    expect(made).toMatchObject({ ok: true, record: { total: { amount: 1, currency: "USD" } } });
  });

  it("checks the input of an action", () => {
    expect(engine.run("Doc", "rate", {}, { score: 200 })).toMatchObject({ ok: false, code: "MAX_CONSTRAINT" });
    expect(engine.run("Doc", "tip", {}, { tip: { amount: "1.00", extra: true } })).toMatchObject({ ok: false, code: "UNKNOWN_FIELD" });
    expect(engine.run("Doc", "rate", {}, { score: 20 })).toMatchObject({ ok: true });
  });
});
