import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { loadEngine } from "../src/index.js";

/**
 * "A wrong value is visible: the record fails validation and the action is refused"
 * (spec/semantics/cells.md section 6). A transition or an action stores only values its fields can
 * hold, and leaves alone what it does not change.
 */
function engineWith(statements: unknown[]) {
  return loadEngine(
    compile({
      kerangka: "0.1",
      app: "field-values",
      entities: {
        Line: { embedded: true, fields: { sku: "string!", qty: "int! >= 1" } },
        Task: {
          fields: {
            id: "string!",
            owner: "string!",
            hours: "int >= 0 <= 10",
            rate: "decimal(6,2) >= 0",
            email: "email",
            dueOn: "date",
            size: { type: "enum", values: ["small", "large"] },
            tags: "list<string> <= 2",
            lines: "list<Line>",
            points: { type: "int", max: 20, compute: "hours * 4" },
            status: "string! = 'open'",
          },
          workflow: {
            field: "status",
            states: ["open", "done"],
            initial: "open",
            transitions: { finish: { from: "open", to: "done", then: statements } },
          },
          actions: { adjust: { do: statements } },
        },
      },
    } as never),
  );
}

const task = { id: "t-1", owner: "ana", hours: 1, tags: ["a"], status: "open" };

const wrong: [string, unknown, string, string][] = [
  ["a value over its bound", { set: { hours: 11 } }, "MAX_CONSTRAINT", "hours"],
  ["a value under its bound", { set: { rate: -1 } }, "MIN_CONSTRAINT", "rate"],
  ["text in an int", { set: { hours: "'many'" } }, "TYPE_MISMATCH", "hours"],
  ["the text of an expression that resolves to null", { set: { hours: "input.hours" } }, "TYPE_MISMATCH", "hours"],
  ["a malformed email", { set: { email: "'nobody'" } }, "INVALID_FORMAT", "email"],
  ["a date that is not one", { set: { dueOn: "'soon'" } }, "TYPE_MISMATCH", "dueOn"],
  ["a value outside an enum", { set: { size: "'huge'" } }, "INVALID_ENUM_VALUE", "size"],
  ["an empty required field", { set: { owner: "''" } }, "REQUIRED_FIELD", "owner"],
  ["one item too many", { append: { tags: "'b'" } }, "MAX_CONSTRAINT", "tags"],
  ["a computed field over its bound", { set: { hours: 6 } }, "MAX_CONSTRAINT", "points"],
];

describe.each(["finish", "adjust"])("a value that %s stores", (operation) => {
  it.each(wrong)("refuses %s", (_, statement, code, field) => {
    const record = "append" in (statement as object) ? { ...task, tags: ["a", "c"] } : task;
    const result = engineWith([{ emit: "TaskChanged" }, statement]).run("Task", operation, record);

    expect(result).toMatchObject({ ok: false, error: code, code });
    expect(result.message).toContain(`'${field}'`);
    expect(result.record).toBeUndefined();
    expect(result.events ?? []).toEqual([]);
    expect(result.effects ?? []).toEqual([]);
  });

  it("names the row of an embedded list", () => {
    const engine = engineWith([{ append: { lines: { literal: null } } }, { set: { lines: "input.lines" } }]);
    const result = engine.run("Task", operation, task, { lines: [{ sku: "a", qty: 1 }, { sku: "b", qty: 0 }] });

    expect(result).toMatchObject({ ok: false, code: "MIN_CONSTRAINT" });
    expect(result.message).toContain("'lines.1.qty'");
  });

  it("stores values the fields can hold", () => {
    const engine = engineWith([
      { set: { hours: 5, rate: "'12.50'", email: "'a@example.com'", dueOn: "'2026-12-22'", size: "'large'" } },
      { append: { tags: "'b'" } },
    ]);

    expect(engine.run("Task", operation, task)).toMatchObject({
      ok: true,
      record: { hours: 5, email: "a@example.com", dueOn: "2026-12-22", size: "large", tags: ["a", "b"], points: 20 },
    });
  });
});

describe("a stored record that already breaks its model", () => {
  const old = { ...task, hours: 1, email: "nobody", owner: undefined };

  it("runs a transition that leaves the broken fields alone, and keeps them", () => {
    const result = engineWith([{ set: { hours: 2 } }]).run("Task", "finish", old);

    expect(result).toMatchObject({ ok: true, record: { status: "done", hours: 2, email: "nobody" } });
  });

  it("refuses a computed value that is new to the record", () => {
    const result = engineWith([]).run("Task", "finish", { ...task, hours: 6, points: 4 });

    expect(result).toMatchObject({ ok: false, code: "MAX_CONSTRAINT" });
  });

  it("refuses to replace a broken value with another broken one", () => {
    const result = engineWith([{ set: { email: "'somebody'" } }]).run("Task", "finish", old);

    expect(result).toMatchObject({ ok: false, code: "INVALID_FORMAT" });
  });

  it("runs a transition that corrects the value", () => {
    const result = engineWith([{ set: { email: "'a@example.com'", owner: "'ana'" } }]).run("Task", "finish", old);

    expect(result).toMatchObject({ ok: true, record: { email: "a@example.com", owner: "ana" } });
  });
});
