/**
 * A record that holds embedded rows (`lines: list(Line)`) is valid only if every row is. The
 * constraints a row's entity declares (required, min, max, enum) used to be checked on the
 * record's own fields and never on the rows, so `qty >= 1` held for a stored record and not for
 * a line, and an empty line was saved without complaint.
 */

import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { Engine } from "../src/index.js";

const engine = new Engine(
  compile({
    kerangka: "0.1",
    app: "embedded-validation",
    entities: {
      Customer: { fields: { name: "string!" } },
      Invoice: {
        fields: {
          number: "string!",
          customer: "ref(Customer)",
          lines: "list(Line)",
          shipTo: "Address",
        },
      },
      Line: {
        embedded: true,
        fields: {
          description: "string!",
          qty: "int! >= 1",
          unitPrice: "decimal(12,2)! >= 0",
          kind: "enum(goods, service) = goods",
        },
      },
      Address: { embedded: true, fields: { street: "string!", floor: "int >= 0" } },
    },
  } as never),
);

const errorsOf = (record: Record<string, unknown>) =>
  engine.validate("Invoice", { number: "INV-1", ...record }).errors.map((e) => [e.field, e.code]);

describe("validating the rows of an embedded entity", () => {
  it("accepts rows that meet their entity's constraints", () => {
    expect(errorsOf({ lines: [{ description: "Widget", qty: 2, unitPrice: "5.00", kind: "goods" }] })).toEqual([]);
    expect(errorsOf({ lines: [] })).toEqual([]);
    expect(errorsOf({})).toEqual([]);
  });

  it("names the row and the field of a missing required value", () => {
    expect(errorsOf({ lines: [{ description: "", qty: 1, unitPrice: "1.00" }, { qty: 1, unitPrice: "1.00" }] })).toEqual([
      ["lines.0.description", "REQUIRED_FIELD"],
      ["lines.1.description", "REQUIRED_FIELD"],
    ]);
  });

  it("checks min, max, enum and decimal values in each row, and only the rows that break them", () => {
    const rows = [
      { description: "ok", qty: 1, unitPrice: "1.00" },
      { description: "bad", qty: 0, unitPrice: "-1.00", kind: "other" },
      { description: "worse", qty: 3, unitPrice: "abc" },
    ];
    expect(errorsOf({ lines: rows })).toEqual([
      ["lines.1.qty", "MIN_CONSTRAINT"],
      ["lines.1.unitPrice", "MIN_CONSTRAINT"],
      ["lines.1.kind", "INVALID_ENUM_VALUE"],
      ["lines.2.unitPrice", "INVALID_DECIMAL"],
    ]);
  });

  it("puts the path in the message, and keeps the message of a plain field as it was", () => {
    const { errors } = engine.validate("Invoice", { lines: [{ description: "x", unitPrice: "1.00" }] });
    expect(errors.map((e) => e.message)).toEqual(["Field 'number' is required", "Field 'lines.0.qty' is required"]);
  });

  it("checks one embedded value held by a field", () => {
    expect(errorsOf({ shipTo: { street: "", floor: -1 } })).toEqual([
      ["shipTo.street", "REQUIRED_FIELD"],
      ["shipTo.floor", "MIN_CONSTRAINT"],
    ]);
    expect(errorsOf({ shipTo: { street: "Main St" } })).toEqual([]);
  });

  it("takes a reference to a stored entity as its key: that entity is checked where it is saved", () => {
    expect(errorsOf({ customer: "cust-1" })).toEqual([]);
  });

  it("refuses an object where the key of a stored entity belongs", () => {
    expect(errorsOf({ customer: { name: "" } })).toEqual([["customer", "TYPE_MISMATCH"]]);
  });

  it("refuses a row that is not an object, without throwing, and skips a missing one", () => {
    expect(errorsOf({ lines: ["not a row", null, 3] })).toEqual([
      ["lines.0", "TYPE_MISMATCH"],
      ["lines.2", "TYPE_MISMATCH"],
    ]);
  });

  it("refuses a value that is not an object where one embedded value belongs", () => {
    expect(errorsOf({ shipTo: "Main St" })).toEqual([["shipTo", "TYPE_MISMATCH"]]);
  });
});
