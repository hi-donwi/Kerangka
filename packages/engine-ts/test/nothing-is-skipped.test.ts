import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { Engine } from "../src/index.js";

/**
 * An engine may be given a model that no compiler has read. What such a model asks for is done or
 * refused, and never passed over without a word.
 */
const now = "2026-03-01T10:00:00.000Z";
const order = (parts: object, transitions: object = {}, workflow: object = {}) => ({
  entities: {
    Order: {
      fields: { id: { type: "string" }, status: { type: "string" }, sendAt: { type: "datetime" }, note: { type: "string" } },
      workflow: { field: "status", transitions: { go: { from: "open", to: "done", ...parts }, ...transitions }, ...workflow },
    },
  },
});
const go = (kir: object, record: object = {}) =>
  new Engine(kir).run("Order", "go", { id: "o-1", status: "open", ...record }, {}, undefined, { now });
const timers = (result: ReturnType<typeof go>) =>
  (result.effects ?? []).flatMap((effect) => (effect.type === "timer" ? [`${effect.action} ${effect.at}`] : []));

describe("a model that was not compiled", () => {
  it.each([["set note"], [null], [3], [["set"]]])("refuses the statement %j", (statement) => {
    expect(go(order({ then: [statement] }))).toMatchObject({ ok: false, code: "STATEMENT_UNKNOWN" });
  });

  it.each([
    ["a transition's duration", order({}, { late: { from: "done", to: "open", after: "3 days" } })],
    ["a transition's timer without a time", order({}, { late: { from: "done", to: "open", timer: {} } })],
    ["a task's due", order({}, {}, { tasks: { check: { state: "done", due: "3 days", onOverdue: "go" } } })],
    ["a statement's duration", order({ then: [{ timer: "3 days" }] })],
    ["a statement's timer without a time", order({ then: [{ timer: {} }] })],
  ])("refuses %s", (_what, kir) => {
    expect(go(kir)).toMatchObject({ ok: false, code: "TIMER_INVALID" });
  });

  it("does not let a readFilter it cannot enforce pass for none", () => {
    const kir = order({}) as { entities: { Order: Record<string, unknown> } };
    kir.entities.Order.readFilter = { op: "==", field: "note", value: "x" };
    expect(new Engine(kir).authorizeRead("Order", undefined)).toMatchObject({
      allowed: false,
      code: "READ_FILTER_NOT_COMPILED",
    });
  });
});

describe("a timer statement at a field", () => {
  const kir = order({ then: [{ timer: { at: "sendAt" }, action: "Order.remind" }] });

  it("goes off at the moment the field holds", () => {
    expect(timers(go(kir, { sendAt: "2026-04-01T09:00:00+07:00" }))).toEqual(["Order.remind 2026-04-01T02:00:00.000Z"]);
  });

  it("is none when the field is empty, and an error when it holds no date", () => {
    expect(timers(go(kir))).toEqual([]);
    expect(go(order({ then: [{ timer: { at: "note" } }] }), { note: "soon" })).toMatchObject({ code: "TIMER_INVALID" });
  });
});

describe("a decision table that an expression asks", () => {
  const model = (table: object, note: unknown = "labelOf(qty)") =>
    new Engine(
      compile({
        kerangka: "0.1",
        app: "tables",
        entities: {
          Order: {
            fields: { id: "string!", qty: "int", tags: "list(string)", label: { type: "string", compute: "labelOf(qty)" } },
            actions: { go: { do: [{ emit: "Labelled", data: { label: note } }] } },
          },
        },
        decisions: { labelOf: { inputs: [{ name: "qty" }], outputs: [{ name: "label" }], ...table } },
      } as never)
    );
  const versions = [
    { validFrom: "2026-01-01", rows: [{ qty: "-", label: "first" }] },
    { validFrom: "2026-04-01", rows: [{ qty: "-", label: "second" }] },
  ];

  it("decides with the moment of the operation wherever it is asked", () => {
    const engine = model({ versions });
    const run = (moment: string) => {
      const { record, events } = engine.run("Order", "go", { id: "o-1", qty: 1 }, {}, undefined, { now: moment });
      return [record?.label, events?.[0]?.data];
    };
    expect(run("2026-03-31T00:00:00Z")).toEqual(["first", { label: "first" }]);
    expect(run("2026-04-01T00:00:00Z")).toEqual(["second", { label: "second" }]);
    expect(engine.compute("Order", { qty: 1 }, "2026-02-01").label).toBe("first");
  });

  it("answers a cell of another table with the moment too, and says when that one does not decide", () => {
    const engine = new Engine({
      decisions: {
        outer: { inputs: [{ name: "qty" }], outputs: [{ name: "label" }], rows: [{ qty: "-", label: "inner(qty)" }] },
        inner: { inputs: [{ name: "qty" }], outputs: [{ name: "label" }], versions },
      },
    });
    expect(engine.decide("outer", { qty: 1 }, "2026-02-01").outputs).toEqual({ label: "first" });
    expect(engine.decide("outer", { qty: 1 }, "2025-02-01")).toMatchObject({
      matched: false,
      code: "EFFECTIVE_VERSION_BEFORE_ORIGIN",
    });
  });

  it("gives up on a table that asks itself", () => {
    const engine = new Engine({
      decisions: { loop: { inputs: [{ name: "n" }], outputs: [{ name: "m" }], rows: [{ n: "-", m: "loop(n)" }] } },
    });
    expect(engine.decide("loop", { n: 1 })).toMatchObject({ matched: false, code: "DECISION_TOO_DEEP" });
    expect(engine.decide("loop", { n: 1 })).toMatchObject({ code: "DECISION_TOO_DEEP" });
  });
});
