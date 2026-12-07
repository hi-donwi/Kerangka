import { describe, expect, it } from "vitest";
import { compile, CompilerError, generateDDL, parseFieldShorthand } from "../src/index.js";

/**
 * PLAN.md section 5.4 gives the shorthand four comparison operators, `> >= < <=`. The model has
 * inclusive bounds only, so `>` and `<` are read as the inclusive bound next to them on the grid
 * the value can take. Before, `int! > 0` failed with "Unknown type 'int > 0'".
 */
describe("exclusive bounds in field shorthand", () => {
  const read = (shorthand: string) => {
    const { min, max } = parseFieldShorthand(shorthand);
    return { min, max };
  };

  it.each([
    ["int! > 0", { min: 1, max: undefined }],
    ["int < 10", { min: undefined, max: 9 }],
    ["int > 0 < 10", { min: 1, max: 9 }],
    ["int > -1", { min: 0, max: undefined }],
    ["int > 0.5", { min: 1, max: undefined }],
    ["int < 2.5", { min: undefined, max: 2 }],
    ["int < 3", { min: undefined, max: 2 }],
  ])("reads %s on an int as the next whole number", (shorthand, expected) => {
    expect(read(shorthand)).toEqual(expected);
  });

  it.each([
    ["decimal(5,2)! > 0 <= 50", { min: 0.01, max: 50 }],
    ["decimal(12,2) > 0.5", { min: 0.51, max: undefined }],
    ["decimal(12,2) < 100", { min: undefined, max: 99.99 }],
    ["decimal(12,2) < 0.005", { min: undefined, max: 0 }],
    ["decimal(12,2) > -0.005", { min: 0, max: undefined }],
    ["decimal(12,2) < 100.001", { min: undefined, max: 100 }],
    ["decimal(12,0) > 4", { min: 5, max: undefined }],
    ["decimal(12,3) > 0", { min: 0.001, max: undefined }],
  ])("reads %s on a decimal as the next value of its scale", (shorthand, expected) => {
    expect(read(shorthand)).toEqual(expected);
  });

  it("reads a bound on the size of a list, a string and a text", () => {
    expect(read("list<string> > 0")).toEqual({ min: 1, max: undefined });
    expect(read("list<string> >= 1 < 4")).toEqual({ min: 1, max: 3 });
    expect(read("string! > 2 < 10")).toEqual({ min: 3, max: 9 });
    expect(read("text < 500")).toEqual({ min: undefined, max: 499 });
  });

  it("keeps the other parts of the shorthand", () => {
    expect(parseFieldShorthand("int! unique > 0 = 5")).toEqual({
      type: "int",
      required: true,
      min: 1,
      unique: true,
      default: 5,
    });
    expect(parseFieldShorthand("decimal(5,2)! > 0 <= 50")).toEqual({
      type: "decimal",
      precision: 5,
      scale: 2,
      required: true,
      min: 0.01,
      max: 50,
    });
  });

  it("leaves the inclusive bounds as they were", () => {
    expect(read("int! >= 1 <= 5")).toEqual({ min: 1, max: 5 });
    expect(read("int > 0 <= 5")).toEqual({ min: 1, max: 5 });
    expect(read("int >= 1 < 5")).toEqual({ min: 1, max: 4 });
  });

  it("does not take a generic's brackets for a bound", () => {
    expect(parseFieldShorthand("list<string>").type).toBe("list");
    expect(parseFieldShorthand("ref<Customer>!")).toMatchObject({ type: "ref", target: "Customer", required: true });
  });

  it("reaches the compiled model, an action input and the DDL", () => {
    const kir = compile({
      kerangka: "0.1",
      app: "exclusive",
      entities: {
        Line: {
          fields: { qty: "int! > 0", price: "decimal(12,2)! > 0" },
          actions: { discount: { input: { percent: "decimal(5,2)! > 0 <= 50" }, run: { qty: "qty" } } },
        },
      },
    } as never);
    expect(kir.entities.Line!.fields.qty).toMatchObject({ min: 1 });
    expect(kir.entities.Line!.fields.price).toMatchObject({ min: 0.01 });
    expect(kir.entities.Line!.actions?.discount?.input?.percent).toMatchObject({ min: 0.01, max: 50 });
    const ddl = generateDDL(kir, { dialect: "postgres" });
    expect(ddl).toContain(`CHECK ("qty" >= 1)`);
    expect(ddl).toContain(`CHECK ("price" >= 0.01)`);
  });
});

describe("a bound the shorthand cannot read", () => {
  const diagnostics = (field: string) => {
    try {
      compile({ kerangka: "0.1", app: "bounds", entities: { Item: { fields: { q: field } } } } as never);
    } catch (err) {
      if (err instanceof CompilerError) return err.diagnostics;
      throw err;
    }
    throw new Error(`expected '${field}' not to compile`);
  };

  it.each(["float > 0", "float! < 10", "decimal > 0", "int >= 1 > 0", "int > 1 > 0", "int < 5 < 9", "int >= abc"])(
    "names the bound in %s, not an unknown type",
    (field) => {
      const [diag] = diagnostics(field);
      expect(diag).toMatchObject({ code: "INVALID_BOUND", path: "/entities/Item/fields/q" });
      expect(diag!.message).toContain("Cannot read the bound");
      expect(diag!.hint).toContain(">= and <=");
    }
  );

  it("still reports a misspelled type as an unknown type, with or without a bound", () => {
    const withBound = diagnostics("integr! > 0")[0];
    expect(withBound).toMatchObject({ code: "UNKNOWN_TYPE", message: "Unknown type 'integr'" });
    expect(withBound!.hint).toContain("'integer'");
    expect(diagnostics("integr!")[0]).toMatchObject({ code: "UNKNOWN_TYPE", message: "Unknown type 'integr'" });
  });
});
