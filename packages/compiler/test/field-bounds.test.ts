import { describe, expect, it } from "vitest";
import { compile, generateDDL, generateJSONSchema, parseFieldShorthand } from "../src/index.js";

/**
 * Bounds and defaults a field is written with must reach the compiled model. A list written in
 * shorthand lost its `>= 1 <= 3` and a list default of `[]` became the text "[]", so the engine
 * had nothing to check a list against.
 */
describe("a list written in shorthand", () => {
  it("keeps the bounds on its item count", () => {
    expect(parseFieldShorthand("list<string> >= 1 <= 3")).toEqual({
      type: "list",
      element: { type: "string", required: true },
      required: false,
      min: 1,
      max: 3,
    });
  });

  it("has no bound when none is written", () => {
    const field = parseFieldShorthand("list<string>");
    expect(field).not.toHaveProperty("min");
    expect(field).not.toHaveProperty("max");
  });

  it("takes `= []` as an empty list and `= {}` as an empty object, not as text", () => {
    expect(parseFieldShorthand("list<string> = []").default).toEqual([]);
    expect(parseFieldShorthand("json = {}").default).toEqual({});
  });
});

const model = compile({
  kerangka: "0.1",
  app: "bounds",
  entities: {
    Post: {
      fields: {
        title: "string! >= 3 <= 80",
        body: "text <= 2000",
        contact: "email <= 120",
        site: "url",
        score: "int >= 0 <= 10",
        amount: "decimal(12,2) >= 0",
        tags: "list<string> >= 1 <= 5 = []",
      },
    },
  },
} as never);

const properties = () =>
  (generateJSONSchema(model) as { $defs: { Post: { properties: Record<string, Record<string, unknown>> } } }).$defs.Post
    .properties;

describe("min and max in JSON Schema", () => {
  it("bound the length of a text and the item count of a list, in the keywords that measure them", () => {
    expect(properties().title).toMatchObject({ type: "string", minLength: 3, maxLength: 80 });
    expect(properties().body).toMatchObject({ type: "string", maxLength: 2000 });
    expect(properties().contact).toMatchObject({ type: "string", format: "email", maxLength: 120 });
    expect(properties().tags).toMatchObject({ type: "array", minItems: 1, maxItems: 5, default: [] });
  });

  it("still bound a number by its value", () => {
    expect(properties().score).toMatchObject({ type: "integer", minimum: 0, maximum: 10 });
  });

  it("keep an annotation where no keyword measures the right thing", () => {
    // A decimal is a string on the wire: `minLength` would count its digits, not its value.
    expect(properties().amount).toMatchObject({ type: "string", "x-kerangka-min": 0 });
    expect(properties().amount).not.toHaveProperty("minLength");
  });

  it("do not put a length on a text with no bound", () => {
    expect(properties().site).not.toHaveProperty("minLength");
  });

  it("describe a url as an http or https address", () => {
    expect(properties().site).toMatchObject({ type: "string", format: "uri", pattern: "^https?://" });
  });
});

describe("an empty list default in SQL", () => {
  it("is the JSON text of the list, in both dialects", () => {
    for (const dialect of ["postgres", "sqlite"] as const) {
      expect(generateDDL(model, { dialect })).toContain("DEFAULT '[]'");
    }
  });
});
