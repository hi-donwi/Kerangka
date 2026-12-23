import { describe, expect, it, vi } from "vitest";
import { KerangkaServer } from "../src/server.js";
import { SchedulerRunner } from "../src/scheduler-runner.js";
import { SqliteStore } from "@kerangka/adapter-sqlite";
import { compile } from "@kerangka/compiler";
import { MemoryScheduler, MemoryStore, StoreScheduler, type ScheduledJob } from "@kerangka/ports";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * These suites test what the server does for an authorized caller, so they run it as the dev
 * server does: a request with no actor acts as one holding every role the model declares.
 * `authorization.test.ts` covers the server with no dev actor.
 */
function devActorFor(model: { roles?: string[] }) {
  return { id: "dev-user", roles: model.roles ?? [] };
}

describe("SchedulerRunner and Server Timer Execution", () => {
  it("polls and executes due transition timers as system actor", async () => {
    const rawJson = readFileSync(
      resolve(process.cwd(), "examples/leave-request.kerangka.json"),
      "utf8"
    );
    const kir = JSON.parse(rawJson);
    const store = new MemoryStore();
    const scheduler = new MemoryScheduler();

    const server = new KerangkaServer(kir, {
      devActor: devActorFor(kir),
      store,
      scheduler,
      quiet: true,
    });

    // 1. Seed a leave request in 'submitted' state
    await store.create("LeaveRequest", {
      id: "leave-88",
      employeeId: "emp-88",
      days: 2,
      status: "submitted",
      startDate: "2026-10-01",
      endDate: "2026-10-03",
      assignedApproverRole: "team-lead",
    });

    // 2. Schedule a timer for LeaveRequest.escalate due at T+3D
    const runAt = "2026-10-04T10:00:00.000Z";
    await scheduler.scheduleAt("LeaveRequest.escalate", runAt, {}, {
      target: "leave-88",
      action: "LeaveRequest.escalate",
    });

    // Verify before T+3D it is not executed
    const tickBefore = await server.runner.tick("2026-10-01T10:00:00.000Z");
    expect(tickBefore).toBe(0);

    const recordBefore = await store.get("LeaveRequest", "leave-88");
    expect(recordBefore?.status).toBe("submitted");

    // 3. Tick at T+3D: executes transition to 'escalated'
    const tickDue = await server.runner.tick("2026-10-04T10:00:01.000Z");
    expect(tickDue).toBe(1);

    const recordAfter = await store.get("LeaveRequest", "leave-88");
    expect(recordAfter?.status).toBe("escalated");

    // 4. Tick again: already dispatched, executes 0
    const tickAgain = await server.runner.tick("2026-10-04T10:05:00.000Z");
    expect(tickAgain).toBe(0);
  });

  it("cancelling a timer prevents SchedulerRunner from executing it", async () => {
    const rawJson = readFileSync(
      resolve(process.cwd(), "examples/leave-request.kerangka.json"),
      "utf8"
    );
    const kir = JSON.parse(rawJson);
    const store = new MemoryStore();
    const scheduler = new MemoryScheduler();

    const server = new KerangkaServer(kir, {
      devActor: devActorFor(kir),
      store,
      scheduler,
      quiet: true,
    });

    await store.create("LeaveRequest", {
      id: "leave-99",
      employeeId: "emp-99",
      days: 1,
      status: "submitted",
      startDate: "2026-10-01",
      endDate: "2026-10-02",
      assignedApproverRole: "team-lead",
    });

    await scheduler.scheduleAt("LeaveRequest.escalate", "2026-10-04T10:00:00.000Z", {}, {
      target: "leave-99",
      action: "LeaveRequest.escalate",
    });

    // Cancel timer for leave-99
    await scheduler.cancelByTarget("leave-99", "LeaveRequest.escalate");

    // Tick when due
    const executed = await server.runner.tick("2026-10-04T10:00:01.000Z");
    expect(executed).toBe(0);

    const record = await store.get("LeaveRequest", "leave-99");
    expect(record?.status).toBe("submitted"); // still submitted, not escalated
  });
});

describe("polling in the background", () => {
  const due = async (scheduler: StoreScheduler) =>
    scheduler.scheduleAt("Offer.expire", new Date(0), {}, { target: "offer-1", action: "Offer.expire" });

  it("runs a due timer that a database holds", async () => {
    const kir = compile({
      kerangka: "0.1",
      app: "offers",
      entities: {
        Offer: {
          fields: { id: "string!", status: "string! = 'open'" },
          workflow: { field: "status", initial: "open", transitions: { expire: { from: "open", to: "expired" } } },
        },
      },
    } as never);
    const store = new SqliteStore({ kir });
    store.initSchema();
    await store.create("Offer", { id: "offer-1", status: "open" });
    const server = new KerangkaServer(kir, { store, quiet: true, runnerPollIntervalMs: 5 });
    await due(server.scheduler as StoreScheduler);
    server.runner.start();
    try {
      await vi.waitFor(async () => expect(await store.get("Offer", "offer-1")).toMatchObject({ status: "expired" }));
    } finally {
      server.runner.stop();
    }
  });

  it("does not run a job again while it still runs", async () => {
    const scheduler = new StoreScheduler(new MemoryStore());
    await due(scheduler);
    const started: string[] = [];
    let finish = () => {};
    const runner = new SchedulerRunner({
      scheduler,
      pollIntervalMs: 2,
      executeJob: (job: ScheduledJob) => {
        started.push(job.name);
        return new Promise<void>((resolve) => { finish = resolve; });
      },
    });
    runner.start();
    try {
      await vi.waitFor(() => expect(started).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(started).toHaveLength(1);
      finish();
      await vi.waitFor(async () => expect(await scheduler.getDueJobs()).toEqual([]));
    } finally {
      runner.stop();
    }
    expect(started).toHaveLength(1);
  });

  it("says once that the due jobs cannot be read", async () => {
    const scheduler = new MemoryScheduler();
    let asked = 0;
    scheduler.getDueJobs = async () => {
      asked += 1;
      throw new Error("no database");
    };
    const onPollError = vi.fn();
    const runner = new SchedulerRunner({ scheduler, pollIntervalMs: 2, executeJob: async () => {}, onPollError });
    runner.start();
    await vi.waitFor(() => expect(asked).toBeGreaterThan(3));
    runner.stop();
    expect(onPollError).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a store", () => new StoreScheduler(new MemoryStore())],
    ["memory", () => new MemoryScheduler()],
  ])("runs a job on one of several servers, and one that fails later again, from %s", async (_, make) => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00Z") });
    try {
      const scheduler = make();
      for (const name of ["a", "b", "broken"]) await scheduler.scheduleAt(name, "2025-12-31T00:00:00Z", {});
      const ran: string[] = [];
      const onError = vi.fn();
      const runners = [1, 2, 3].map(() => new SchedulerRunner({
        scheduler,
        executeJob: async (job) => {
          ran.push(job.name);
          if (job.name === "broken") throw new Error("no answer");
        },
        onError,
      }));
      const tick = async () => (await Promise.all(runners.map((runner) => runner.tick()))).reduce((a, b) => a + b);

      expect(await tick()).toBe(2);
      expect(ran.sort()).toEqual(["a", "b", "broken"]);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(await tick()).toBe(0);
      expect(ran).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1000);
      expect(await tick()).toBe(0);
      expect(ran.filter((name) => name === "broken")).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
