/**
 * A computed field gets its value after those that it reads, wherever it is declared, and a circle of
 * them is refused (spec/semantics/computed.md, section 3).
 */

import { describe, expect, it } from "vitest";
import { compile } from "../src/index.js";
import { CompilerError } from "../src/types.js";

const compute = (expression: string) => ({ type: "int", compute: expression });
const model = (fields: Record<string, unknown>, rest: Record<string, unknown> = {}) => ({
  kerangka: "0.1",
  app: "computed",
  entities: { Order: { fields: { id: "string!", n: "int", ...fields } } },
  ...rest,
});
const orderOf = (fields: Record<string, unknown>, rest?: Record<string, unknown>) =>
  compile(model(fields, rest) as never).entities.Order!.computeOrder;
const refusalOf = (doc: unknown) => {
  try {
    compile(doc as never);
  } catch (err) {
    if (err instanceof CompilerError) return err.diagnostics.map(({ code, message, path }) => ({ code, message, path }));
    throw err;
  }
  return [];
};

describe("the order of computed fields", () => {
  it("puts a field after every one that it reads", () => {
    expect(orderOf({ total: compute("net + tax"), tax: compute("net / 10"), net: compute("n * 2"), other: compute("n") })).toEqual([
      "net", "tax", "total", "other",
    ]);
  });

  it("follows a def, a trait, a decision table and each way to name a field", () => {
    const rest = {
      defs: { taxed: "net + 1" },
      traits: { priced: { fields: { net: compute("n * 2") } } },
      decisions: {
        fee: { hitPolicy: "first", inputs: [{ name: "net", type: "int" }], outputs: [{ name: "fee", type: "int" }], rows: [{ fee: 1 }] },
      },
      entities: {
        Order: {
          traits: ["priced"],
          fields: {
            id: "string!", n: "int",
            a: compute("taxed"), b: compute("fee(net)"), c: compute("record.net"), d: compute("record['net'] + 1"),
            e: compute("max(n, net)"),
          },
        },
      },
    };
    const order = orderOf({}, rest)!;
    expect([order[0], [...order].sort()]).toEqual(["net", ["a", "b", "c", "d", "e", "net"]]);
  });

  it("is left out where no computed field reads another one", () => {
    expect(orderOf({ a: compute("n + 1"), b: compute("n + 2") })).toBeUndefined();
  });

  it("knows a name of a row from the same name of the record", () => {
    const Line = { embedded: true, fields: { total: "int", fee: "int" } };
    const fields = { id: "string!", lines: "list(Line)", total: compute("sum(lines, total * record.rate)"), rate: compute("len(id)") };
    expect(compile({ kerangka: "0.1", app: "computed", entities: { Line, Order: { fields } } } as never).entities.Order!.computeOrder).toEqual([
      "rate", "total",
    ]);
  });
});

describe("a circle of computed fields", () => {
  it("is refused, and the report says how it goes round", () => {
    expect(refusalOf(model({ z: compute("a"), a: compute("b + 1"), b: compute("n + c"), c: compute("a") }))).toEqual([
      {
        code: "COMPUTED_CYCLE",
        message: "The computed field 'a' of Order reads itself: a -> b -> c -> a.",
        path: "/entities/Order/fields/a/compute",
      },
    ]);
  });

  it("is refused for a field that reads itself, in an embedded entity, a trait and through a def", () => {
    const own = "The computed field 'a' of Order reads itself: a -> a.";
    expect(refusalOf(model({ a: compute("a + 1") }))).toMatchObject([{ message: own }]);
    expect(refusalOf(model({ a: compute("next") }, { defs: { next: "a + 1" } }))).toMatchObject([{ code: "COMPUTED_CYCLE" }]);
    const inTrait = { traits: { t: { fields: { a: compute("a + 1") } } }, entities: { Order: { traits: ["t"], fields: { id: "string!" } } } };
    expect(refusalOf(model({}, inTrait))).toMatchObject([{ message: own, path: expect.stringContaining("/traits/t/") }]);
    const embedded = { entities: { Line: { embedded: true, fields: { a: compute("b"), b: compute("a") } } } };
    expect(refusalOf(model({}, embedded))).toMatchObject([{ message: "The computed field 'a' of Line reads itself: a -> b -> a." }]);
  });
});
