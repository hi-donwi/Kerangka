/**
 * StoreScheduler Adapter
 * Backed by StorePort's Database Timer Table (_timers)
 * Specification: ADR-0015 / PLAN.md §8.1 & §21
 * Status: Draft 0.2
 * License: Apache-2.0
 */

import { randomUUID } from "node:crypto";
import { nextCronRun } from "./cron-jobs.js";
import { ScheduledJob, SchedulerPort, ScheduleOptions } from "./scheduler.js";
import type { WorkClaim, WorkFailure } from "./shared-work.js";
import { StorePort, TimerEntry } from "./store.js";

export class StoreScheduler implements SchedulerPort {
  /** The cron jobs that were handed out, by id. A timer cannot be read by its id. */
  private readonly recurring = new Map<string, ScheduledJob>();

  constructor(readonly store: StorePort) {}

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
    return this.enqueue(jobName, new Date(runAt), payload, options);
  }

  /**
   * Schedules a recurring job based on a standard 5-part cron expression. It is one timer, which
   * goes off again each time it was dispatched, until it is cancelled.
   */
  async scheduleCron(
    jobName: string,
    cronExpr: string,
    payload: unknown,
    options?: ScheduleOptions
  ): Promise<string> {
    if (!this.store.rescheduleTimer) throw new Error("This store cannot let a timer go off again, so it holds no cron job.");
    const rule = { cronExpr, timezone: options?.timezone };
    return this.enqueue(jobName, nextCronRun(rule), payload, options, rule);
  }

  private async enqueue(
    jobName: string,
    runAt: Date,
    payload: unknown,
    options: ScheduleOptions = {},
    rule: Pick<ScheduledJob, "cronExpr" | "timezone"> = {}
  ): Promise<string> {
    const { id = randomUUID(), target = jobName, action, tenantId } = options;
    const triggerAt = runAt.toISOString();
    await this.store.enqueueTimer({ id, target, triggerAt, payload: { jobName, action, tenantId, ...rule, payload } });
    return id;
  }

  /**
   * Cancels a scheduled job by marking it dispatched.
   */
  async cancel(jobId: string): Promise<void> {
    await this.store.markTimerDispatched(jobId);
  }

  /**
   * Cancels pending scheduled jobs matching a target record ID and optional action.
   */
  async cancelByTarget(target: string, action?: string, tenantId?: string): Promise<number> {
    // Every pending timer up to 10 years ahead. One left out would still go off.
    const futureDate = new Date(Date.now() + 10 * 365 * 24 * 3600 * 1000);
    const timers = await this.store.fetchDueTimers(futureDate, Number.MAX_SAFE_INTEGER);
    let count = 0;

    for (const timer of timers) {
      if (timer.target === target) {
        const p = timer.payload as Record<string, unknown> | undefined;
        if ((!action || p?.action === action) && (tenantId === undefined || (p?.tenantId ?? tenantId) === tenantId)) {
          await this.store.markTimerDispatched(timer.id);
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
    return this.jobsOf(await this.store.fetchDueTimers(now));
  }

  /** Takes due jobs that no other server holds. A store that cannot claim hands out every due job. */
  async claimDueJobs(claim: WorkClaim, now?: string | Date): Promise<ScheduledJob[]> {
    if (!this.store.claimDueTimers) return this.getDueJobs(now);
    return this.jobsOf(await this.store.claimDueTimers(claim, now));
  }

  private jobsOf(timers: TimerEntry[]): ScheduledJob[] {
    const jobs = timers.map(jobOf);
    for (const job of jobs) if (job.cronExpr !== undefined) this.recurring.set(job.id, job);
    return jobs;
  }

  async releaseJob(jobId: string, owner: string, failure?: WorkFailure): Promise<void> {
    await this.store.releaseTimer?.(jobId, owner, failure);
  }

  /**
   * Marks a scheduled job as dispatched. A cron job waits for its next time, unless it was cancelled.
   */
  async markDispatched(jobId: string): Promise<void> {
    const job = this.recurring.get(jobId);
    if (!job) return this.store.markTimerDispatched(jobId);
    await this.store.rescheduleTimer?.(jobId, nextCronRun(job, job.runAt).toISOString());
    this.recurring.delete(jobId);
  }
}

function jobOf(entry: TimerEntry): ScheduledJob {
  const p = entry.payload as Record<string, unknown> | undefined;
  return {
    id: entry.id,
    name: (p?.jobName as string) ?? entry.target,
    target: entry.target,
    action: p?.action as string | undefined,
    ...(p?.tenantId === undefined ? {} : { tenantId: p.tenantId as string }),
    payload: p?.payload !== undefined ? p.payload : entry.payload,
    runAt: entry.triggerAt,
    cronExpr: p?.cronExpr as string | undefined,
    ...(p?.timezone === undefined ? {} : { timezone: p.timezone as string }),
    dispatchedAt: entry.dispatchedAt,
    ...(entry.attempts ? { attempts: entry.attempts } : {}),
  };
}
