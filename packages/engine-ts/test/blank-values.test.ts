/**
 * A form sends "" for a field it left empty. Only a date was read as "no value": an optional
 * decimal refused the blank, an enum stored it against its own list, and a float, an email, a
 * reference or a uuid kept an empty string that a typed database column does not take.
 */

import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { Engine } from "../src/index.js";

const engine = new Engine(
  compile({
    kerangka: "0.1",
    app: "blank-values",
    entities: {
      Owner: { fields: { name: "string!" } },
      Item: {
        fields: {
          name: "string!",
          note: "text",
          meta: "json",
          total: "decimal(12,2)",
          count: "int",
          ratio: "float",
          flag: "bool",
          mail: "email",
          site: "url",
          code: "uuid",
          opens: "time",
          state: "enum(open, closed)",
          owner: "ref(Owner)",
          wanted: "int!",
        },
        actions: { adjust: { input: { by: "int", why: "string" }, run: { count: "input.by" } } },
      },
    },
  } as never),
);

const blank = {
  total: "",
  count: "",
  ratio: "",
  flag: "",
  mail: "",
  site: "",
  code: "",
  opens: "",
  state: "",
  owner: "",
};

describe("a field left blank", () => {
  it("is no value for every type that has no blank value", () => {
    const decoded = engine.decodeRecord("Item", { name: "A", wanted: 1, ...blank });
    expect(decoded).toEqual({ name: "A", wanted: 1, ...Object.fromEntries(Object.keys(blank).map((key) => [key, null])) });
  });

  it("is accepted where the field is optional", () => {
    const record = engine.applyDefaults("Item", { name: "A", wanted: 1, ...blank });
    expect(engine.validate("Item", record).errors ?? []).toEqual([]);
  });

  it("is still missing where the field is required", () => {
    const record = engine.applyDefaults("Item", { name: "A", wanted: "" });
    expect(engine.validate("Item", record).errors?.map((e) => [e.field, e.code])).toEqual([["wanted", "REQUIRED_FIELD"]]);
  });

  it("stays a blank string where a blank string is a value", () => {
    expect(engine.decodeRecord("Item", { name: "", note: "", meta: "" })).toEqual({ name: "", note: "", meta: "" });
  });
});
