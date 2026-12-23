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
      actions: {
        remind: { do: [{ set: { total: 1 } }] },
        tag: { input: { label: "string" }, do: [{ set: { total: 2 } }] },
      },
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
    [{ timer: { aft: "P3D" } }, [`UNKNOWN_KEY ${TRANSITION}/timer/aft`]],
    [{ timer: { after: "P3D", at: "sendAt", every: "P1D" } }, [`UNKNOWN_KEY ${TRANSITION}/timer/every`]],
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
    [{ timer: "P1D", payload: { step: 2 } }, []],
    [{ timer: "P1D", run: "Order.remind" }, [`UNKNOWN_KEY ${STATEMENT}/run`]],
    [{ timer: { after: "P1D", action: "Order.remind" } }, [`UNKNOWN_KEY ${STATEMENT}/timer/action`]],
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
  const NIGHTLY = "/schedules/nightly";
  it.each([
    [{ run: "Order.remind", for: "true" }, []],
    [{ action: "Order.late", for: "status == 'done' && sendAt < now()" }, []],
    [{ run: "Order.tag", for: "total > 1", input: { label: "late" } }, []],
    [{ run: "Order.delete", for: "status == 'done'" }, []],
    [{ run: "Order.create", input: { status: "open" } }, []],
    [{ run: "Order.remind", for: "true", cron: "every day" }, [`SCHEDULE_INVALID ${NIGHTLY}/cron`]],
    [{ run: "Order.remind", for: "true", cron: "0 0 31 2 *" }, [`SCHEDULE_INVALID ${NIGHTLY}/cron`]],
    [{ run: "Order.remind", for: "true", cron: undefined }, [`SCHEDULE_INVALID ${NIGHTLY}/cron`]],
    [{}, [`SCHEDULE_INVALID ${NIGHTLY}`]],
    [{ run: "Order.remnd", for: "true" }, [`UNKNOWN_OPERATION ${NIGHTLY}/run`]],
    [{ run: "remind", for: "true" }, [`UNKNOWN_ENTITY ${NIGHTLY}/run`]],
    [{ run: "Order.update", for: "true" }, [`UNKNOWN_OPERATION ${NIGHTLY}/run`]],
    [{ run: "Order.remind" }, [`SCHEDULE_INVALID ${NIGHTLY}`]],
    [{ run: "Order.remind", where: "true", for: "true" }, [`SCHEDULE_INVALID ${NIGHTLY}/where`]],
    [{ run: "Order.remind", for: "status ==" }, [`SCHEDULE_INVALID ${NIGHTLY}/for`]],
    [{ run: "Order.remind", for: "stats == 'done'" }, [`UNKNOWN_FIELD ${NIGHTLY}/for`]],
    [{ run: "Order.create", for: "true" }, [`SCHEDULE_INVALID ${NIGHTLY}/for`]],
    [{ run: "Order.create", input: { state: "open" } }, [`SCHEDULE_INVALID ${NIGHTLY}/input/state`]],
    [{ run: "Order.tag", for: "true", input: { tag: "late" } }, [`SCHEDULE_INVALID ${NIGHTLY}/input/tag`]],
    [{ run: "Order.tag", for: "true", input: "late" }, [`SCHEDULE_INVALID ${NIGHTLY}/input`]],
  ])("%j", (nightly, expected) => {
    expect(refusals(model({}, { schedules: { nightly: { cron: "0 1 * * *", ...nightly } } }))).toEqual(expected);
  });

  it("does not make a record that has to belong to a tenant", () => {
    const schedules = { nightly: { cron: "0 1 * * *", run: "Order.create" } };
    const multitenancy = { strategy: "discriminator", field: "orgId" };
    expect(refusals(model({}, { schedules, multitenancy }))).toEqual([`SCHEDULE_INVALID ${NIGHTLY}`]);
    schedules.nightly = { cron: "0 1 * * *", run: "Order.remind", for: "true" } as never;
    expect(refusals(model({}, { schedules, multitenancy }))).toEqual([]);
  });

  it.each([
    ["Asia/Jakarta", []],
    ["UTC", []],
    ["Jakarta", ["TIMEZONE_INVALID /meta/timezone"]],
    ["GMT+7 or so", ["TIMEZONE_INVALID /meta/timezone"]],
  ])("runs in the time zone %s", (timezone, expected) => {
    expect(refusals(model({}, { meta: { timezone } }))).toEqual(expected);
  });

  it("of a context is part of the model, and two of one name are both kept", () => {
    const dir = mkdtempSync(join(tmpdir(), "kerangka-schedules-"));
    try {
      const context = (name: string, entity: string) => {
        mkdirSync(join(dir, "contexts", name), { recursive: true });
        const definition = {
          context: name,
          entities: { [entity]: { fields: { id: "string!", seen: "int" }, actions: { sweep: { do: [{ set: { seen: 1 } }] } } } },
          schedules: { nightly: { cron: "0 1 * * *", run: `${entity}.sweep`, for: "true" }, [name]: { cron: "0 2 * * *", run: `${entity}.sweep`, for: "true" } },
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
