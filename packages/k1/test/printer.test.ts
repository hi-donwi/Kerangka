import { describe, expect, it } from "vitest";
import { compileExpression, printExpression } from "../src/index.js";

describe("printExpression", () => {
  it.each([
    "a + b * c",
    "(a + b) * c",
    "a - (b - c)",
    "a - b - c",
    "a / (b * c)",
    "-(a + b)",
    "!(a == b) && (c || d)",
    "(a < b) == (c >= d)",
    "a % 2 != 0",
    "lines[0].qty > 0.5",
    "sum(lines, qty * price)",
    "concat('it\\'s', ' a \\\\ b\\n')",
    "coalesce(a, null, true, false, today())",
  ])("writes %s so that it parses to the same tree", (source) => {
    const tree = compileExpression(source);
    expect(compileExpression(printExpression(tree))).toEqual(tree);
  });
});
