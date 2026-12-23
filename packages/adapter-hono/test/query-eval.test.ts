import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import {
  applyOrderBy,
  evaluateWhereInMemory,
  fieldTypeLookup,
  QueryEvaluationError,
  resolveActorReferences,
} from "../src/query-eval.js";

const kir = compile(JSON.stringify({
  kerangka: "0.1",
  app: "typed-query",
  entities: {
    Invoice: {
      fields: {
        id: "string!",
        amount: "decimal(12,2)!",
        ownerId: "string!",
      },
    },
  },
}));
const fieldType = fieldTypeLookup(kir, "Invoice");
const get = (field: string) => ["get", field];
const rows = [
  { id: "i-1", amount: "9.50", ownerId: "u-1" },
  { id: "i-2", amount: "20.00", ownerId: "u-1" },
  { id: "i-3", amount: "100.00", ownerId: "u-2" },
];

describe("typed query evaluation", () => {
  it("compares decimal database strings as the model's numeric values", () => {
    expect(evaluateWhereInMemory(rows, [">", get("amount"), 20], undefined, fieldType).map((row) => row.id))
      .toEqual(["i-3"]);
    expect(evaluateWhereInMemory(rows, ["!=", get("amount"), 20], undefined, fieldType).map((row) => row.id))
      .toEqual(["i-1", "i-3"]);
    expect(evaluateWhereInMemory(rows, ["in", get("amount"), ["literal", [20, 100]]], undefined, fieldType).map((row) => row.id))
      .toEqual(["i-2", "i-3"]);
  });

  it("keeps decimal equality in the declared numeric domain", () => {
    expect(evaluateWhereInMemory(rows, ["==", get("amount"), 20], undefined, fieldType).map((row) => row.id))
      .toEqual(["i-2"]);
    expect(evaluateWhereInMemory(rows, ["==", get("amount"), "20.00"], undefined, fieldType))
      .toEqual([]);
  });

  it("compares a missing value as an expression does", () => {
    const people = [
      { id: "none" },
      { id: "null", team: null, level: null, active: null },
      { id: "core", team: "core", level: 3, active: true },
    ];
    const keeps = (where: unknown, actor?: unknown) =>
      evaluateWhereInMemory(people, where, actor as never).map((person) => person.id);

    // Neither before nor after another value.
    for (const operator of ["<", "<=", ">", ">="]) {
      expect(keeps([operator, get("level"), 3]), operator).toEqual(operator.length === 2 ? ["core"] : []);
      expect(keeps([operator, get("level"), ["literal", null]]), operator).toEqual([]);
    }
    expect(keeps(["not", ["<", get("level"), 5]])).toEqual(["none", "null"]);
    // Whether it was never written or written as null.
    expect(keeps(["==", get("team"), ["literal", null]])).toEqual(["none", "null"]);
    expect(keeps(["!=", get("team"), ["literal", null]])).toEqual(["core"]);
    expect(keeps(["==", get("active"), false])).toEqual(["none", "null"]);
  });

  it("does not let an actor without a team into the records without one", () => {
    const documents = [{ id: "open" }, { id: "null", team: null, secret: false }, { id: "core", team: "core", secret: true }];
    const keeps = (where: unknown, actor?: unknown) =>
      evaluateWhereInMemory(documents, where, actor as never).map((document) => document.id);

    const ofMyTeam = ["==", get("team"), ["actor", "team"]];
    expect(keeps(ofMyTeam)).toEqual([]);
    expect(keeps(ofMyTeam, { id: "u-1" })).toEqual([]);
    expect(keeps(ofMyTeam, { id: "u-1", team: null })).toEqual([]);
    expect(keeps(ofMyTeam, { id: "u-1", team: "core" })).toEqual(["core"]);
    expect(keeps(["==", ["actor", "clearance"], get("secret")], { id: "u-1" })).toEqual([]);
    expect(keeps(["in", get("team"), ["actor", "teams"]], { teams: ["core", null] })).toEqual(["core"]);
  });

  it.each([[["count", get("id")]], [[">", ["len", get("id")], 0]], [["==", ["<", get("id"), 1], true]], [["not"]], ["id == 1"]])(
    "refuses %j whether or not there is a record",
    (where) => {
      expect(() => evaluateWhereInMemory([], where)).toThrow(QueryEvaluationError);
      expect(() => evaluateWhereInMemory(rows, where)).toThrow(QueryEvaluationError);
    }
  );

  it("sorts declared decimal fields numerically", () => {
    expect(applyOrderBy(rows, [{ field: "amount", direction: "asc" }], fieldType).map((row) => row.id))
      .toEqual(["i-1", "i-2", "i-3"]);
  });

  it("resolves available actor values for storage while leaving the authorization AST intact", () => {
    const where = ["and", ["==", get("ownerId"), ["actor", "id"]], [">", get("amount"), ["actor", "minAmount"]]];
    expect(resolveActorReferences(where, { id: "u-1", minAmount: 10 } as never)).toEqual([
      "and",
      ["==", get("ownerId"), "u-1"],
      [">", get("amount"), 10],
    ]);
    expect(where[1]).toEqual(["==", get("ownerId"), ["actor", "id"]]);
  });
});
