import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import {
  applyOrderBy,
  evaluateWhereInMemory,
  fieldTypeLookup,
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
