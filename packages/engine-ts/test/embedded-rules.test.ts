/**
 * What an embedded entity declares besides its fields holds for its rows too: a computed field is
 * computed in the row, and the rules and invariants are asked of it.
 */

import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { Engine } from "../src/index.js";

const engine = new Engine(
  compile({
    kerangka: "0.1",
    app: "embedded-rules",
    entities: {
      Line: {
        embedded: true,
        fields: { qty: "int!", price: "int!", sub: { type: "int", compute: "qty * price" } },
        rules: [{ id: "worth", message: "A line is worth something", check: "sub > 0" }],
        invariants: [{ id: "small", message: "A line is at most 100", assert: "sub <= 100" }],
      },
      Order: {
        fields: { id: "string!", lines: "list(Line)", total: { type: "int", compute: "sum(lines, sub)" } },
        actions: { add: { input: { qty: "int!" }, do: [{ append: { lines: { qty: "input.qty", price: 10 } } }] } },
      },
    },
  } as never),
);

const errorsOf = (record: Record<string, unknown>) =>
  engine.validate("Order", engine.compute("Order", record)).errors.map((e) => [e.field, e.code]);

describe("the rows of an embedded entity", () => {
  it("are computed before the record reads them, and the input is left as it is", () => {
    const record = { id: "o-1", lines: [{ qty: 2, price: 3, sub: 99 }] };
    expect(engine.compute("Order", record)).toMatchObject({ total: 6, lines: [{ sub: 6 }] });
    expect(record.lines[0]!.sub).toBe(99);
  });

  it("are held to the rules and invariants of their entity, on their computed fields", () => {
    expect(errorsOf({ id: "o-1", lines: [{ qty: 1, price: 5 }] })).toEqual([]);
    expect(errorsOf({ id: "o-1", lines: [{ qty: 0, price: 5 }] })).toEqual([["lines.0", "RULE_FAILED"]]);
    expect(errorsOf({ id: "o-1", lines: [{ qty: 50, price: 5 }] })).toEqual([["lines.0", "INVARIANT_FAILED"]]);
  });

  it("hold when an action appends one", () => {
    const run = (qty: number) => engine.run("Order", "add", { id: "o-1", lines: [] }, { qty });
    expect(run(2)).toMatchObject({ ok: true, record: { total: 20, lines: [{ sub: 20 }] } });
    expect(run(0)).toMatchObject({ ok: false, error: "RULE_FAILED" });
    expect(run(50)).toMatchObject({ ok: false, error: "INVARIANT_FAILED" });
  });
});
