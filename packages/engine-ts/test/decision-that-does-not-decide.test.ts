import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { loadEngine } from "../src/index.js";

/** A payment whose status a table computes, with rows that both match an amount of 50. */
const model = {
  kerangka: "0.1",
  app: "payments",
  decisions: {
    route: {
      hitPolicy: "unique",
      inputs: [{ name: "amount", type: "decimal" }],
      outputs: [{ name: "status", type: "string" }],
      rows: [
        { amount: ">= 0", status: "small" },
        { amount: ">= 10", status: "large" },
      ],
    },
  },
  entities: {
    Payment: {
      fields: { amount: "decimal(12,2)", status: { type: "string", compute: "route(amount)" } },
      actions: { touch: { do: [{ set: { amount: "amount" } }] } },
    },
  },
};

describe("a computed field whose decision table does not decide", () => {
  const engine = loadEngine(compile(JSON.stringify(model)));
  const record = { amount: "50.00", status: "approved" };

  it("fails, and does not keep the value the caller sent", () => {
    expect(engine.compute("Payment", { ...record, amount: "5.00" }).status).toBe("small");
    expect(() => engine.compute("Payment", record)).toThrow(/UNIQUE_VIOLATION/);
    expect(engine.run("Payment", "touch", record)).toMatchObject({ ok: false, code: "UNIQUE_VIOLATION" });
  });
});

describe("an operation cell with one argument", () => {
  it("takes it without a list around it", () => {
    const engine = loadEngine({
      entities: {
        Entry: {
          fields: { amount: { type: "int" }, reversed: { type: "int" }, tag: { type: "string" } },
          actions: {
            reverse: {
              do: [{ set: { reversed: { operator: "neg", path: "amount" }, tag: { operator: "upper", value: "'paid'" } } }],
            },
          },
        },
      },
    });
    expect(engine.run("Entry", "reverse", { amount: 4 }).record).toEqual({ amount: 4, reversed: -4, tag: "PAID" });
  });
});
