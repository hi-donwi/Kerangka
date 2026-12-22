/**
 * Decimal arithmetic is exact and rounds HALF_EVEN (spec/semantics/numbers.md, ADR-0004). It ran on
 * binary floats: `123456789012345.67 * 3` lost its cents, and `1.50 * 0.35` rounded to 0.53.
 */

import { describe, expect, it } from "vitest";
import { Decimal, DecimalMath, compareNumeric, decimalText, evalExpression, exactDecimal } from "../src/index.js";

const text = (value: unknown): string => String(value);
const over = (expression: string, values: Record<string, string>): string => {
  const context = Object.fromEntries(Object.entries(values).map(([name, value]) => [name, exactDecimal(value)]));
  return text(evalExpression(expression, context));
};

describe("reading a decimal", () => {
  it("is a plain number whenever a number holds it exactly", () => {
    for (const [wire, value] of [["150.00", 150], ["-0.10", -0.1], ["0", 0], ["-0.00", 0], ["99999999999999.9", 99999999999999.9], ["007.50", 7.5]] as const) {
      expect(exactDecimal(wire), wire).toBe(value);
    }
  });

  it("is a Decimal, with every digit, when a number would lose some", () => {
    for (const wire of ["9007199254740993", "9007199254740993.01", "-123456789012345678.90", "0.1234567890123456789012345678"]) {
      const value = exactDecimal(wire);
      expect(value, wire).toBeInstanceOf(Decimal);
      expect(text(value), wire).toBe(wire.replace(/(\.\d*?)0+$/, "$1"));
      expect(JSON.stringify({ value })).toBe(JSON.stringify({ value: text(value) }));
    }
  });

  it("is refused past 28 digits, and when it is no decimal at all", () => {
    for (const wire of ["12345678901234567890123456789", "0.12345678901234567890123456789", "ten", "", "1.", ".5", "1e5", "0x10", "Infinity"]) {
      expect(exactDecimal(wire), wire).toBeUndefined();
    }
    expect(exactDecimal("1.00000000000000000000000000000000")).toBe(1);
  });
});

describe("computing with decimals", () => {
  it("adds, subtracts, and multiplies without losing a digit", () => {
    expect(over("a * 3", { a: "123456789012345.67" })).toBe("370370367037037.01");
    expect(over("a + b", { a: "9007199254740993.01", b: "0.01" })).toBe("9007199254740993.02");
    expect(over("a - b", { a: "9007199254740993.01", b: "9007199254740993" })).toBe("0.01");
    expect(over("a * b", { a: "0.00001", b: "0.0000001" })).toBe("1e-12");
    expect(evalExpression("0.1 + 0.2")).toBe(0.3);
    expect(evalExpression("1.1 * 1.1")).toBe(1.21);
    expect(evalExpression("4.35 * 100")).toBe(435);
    expect(evalExpression("1.005 * 1000")).toBe(1005);
  });

  it("agrees with exact integer arithmetic over many values", () => {
    let seed = 20261222;
    const next = (limit: number) => (seed = (seed * 48271) % 2147483647) % limit;
    for (let round = 0; round < 3000; round += 1) {
      const digits = 10 ** (1 + next(9));
      const [a, b] = [(next(digits) - digits / 2) * (1 + next(4000)), next(digits) - digits / 2];
      const [x, y] = [exactDecimal(cents(a))!, exactDecimal(cents(b))!];
      expect(decimalText(DecimalMath.add(x, y), 2)).toBe(cents(a + b));
      expect(decimalText(DecimalMath.sub(x, y), 2)).toBe(cents(a - b));
      const product = BigInt(Math.trunc(a)) * BigInt(Math.trunc(b));
      expect(decimalText(DecimalMath.mul(x, y), 4)).toBe(scaled(product, 4));
      expect(Math.sign(compareNumeric(x, y))).toBe(Math.sign(Math.trunc(a) - Math.trunc(b)));
    }
  });

  it("rounds half to even, whatever the binary form of the number leans towards", () => {
    const cases: [string, number, string][] = [
      ["2.545", 2, "2.54"], ["2.555", 2, "2.56"], ["2.565", 2, "2.56"], ["1.005", 2, "1"], ["1.015", 2, "1.02"],
      ["0.5", 0, "0"], ["1.5", 0, "2"], ["2.5", 0, "2"], ["-2.5", 0, "-2"], ["-3.5", 0, "-4"], ["2.5000001", 0, "3"],
      ["1250", -2, "1200"], ["1350", -2, "1400"], ["49", -2, "0"], ["9007199254740992.5", 0, "9007199254740992"],
    ];
    for (const [wire, places, expected] of cases) {
      expect(text(DecimalMath.round(exactDecimal(wire)!, places)), `${wire} to ${places}`).toBe(expected);
    }
    expect(over("round(a * b, 2)", { a: "1.50", b: "0.35" })).toBe("0.52");
    expect(over("round(a * b, 2)", { a: "1.50", b: "0.11" })).toBe("0.16");
    expect(over("round(a * b, 2)", { a: "0.50", b: "0.01" })).toBe("0");
  });

  it("keeps enough of a quotient, and refuses a division by zero", () => {
    expect(evalExpression("10 / 4")).toBe(2.5);
    expect(evalExpression("0.3 / 0.1")).toBe(3);
    expect(evalExpression("2 / 3")).toBe(0.6666666667);
    expect(evalExpression("round(1 / 3 * 300, 2)")).toBe(100);
    expect(over("a / 3", { a: "9007199254740993.03" })).toBe("3002399751580331.01");
    expect(over("a / 7", { a: "0.0000000001" })).toBe("1.429e-11");
    expect(() => evalExpression("1 / 0")).toThrow("Division by zero");
    expect(() => evalExpression("1 % 0")).toThrow("Modulo by zero");
    expect(evalExpression("5.5 % 0.2")).toBe(0.1);
    expect(evalExpression("-7 % 3")).toBe(-1);
  });

  it("holds a result to 28 digits", () => {
    expect(over("a * a", { a: "1234567890123456789.1" })).toBe("1524157875323883675265965577000000000");
    expect(over("a + 0.0001", { a: "9999999999999999999999999999" })).toBe("9999999999999999999999999999");
  });

  it("compares, and finds the smallest, largest, and nearest whole number, past 15 digits", () => {
    const values = { a: "9007199254740993.01", b: "9007199254740993.02" };
    expect(over("a < b", values)).toBe("true");
    expect(over("a == b", values)).toBe("false");
    expect(over("a + 0.01 == b", values)).toBe("true");
    expect(over("a != b", values)).toBe("true");
    expect(over("a > 5", values)).toBe("true");
    expect(over("5 >= a", values)).toBe("false");
    expect(over("min(a, b)", values)).toBe(values.a);
    expect(over("max(a, b)", values)).toBe(values.b);
    expect(over("clamp(b, 0, a)", values)).toBe(values.a);
    expect(over("abs(-a)", values)).toBe(values.a);
    expect(over("floor(a)", values)).toBe("9007199254740993");
    expect(over("ceil(a)", values)).toBe("9007199254740994");
    expect(over("floor(-a)", values)).toBe("-9007199254740994");
    expect(over("in(a, list)", values)).toBe("false");
    expect(text(evalExpression("in(a, list)", { a: exactDecimal(values.a), list: [1, exactDecimal(values.a)] }))).toBe("true");
    expect(over("if(a, 'set', 'none')", values)).toBe("set");
    expect(over("concat('IDR ', a)", values)).toBe(`IDR ${values.a}`);
  });

  it("sums and averages rows exactly", () => {
    const rows = ["9007199254740993.01", "0.01", "0.02"].map((amount) => ({ amount: exactDecimal(amount) }));
    expect(text(evalExpression("sum(rows, amount)", { rows }))).toBe("9007199254740993.04");
    expect(text(evalExpression("avg(rows, amount)", { rows }))).toBe("3002399751580331.0133333333");
    const cents = Array.from({ length: 1000 }, () => ({ amount: 0.1 }));
    expect(evalExpression("sum(rows, amount)", { rows: cents })).toBe(100);
  });

  it("raises to a whole power exactly", () => {
    expect(evalExpression("pow(1.1, 2)")).toBe(1.21);
    expect(over("pow(a, 2)", { a: "1000000007" })).toBe("1000000014000000049");
    expect(evalExpression("pow(4, 0.5)")).toBe(2);
    expect(evalExpression("pow(2, -1)")).toBe(0.5);
    expect(evalExpression("sqrt(2)")).toBe(1.4142135624);
  });

  it("leaves a value that is no finite number to the number rules", () => {
    expect(DecimalMath.add(Number.POSITIVE_INFINITY, 1)).toBe(Number.POSITIVE_INFINITY);
    expect(DecimalMath.mul(Number.NaN, 2)).toBeNaN();
    expect(DecimalMath.round(Number.NaN, 2)).toBeNaN();
  });
});

describe("writing a decimal", () => {
  it("pads and rounds to the scale it is given, never with an exponent", () => {
    expect(decimalText(300, 2)).toBe("300.00");
    expect(decimalText(0.525, 2)).toBe("0.52");
    expect(decimalText(0.165, 2)).toBe("0.16");
    expect(decimalText(-0.001, 2)).toBe("0.00");
    expect(decimalText(1e21, 2)).toBe("1000000000000000000000.00");
    expect(decimalText(1e-7)).toBe("0.0000001");
    expect(decimalText(5.5)).toBe("5.5");
    expect(decimalText(exactDecimal("9007199254740993.015")!, 2)).toBe("9007199254740993.02");
  });
});

function scaled(units: bigint, scale: number): string {
  const digits = (units < 0n ? -units : units).toString().padStart(scale + 1, "0");
  return `${units < 0n ? "-" : ""}${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

function cents(units: number): string {
  return scaled(BigInt(Math.trunc(units)), 2);
}
