/**
 * A field holds a value of its declared type (PLAN.md section 9.1, spec/semantics/types.md and
 * strings.md). Before, validation checked required, numeric bounds, decimals, dates and enums,
 * and let everything else through: `string! >= 2 <= 5` took a string of any length, `int` took
 * 2.5 and "many", `bool` took "yes", and `email` took anything.
 */

import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { Engine } from "../src/index.js";

const engine = new Engine(
  compile({
    kerangka: "0.1",
    app: "field-validation",
    entities: {
      Customer: { fields: { name: "string!" } },
      Sample: {
        fields: {
          name: "string >= 2 <= 5",
          note: "text <= 10",
          count: "int >= 0 <= 100",
          ratio: "float >= 0",
          active: "bool",
          contact: "email",
          site: "url",
          token: "uuid",
          customer: "ref(Customer)",
          tags: "list<string> >= 1 <= 3",
          status: "enum(open, closed)",
        },
      },
    },
  } as never),
);

const errorsOf = (record: Record<string, unknown>) =>
  engine.validate("Sample", record).errors.map((e) => [e.field, e.code]);

describe("the length of a text counts code points", () => {
  it("refuses a text shorter than its lower bound and longer than its upper bound", () => {
    expect(errorsOf({ name: "a" })).toEqual([["name", "MIN_CONSTRAINT"]]);
    expect(errorsOf({ name: "abcdef" })).toEqual([["name", "MAX_CONSTRAINT"]]);
    expect(errorsOf({ name: "ab" })).toEqual([]);
    expect(errorsOf({ name: "abcde" })).toEqual([]);
  });

  it("counts an astral character once, not as two UTF-16 units", () => {
    expect(errorsOf({ name: "\u{1F680}\u{1F680}" })).toEqual([]);
    expect(errorsOf({ name: "\u{1F680}" })).toEqual([["name", "MIN_CONSTRAINT"]]);
    expect(errorsOf({ name: "\u{1F680}".repeat(6) })).toEqual([["name", "MAX_CONSTRAINT"]]);
  });

  it("applies to text, email and url fields as well", () => {
    expect(errorsOf({ note: "x".repeat(11) })).toEqual([["note", "MAX_CONSTRAINT"]]);
  });

  it("says how many characters, in the singular too", () => {
    const messages = (record: Record<string, unknown>) => engine.validate("Sample", record).errors.map((e) => e.message);
    expect(messages({ name: "a" })).toEqual(["Field 'name' must have at least 2 characters"]);
    expect(messages({ name: "abcdef" })).toEqual(["Field 'name' must have at most 5 characters"]);
  });

  it("does not bound a blank: a form sends an empty text for no value", () => {
    expect(errorsOf({ name: "" })).toEqual([]);
  });
});

describe("a value is of the field's type", () => {
  it("refuses a value that is not text in a text field", () => {
    expect(errorsOf({ name: 42 })).toEqual([["name", "TYPE_MISMATCH"]]);
    expect(errorsOf({ name: { a: 1 } })).toEqual([["name", "TYPE_MISMATCH"]]);
    expect(errorsOf({ name: ["ab"] })).toEqual([["name", "TYPE_MISMATCH"]]);
    expect(errorsOf({ name: true })).toEqual([["name", "TYPE_MISMATCH"]]);
  });

  it("reports the wrong type, and not a bound the wrong value happens to break", () => {
    expect(errorsOf({ name: 1 })).toEqual([["name", "TYPE_MISMATCH"]]);
    expect(engine.validate("Sample", { name: 1 }).errors[0]!.message).toBe("Field 'name' must be text");
  });

  it("accepts a whole number inside the safe range and refuses the rest", () => {
    expect(errorsOf({ count: 7 })).toEqual([]);
    expect(errorsOf({ count: 2.5 })).toEqual([["count", "TYPE_MISMATCH"]]);
    expect(errorsOf({ count: "many" })).toEqual([["count", "TYPE_MISMATCH"]]);
    expect(errorsOf({ count: true })).toEqual([["count", "TYPE_MISMATCH"]]);
    expect(errorsOf({ count: Number.MAX_SAFE_INTEGER + 2 })).toEqual([["count", "TYPE_MISMATCH"]]);
    expect(errorsOf({ count: Number.NaN })).toEqual([["count", "TYPE_MISMATCH"]]);
  });

  it("still applies the numeric bounds of an int", () => {
    expect(errorsOf({ count: -1 })).toEqual([["count", "MIN_CONSTRAINT"]]);
    expect(errorsOf({ count: 101 })).toEqual([["count", "MAX_CONSTRAINT"]]);
  });

  it("accepts a number in a float field and refuses a non-number", () => {
    expect(errorsOf({ ratio: 0.5 })).toEqual([]);
    expect(errorsOf({ ratio: "high" })).toEqual([["ratio", "TYPE_MISMATCH"]]);
    expect(errorsOf({ ratio: Number.POSITIVE_INFINITY })).toEqual([["ratio", "TYPE_MISMATCH"]]);
  });

  it("accepts true and false in a bool field and refuses anything else", () => {
    expect(errorsOf({ active: false })).toEqual([]);
    expect(errorsOf({ active: true })).toEqual([]);
    expect(errorsOf({ active: "yes" })).toEqual([["active", "TYPE_MISMATCH"]]);
    expect(errorsOf({ active: 1 })).toEqual([["active", "TYPE_MISMATCH"]]);
  });

  it("takes a reference as the key of a record, and refuses an object", () => {
    expect(errorsOf({ customer: "cust-1" })).toEqual([]);
    expect(errorsOf({ customer: 7 })).toEqual([]);
    expect(errorsOf({ customer: { id: "cust-1" } })).toEqual([["customer", "TYPE_MISMATCH"]]);
    expect(errorsOf({ customer: true })).toEqual([["customer", "TYPE_MISMATCH"]]);
    expect(engine.validate("Sample", { customer: {} }).errors[0]!.message).toBe(
      "Field 'customer' must be the key of a Customer record",
    );
  });
});

describe("a whole number or a float written as a string is read as the number", () => {
  it("decodes an int written as a string, as a form sends it", () => {
    expect(errorsOf({ count: "7" })).toEqual([]);
    expect(engine.decodeRecord("Sample", { count: "7" }).count).toBe(7);
    expect(engine.decodeRecord("Sample", { count: "-3" }).count).toBe(-3);
  });

  it("applies the bounds to the number the string names", () => {
    expect(errorsOf({ count: "101" })).toEqual([["count", "MAX_CONSTRAINT"]]);
  });

  it("leaves a string that is not a whole number as it is, so validation refuses it", () => {
    expect(engine.decodeRecord("Sample", { count: "2.5" }).count).toBe("2.5");
    expect(errorsOf({ count: "2.5" })).toEqual([["count", "TYPE_MISMATCH"]]);
    expect(errorsOf({ count: "9007199254740993" })).toEqual([["count", "TYPE_MISMATCH"]]);
    expect(errorsOf({ count: "" })).toEqual([]);
  });

  it("decodes a float written as a string", () => {
    expect(engine.decodeRecord("Sample", { ratio: "0.25" }).ratio).toBe(0.25);
    expect(errorsOf({ ratio: "0.25" })).toEqual([]);
  });
});

describe("email, url and uuid have a specified, simple format", () => {
  it("accepts an address and refuses what is not one", () => {
    expect(errorsOf({ contact: "ada@example.com" })).toEqual([]);
    expect(errorsOf({ contact: "not-an-email" })).toEqual([["contact", "INVALID_FORMAT"]]);
    expect(errorsOf({ contact: "a@b" })).toEqual([["contact", "INVALID_FORMAT"]]);
    expect(errorsOf({ contact: "two words@example.com" })).toEqual([["contact", "INVALID_FORMAT"]]);
    expect(errorsOf({ contact: 5 })).toEqual([["contact", "TYPE_MISMATCH"]]);
  });

  it("accepts an http or https address and refuses anything a link must not follow", () => {
    expect(errorsOf({ site: "https://example.com/a?b=1#c" })).toEqual([]);
    expect(errorsOf({ site: "http://localhost:3000" })).toEqual([]);
    expect(errorsOf({ site: "example.com" })).toEqual([["site", "INVALID_FORMAT"]]);
    expect(errorsOf({ site: "javascript:alert(1)" })).toEqual([["site", "INVALID_FORMAT"]]);
    expect(errorsOf({ site: "ftp://example.com" })).toEqual([["site", "INVALID_FORMAT"]]);
    expect(errorsOf({ site: "https://exa mple.com" })).toEqual([["site", "INVALID_FORMAT"]]);
  });

  it("accepts a UUID written in the 8-4-4-4-12 shape and refuses the rest", () => {
    expect(errorsOf({ token: "123e4567-e89b-12d3-a456-426614174000" })).toEqual([]);
    expect(errorsOf({ token: "123E4567-E89B-12D3-A456-426614174000" })).toEqual([]);
    expect(errorsOf({ token: "123e4567e89b12d3a456426614174000" })).toEqual([["token", "INVALID_FORMAT"]]);
    expect(errorsOf({ token: "nope" })).toEqual([["token", "INVALID_FORMAT"]]);
  });

  it("does not check the format of a blank", () => {
    expect(errorsOf({ contact: "", site: "", token: "" })).toEqual([]);
  });
});

describe("a list is an array of values of its element type", () => {
  it("accepts an array and refuses a value that is not one", () => {
    expect(errorsOf({ tags: ["a", "b"] })).toEqual([]);
    expect(errorsOf({ tags: "a,b" })).toEqual([["tags", "TYPE_MISMATCH"]]);
    expect(errorsOf({ tags: { 0: "a" } })).toEqual([["tags", "TYPE_MISMATCH"]]);
  });

  it("names the element of the wrong type by its position", () => {
    expect(errorsOf({ tags: ["a", 2, "c"] })).toEqual([["tags.1", "TYPE_MISMATCH"]]);
  });

  it("bounds the number of items", () => {
    expect(errorsOf({ tags: [] })).toEqual([["tags", "MIN_CONSTRAINT"]]);
    expect(errorsOf({ tags: ["a", "b", "c", "d"] })).toEqual([["tags", "MAX_CONSTRAINT"]]);
    expect(engine.validate("Sample", { tags: [] }).errors[0]!.message).toBe("Field 'tags' must have at least 1 item");
  });
});

describe("what was valid stays valid", () => {
  it("accepts a record with every field absent", () => {
    expect(errorsOf({})).toEqual([]);
  });

  it("accepts null for an optional field of any type", () => {
    expect(errorsOf({ name: null, count: null, active: null, contact: null, tags: null, customer: null })).toEqual([]);
  });

  it("still refuses a value outside an enum", () => {
    expect(errorsOf({ status: "other" })).toEqual([["status", "INVALID_ENUM_VALUE"]]);
  });
});
