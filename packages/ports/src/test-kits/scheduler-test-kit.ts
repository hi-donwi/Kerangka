/**
 * Reusable SchedulerPort Certification Test Kit
 * Specification Version: 0.2
 * Status: Draft
 * License: Apache-2.0
 */

import { describe, expect, it } from "vitest";
import { SchedulerPort } from "../scheduler.js";

export function createSchedulerTestKit(
  adapterName: string,
  factory: () => Promise<SchedulerPort> | SchedulerPort
): void {
  describe(`SchedulerPort Certification Test Kit: ${adapterName}`, () => {
    it("schedules delayed jobs and generates unique job identifiers", async () => {
      const scheduler = await factory();
      const jobId = await scheduler.scheduleDelayed("remindUser", { userId: "user-1" }, 60);

      expect(jobId).toBeDefined();
      expect(typeof jobId).toBe("string");
    });

    it("schedules jobs at specific instants and retrieves due jobs", async () => {
      const scheduler = await factory();
      const pastTime = new Date(Date.now() - 5000).toISOString();
      const futureTime = new Date(Date.now() + 60000).toISOString();

      const dueId = await scheduler.scheduleAt("pastJob", pastTime, { item: "due" }, { target: "rec-1" });
      const futureId = await scheduler.scheduleAt("futureJob", futureTime, { item: "future" }, { target: "rec-2" });

      expect(dueId).toBeDefined();
      expect(futureId).toBeDefined();

      const dueJobs = await scheduler.getDueJobs();
      expect(dueJobs.some((j) => j.id === dueId)).toBe(true);
      expect(dueJobs.some((j) => j.id === futureId)).toBe(false);
    });

    it("schedules recurring jobs with standard cron expressions", async () => {
      const scheduler = await factory();
      const jobId = await scheduler.scheduleCron("dailyReport", "0 0 * * *", { reportType: "sales" });

      expect(jobId).toBeDefined();
      expect(typeof jobId).toBe("string");
    });

    it("marks jobs dispatched cleanly", async () => {
      const scheduler = await factory();
      const pastTime = new Date(Date.now() - 1000).toISOString();
      const jobId = await scheduler.scheduleAt("dispatchMe", pastTime, {});

      const beforeDispatch = await scheduler.getDueJobs();
      expect(beforeDispatch.some((j) => j.id === jobId)).toBe(true);

      if (scheduler.markDispatched) {
        await scheduler.markDispatched(jobId);
        const afterDispatch = await scheduler.getDueJobs();
        expect(afterDispatch.some((j) => j.id === jobId)).toBe(false);
      }
    });

    it("gives each due job to one owner, and again once it is released (ADR-0059)", async () => {
      const scheduler = await factory();
      if (!scheduler.claimDueJobs || !scheduler.releaseJob) return;
      const past = new Date(Date.now() - 1000).toISOString();
      const ids = [await scheduler.scheduleAt("a", past, {}), await scheduler.scheduleAt("b", past, {})];
      const claim = async (owner: string) =>
        (await scheduler.claimDueJobs!({ owner, leaseMs: 60_000 })).filter((job) => ids.includes(job.id));

      const taken = await Promise.all([claim("one"), claim("two"), claim("three")]);
      expect(taken.flat().map((job) => job.id).sort()).toEqual([...ids].sort());
      const owner = ["one", "two", "three"][taken.findIndex((jobs) => jobs.some((job) => job.id === ids[0]))]!;

      await scheduler.releaseJob(ids[0]!, "someone else", { error: "x", retryInMs: 0 });
      expect(await claim("four")).toEqual([]);
      await scheduler.releaseJob(ids[0]!, owner, { error: "no answer", retryInMs: 0 });
      expect(await claim("four")).toMatchObject([{ id: ids[0], attempts: 1 }]);
    });

    it("cancels scheduled jobs by ID", async () => {
      const scheduler = await factory();
      const pastTime = new Date(Date.now() - 1000).toISOString();
      const jobId = await scheduler.scheduleAt("cancelMe", pastTime, {});

      await expect(scheduler.cancel(jobId)).resolves.not.toThrow();

      const dueJobs = await scheduler.getDueJobs();
      expect(dueJobs.some((j) => j.id === jobId)).toBe(false);
    });

    it("cancels scheduled jobs by target record ID", async () => {
      const scheduler = await factory();
      if (!scheduler.cancelByTarget) return;

      const pastTime = new Date(Date.now() - 1000).toISOString();
      const targetId = `target-${Date.now()}`;

      await scheduler.scheduleAt("job1", pastTime, {}, { target: targetId, action: "Order.cancel" });
      await scheduler.scheduleAt("job2", pastTime, {}, { target: targetId, action: "Order.escalate" });

      const cancelledCount = await scheduler.cancelByTarget(targetId, "Order.cancel");
      expect(cancelledCount).toBe(1);

      const dueJobs = await scheduler.getDueJobs();
      expect(dueJobs.some((j) => j.target === targetId && j.action === "Order.cancel")).toBe(false);
    });

    it("keeps the tenant of a job, and cancels within it", async () => {
      const scheduler = await factory();
      const pastTime = new Date(Date.now() - 1000).toISOString();
      const target = `shared-${Date.now()}`;
      for (const tenantId of ["tenant-a", "tenant-b"]) {
        await scheduler.scheduleAt("job", pastTime, {}, { target, action: "Order.cancel", tenantId });
      }
      const tenants = async () =>
        (await scheduler.getDueJobs()).filter((job) => job.target === target).map((job) => job.tenantId).sort();
      expect(await tenants()).toEqual(["tenant-a", "tenant-b"]);

      if (!scheduler.cancelByTarget) return;
      expect(await scheduler.cancelByTarget(target, "Order.cancel", "tenant-a")).toBe(1);
      expect(await tenants()).toEqual(["tenant-b"]);
    });
  });
}
