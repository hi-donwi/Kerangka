/**
 * In-Memory Scheduler Adapter
 * Specification Version: 0.2
 * Status: Draft
 * License: Apache-2.0
 */

import { randomUUID } from "node:crypto";
import { nextCronRun } from "../cron-jobs.js";
import { ScheduledJob, SchedulerPort, ScheduleOptions } from "../scheduler.js";
import type { WorkClaim, WorkFailure } from "../shared-work.js";

export class MemoryScheduler implements SchedulerPort {
  private jobs: ScheduledJob[] = [];
  /** Who holds a job, and until when. */
  private readonly claims = new Map<string, { owner?: string; until: number }>();

  /**
   * Schedules a one-time job delayed by a specific number of seconds.
   */
  async scheduleDelayed(
    jobName: string,
    payload: unknown,
    delaySeconds: number,
    options?: ScheduleOptions
  ): Promise<string> {
    const runAt = new Date(Date.now() + delaySeconds * 1000).toISOString();
    return this.scheduleAt(jobName, runAt, payload, options);
  }

  /**
   * Schedules a one-time job to execute at a specific instant.
   */
  async scheduleAt(
    jobName: string,
    runAt: string | Date,
    payload: unknown,
    options?: ScheduleOptions
  ): Promise<string> {
    return this.add(jobName, payload, new Date(runAt), options);
  }

  /**
   * Schedules a recurring job based on a standard 5-part cron expression.
   */
  async scheduleCron(
    jobName: string,
    cronExpr: string,
    payload: unknown,
    options?: ScheduleOptions
  ): Promise<string> {
    const rule = { cronExpr, ...(options?.timezone === undefined ? {} : { timezone: options.timezone }) };
    return this.add(jobName, payload, nextCronRun(rule), options, rule);
  }

  private add(
    jobName: string,
    payload: unknown,
    runAt: Date,
    options: ScheduleOptions = {},
    rule: Pick<ScheduledJob, "cronExpr" | "timezone"> = {}
  ): string {
    const id = options.id ?? randomUUID();
    if (this.jobs.some((job) => job.id === id)) return id;
    this.jobs.push({
      id,
      name: jobName,
      payload,
      ...rule,
      runAt: runAt.toISOString(),
      target: options.target,
      action: options.action,
      ...(options.tenantId === undefined ? {} : { tenantId: options.tenantId }),
    });
    return id;
  }

  /**
   * Cancels a scheduled job by its unique identifier.
   */
  async cancel(jobId: string): Promise<void> {
    const job = this.jobs.find((j) => j.id === jobId);
    if (job) {
      job.dispatchedAt = new Date().toISOString();
    }
  }

  /**
   * Cancels pending scheduled jobs matching a target record ID and optional action.
   */
  async cancelByTarget(target: string, action?: string, tenantId?: string): Promise<number> {
    let count = 0;
    const nowIso = new Date().toISOString();

    for (const job of this.jobs) {
      if (!job.dispatchedAt && job.target === target) {
        if ((!action || job.action === action) && (tenantId === undefined || (job.tenantId ?? tenantId) === tenantId)) {
          job.dispatchedAt = nowIso;
          count++;
        }
      }
    }

    return count;
  }

  /**
   * Retrieves all jobs due for execution at or before the given instant.
   */
  async getDueJobs(now?: string | Date): Promise<ScheduledJob[]> {
    const nowMs = now ? (typeof now === "string" ? new Date(now).getTime() : now.getTime()) : Date.now();

    return this.jobs
      .filter((j) => {
        if (j.dispatchedAt) return false;
        if (j.runAt) {
          return new Date(j.runAt).getTime() <= nowMs;
        }
        return false;
      })
      .map((j) => structuredClone(j));
  }

  async claimDueJobs(claim: WorkClaim, now?: string | Date): Promise<ScheduledJob[]> {
    const start = Date.now();
    const free = (await this.getDueJobs(now)).filter((job) => (this.claims.get(job.id)?.until ?? 0) <= start);
    for (const { id } of free) this.claims.set(id, { owner: claim.owner, until: start + claim.leaseMs });
    return free;
  }

  async releaseJob(jobId: string, owner: string, failure?: WorkFailure): Promise<void> {
    if (this.claims.get(jobId)?.owner !== owner) return;
    this.claims.set(jobId, { until: Date.now() + (failure?.retryInMs ?? 0) });
    const job = this.jobs.find((j) => j.id === jobId);
    if (job && failure) job.attempts = (job.attempts ?? 0) + 1;
  }

  /**
   * Marks a scheduled job as dispatched. A cron job waits for its next time, unless it was cancelled.
   */
  async markDispatched(jobId: string): Promise<void> {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job || job.dispatchedAt) return;
    if (job.cronExpr === undefined) {
      job.dispatchedAt = new Date().toISOString();
      return;
    }
    job.runAt = nextCronRun(job, job.runAt).toISOString();
    delete job.attempts;
    this.claims.delete(jobId);
  }

  /**
   * Helper to inspect all jobs (useful for test assertions).
   */
  inspectJobs(): readonly ScheduledJob[] {
    return this.jobs;
  }

  /**
   * Clears all jobs.
   */
  clear(): void {
    this.jobs = [];
    this.claims.clear();
  }
}
