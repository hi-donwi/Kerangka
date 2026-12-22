/**
 * The engine computes decimals exactly and rounds them HALF_EVEN (spec/semantics/numbers.md,
 * ADR-0057). What it hands back is plain data: a number where a number holds the value, and the wire
 * string where it does not, never an object a store would have to know.
 */

import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { exactDecimal } from "@kerangka/k1";
import { Engine } from "../src/index.js";

const engine = () =>
  new Engine(
    compile({
      kerangka: "0.1",
      app: "exact",
      entities: {
        Line: { embedded: true, fields: { qty: "int!", price: "decimal(20,2)!" } },
        Invoice: {
          fields: {
            id: "string!",
            status: "enum(draft, issued) = draft",
            lines: "list(Line)",
            limit: "decimal(20,2) >= 0",
            rate: "decimal(9,6)",
            ratio: "float",
            count: "int",
            total: { type: "decimal(20,2)", compute: "sum(lines, qty * price)" },
            tax: { type: "decimal(20,2)", compute: "total * rate" },
            share: { type: "float", compute: "ratio * 1.234567890123 * 9.876543210987" },
          },
          workflow: {
            transitions: { issue: { from: "draft", to: "issued", when: "total <= limit" } },
          },
          actions: {
            raise: { input: { by: "decimal(20,2)!" }, run: { limit: "limit + input.by" } },
          },
        },
      },
    } as never),
  );

const invoice = (price: string, extra: Record<string, unknown> = {}) => ({
  id: "i-1",
  status: "draft",
  lines: [{ qty: 3, price }],
  ...extra,
});

describe("computing past what a number holds", () => {
  it("keeps every digit of an amount, from the wire back to the wire", () => {
    const record = engine().compute("Invoice", invoice("123456789012345.67"));
    expect(record.total).toBe("370370367037037.01");
    expect(engine().encodeRecord("Invoice", record).total).toBe("370370367037037.01");
  });

  it("still hands back a number where one is exact", () => {
    expect(engine().compute("Invoice", invoice("150.00")).total).toBe(450);
  });

  it("holds a guard to the last cent", () => {
    const issue = (limit: string) => engine().run("Invoice.issue", invoice("123456789012345.67", { limit }));
    expect(issue("370370367037037.01").ok).toBe(true);
    expect(issue("370370367037037.00").code).toBe("GUARD_FAILED");
  });

  it("hands a host plain data only: record, patch, events, and effects", () => {
    const result = engine().run("Invoice.raise", invoice("1.00", { limit: "9007199254740993.01" }), { by: "0.01" });
    expect(result.record?.limit).toBe("9007199254740993.02");
    expect(structuredClone(result.effects)).toEqual(JSON.parse(JSON.stringify(result.effects)));
    expect(result.effects?.find((effect) => effect.type === "persist")).toMatchObject({ record: { limit: "9007199254740993.02" } });
  });

  it("checks a constraint, and refuses more digits than a decimal has", () => {
    const codes = (limit: unknown) => engine().validate("Invoice", invoice("1.00", { limit })).errors.map((error) => error.code);
    expect(codes("9007199254740993.01")).toEqual([]);
    expect(codes("-9007199254740993.01")).toEqual(["MIN_CONSTRAINT"]);
    expect(codes("12345678901234567890123456789.01")).toEqual(["INVALID_DECIMAL"]);
  });

  it("keeps a float a number, and a whole number past the safe range refused", () => {
    const record = engine().compute("Invoice", invoice("1.00", { ratio: 0.123456789 }));
    expect(typeof record.share).toBe("number");
    expect(engine().validate("Invoice", invoice("1.00", { count: "9007199254740993" })).errors.map((error) => error.code)).toEqual(["TYPE_MISMATCH"]);
  });
});

describe("rounding on the way out", () => {
  it("rounds half to even at the declared scale", () => {
    const tax = (price: string, rate: string) => {
      const record = engine().compute("Invoice", { ...invoice(price, { rate }), lines: [{ qty: 1, price }] });
      return engine().encodeRecord("Invoice", record).tax;
    };
    expect(tax("1.50", "0.35")).toBe("0.52");
    expect(tax("1.50", "0.11")).toBe("0.16");
    expect(tax("0.50", "0.01")).toBe("0.00");
    expect(tax("0.50", "0.03")).toBe("0.02");
    expect(tax("123456789012345.67", "0.110000")).toBe("13580246791358.02");
  });

  it("does so for a decimal it kept as text, and leaves one that fits its scale as it was", () => {
    const wire = (limit: string) => engine().encodeRecord("Invoice", { limit }).limit;
    expect(wire("9007199254740993.015")).toBe("9007199254740993.02");
    expect(wire("300.5")).toBe("300.5");
  });
});

describe("a decision table over an exact amount", () => {
  it("compares its bounds with every digit", () => {
    const table = {
      name: "tier",
      inputs: [{ name: "amount", type: "decimal" }],
      outputs: [{ name: "tier", type: "string" }, { name: "cap", type: "decimal" }],
      rules: [
        { inputs: ["> 9007199254740993.01"], outputs: { tier: "over", cap: "9007199254740993.03" } },
        { inputs: ["[0 .. 9007199254740993.01]"], outputs: { tier: "within", cap: "amount * 2" } },
      ],
    };
    const model = new Engine(
      compile({
        kerangka: "0.1",
        app: "tiers",
        decisions: { tier: table },
        entities: { Loan: { fields: { amount: "decimal(20,2)" } } },
      } as never),
    );
    const decide = (amount: string) => JSON.parse(JSON.stringify(model.decide("tier", { amount: exactDecimal(amount) }).outputs));
    expect(decide("9007199254740993.01")).toEqual({ tier: "within", cap: "18014398509481986.02" });
    expect(decide("9007199254740993.02")).toEqual({ tier: "over", cap: "9007199254740993.03" });
  });
});
