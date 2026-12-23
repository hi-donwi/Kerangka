import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compile, type CompilerError } from "../src/index.js";

const model = (workflow: object = {}, rest: Record<string, unknown> = {}, late: object = {}) => ({
  kerangka: "0.1",
  app: "timers",
  entities: {
    Order: {
      fields: { id: "string!", status: "enum(open, done)!", total: "int", sendAt: "datetime" },
      workflow: {
        field: "status",
        initial: "open",
        transitions: { go: { from: "open", to: "done" }, late: { from: "done", to: "open", ...late } },
        ...workflow,
      },
      actions: { remind: { do: [{ set: { total: 1 } }] } },
    },
  },
  ...rest,
});

const refusals = (doc: unknown): string[] => {
  try {
    compile(doc as never);
  } catch (err) {
    return (err as CompilerError).diagnostics.map(({ code, path }) => `${code} ${path}`);
  }
  return [];
};

describe("a timer that would never go off is no part of a model", () => {
  const TRANSITION = "/entities/Order/workflow/transitions/late";
  it.each([
    [{ after: "P3D" }, []],
    [{ after: "4h" }, []],
    [{ timer: "PT4H" }, []],
    [{ timer: { after: "PT4H" } }, []],
    [{ timer: { at: "sendAt" } }, []],
    [{ after: "3 days" }, [`TIMER_INVALID ${TRANSITION}/after`]],
    [{ timer: "soon" }, [`TIMER_INVALID ${TRANSITION}/timer`]],
    [{ timer: { after: "soon" } }, [`TIMER_INVALID ${TRANSITION}/timer/after`]],
    [{ timer: { aft: "P3D" } }, [`TIMER_INVALID ${TRANSITION}/timer`]],
    [{ timer: { at: "sentAt" } }, [`UNKNOWN_FIELD ${TRANSITION}/timer/at`]],
  ])("a transition with %j", (late, expected) => {
    expect(refusals(model({}, {}, late))).toEqual(expected);
  });

  const STATEMENT = `${TRANSITION}/then/0`;
  it.each([
    [{ timer: "P1D", action: "Order.remind" }, []],
    [{ timer: "P1D", action: "Order.go" }, []],
    [{ timer: { at: "sendAt" } }, []],
    [{ timer: {} }, [`TIMER_INVALID ${STATEMENT}/timer`]],
    [{ after: "3 days" }, [`TIMER_INVALID ${STATEMENT}/after`]],
    [{ timer: "P1D", action: "Order.remnd" }, [`UNKNOWN_OPERATION ${STATEMENT}/action`]],
    [{ timer: "P1D", action: "Ordr.remind" }, [`UNKNOWN_ENTITY ${STATEMENT}/action`]],
  ])("a statement %j", (statement, expected) => {
    expect(refusals(model({}, {}, { then: [statement] }))).toEqual(expected);
  });

  const TASK = "/entities/Order/workflow/tasks/approve";
  it.each([
    [{ state: "done", due: "P3D", onOverdue: "late" }, []],
    [{ state: "done", due: "P3D", onOverdue: "remind" }, []],
    [{ state: "done" }, []],
    [{ state: "done", due: "3 days", onOverdue: "late" }, [`TIMER_INVALID ${TASK}/due`]],
    [{ state: "done", dueIn: "P3D", onOverdue: "late" }, [`TIMER_INVALID ${TASK}`]],
    [{ state: "done", due: "P3D", onOverdue: "escalate" }, [`UNKNOWN_TRANSITION ${TASK}/onOverdue`]],
  ])("a task %j", (approve, expected) => {
    expect(refusals(model({ tasks: { approve } }))).toEqual(expected);
  });
});

describe("a schedule names a time and something to run", () => {
  it.each([
    [{ cron: "0 1 * * *", run: "Order.remind" }, []],
    [{ cron: "0 1 * * *", action: "Order.late" }, []],
    [{ cron: "0 1 * * *", run: "Order.create" }, []],
    [{ cron: "every day", run: "Order.remind" }, ["SCHEDULE_INVALID /schedules/nightly/cron"]],
    [{ cron: "0 0 31 2 *", run: "Order.remind" }, ["SCHEDULE_INVALID /schedules/nightly/cron"]],
    [{ run: "Order.remind" }, ["SCHEDULE_INVALID /schedules/nightly/cron"]],
    [{ cron: "0 1 * * *" }, ["SCHEDULE_INVALID /schedules/nightly"]],
    [{ cron: "0 1 * * *", run: "Order.remnd" }, ["UNKNOWN_OPERATION /schedules/nightly/run"]],
    [{ cron: "0 1 * * *", run: "remind" }, ["UNKNOWN_ENTITY /schedules/nightly/run"]],
  ])("%j", (nightly, expected) => {
    expect(refusals(model({}, { schedules: { nightly } }))).toEqual(expected);
  });

  it("of a context is part of the model, and two of one name are both kept", () => {
    const dir = mkdtempSync(join(tmpdir(), "kerangka-schedules-"));
    try {
      const context = (name: string, entity: string) => {
        mkdirSync(join(dir, "contexts", name), { recursive: true });
        const definition = {
          context: name,
          entities: { [entity]: { fields: { id: "string!", seen: "int" }, actions: { sweep: { do: [{ set: { seen: 1 } }] } } } },
          schedules: { nightly: { cron: "0 1 * * *", run: `${entity}.sweep` }, [name]: { cron: "0 2 * * *", run: `${entity}.sweep` } },
        };
        writeFileSync(join(dir, "contexts", name, "context.kerangka.json"), JSON.stringify(definition));
      };
      context("billing", "Invoice");
      context("stock", "Item");
      const root = JSON.stringify({ kerangka: "0.1", app: "shop", contexts: ["billing", "stock"] });
      const kir = compile(root, { sourcePath: join(dir, "kerangka.json") });
      expect(Object.keys(kir.schedules!).sort()).toEqual(["billing", "billing.nightly", "stock", "stock.nightly"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a decision table says what the engines run", () => {
  const table = (extra: object) => ({
    decisions: {
      rateOf: { inputs: [{ name: "total" }], outputs: [{ name: "rate" }], rows: [{ total: "> 1", rate: 5 }], ...extra },
    },
  });
  const AT = "/decisions/rateOf";
  it.each([
    [{}, []],
    [{ hitPolicy: "collect", description: "Rates" }, []],
    [{ hitPolicy: "sum" }, [`DECISION_INVALID ${AT}/hitPolicy`]],
    [{ hitPolicy: "priority" }, [`DECISION_INVALID ${AT}/hitPolicy`]],
    [{ hit: "unique" }, [`DECISION_INVALID ${AT}/hit`]],
    [{ inputs: "total" }, [`DECISION_INVALID ${AT}/inputs`]],
    [{ outputs: undefined }, [`DECISION_INVALID ${AT}/outputs`]],
    [{ rows: { total: "> 1" } }, [`DECISION_INVALID ${AT}/rows`]],
    [{ rows: ["> 1"] }, [`DECISION_INVALID ${AT}/rows/0`]],
    [{ rows: [{ total: "> 1", rte: 5 }] }, [`DECISION_INVALID ${AT}/rows/0/rte`]],
    [
      { rows: undefined, versions: [{ validFrom: "2026-01-01", rows: [{ totl: "-", rate: 5 }] }] },
      [`DECISION_INVALID ${AT}/versions/0/rows/0/totl`],
    ],
  ])("%j", (extra, expected) => {
    expect(refusals(JSON.parse(JSON.stringify(model({}, table(extra)))))).toEqual(expected);
  });
});

describe("a readFilter", () => {
  it("is an expression in text, and never a form the server would not enforce", () => {
    const doc = model();
    const withFilter = (readFilter: unknown) => ({ ...doc, entities: { Order: { ...doc.entities.Order, readFilter } } });
    expect(refusals(withFilter("status == 'open'"))).toEqual([]);
    expect(refusals(withFilter({ $expr: "==", args: [{ $bind: "status" }, { literal: "open" }] }))).toEqual([
      "SCHEMA_INVALID /entities/Order/readFilter",
    ]);
  });
});
