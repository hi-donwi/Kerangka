/**
 * Kerangka Scheduler Port Contract
 * Specification Version: 0.2
 * Status: Draft
 * License: Apache-2.0
 */

import type { WorkClaim, WorkFailure } from "./shared-work.js";

export interface ScheduleOptions {
  /** An id that is taken keeps the job it has: scheduling it again adds nothing. */
  id?: string;
  target?: string;
  action?: string;
  tenantId?: string;
  /** The zone on whose clocks a cron expression is read. UTC by default. */
  timezone?: string;
}

export interface ScheduledJob {
  id: string;
  name: string;
  payload: unknown;
  cronExpr?: string;
  timezone?: string;
  /** An ISO 8601 instant in UTC. Of a cron job it is the next one. */
  runAt?: string;
  target?: string;
  action?: string;
  /** The tenant whose record `target` is. A key is unique within a tenant only. */
  tenantId?: string;
  dispatchedAt?: string;
  /** How often running it failed. */
  attempts?: number;
}

export interface SchedulerPort {
  /**
   * Schedules a one-time job delayed by a specific number of seconds.
   */
  scheduleDelayed(
    jobName: string,
    payload: unknown,
    delaySeconds: number,
    options?: ScheduleOptions
  ): Promise<string>;

  /**
   * Schedules a one-time job to execute at a specific instant (ISO string or Date).
   */
  scheduleAt(
    jobName: string,
    runAt: string | Date,
    payload: unknown,
    options?: ScheduleOptions
  ): Promise<string>;

  /**
   * Schedules a job for every time a standard 5-part cron expression comes round. Once a run of it
   * is marked dispatched, the job is due again at the next time after that. Times that pass while
   * nothing runs it, or while a run fails, are not made up for: it runs once.
   */
  scheduleCron(
    jobName: string,
    cronExpr: string,
    payload: unknown,
    options?: ScheduleOptions
  ): Promise<string>;

  /**
   * Cancels a scheduled job by its unique identifier.
   */
  cancel(jobId: string): Promise<void>;

  /**
   * Cancels pending scheduled jobs matching a target record ID and optional action. With a
   * tenant, the jobs of another tenant stay. Returns the count of cancelled jobs.
   */
  cancelByTarget?(target: string, action?: string, tenantId?: string): Promise<number>;

  /**
   * Retrieves all jobs due for execution at or before the given instant (defaults to now). It
   * reads them and takes none: a server that is to run them uses `claimDueJobs`.
   */
  getDueJobs(now?: string | Date): Promise<ScheduledJob[]>;

  /**
   * Takes due jobs that nobody holds, so that of several servers one runs each (ADR-0059). Without
   * it every server that polls runs every job.
   */
  claimDueJobs?(claim: WorkClaim, now?: string | Date): Promise<ScheduledJob[]>;

  /** Gives a job back, if the owner still holds it. With a failure the attempt is counted. */
  releaseJob?(jobId: string, owner: string, failure?: WorkFailure): Promise<void>;

  /**
   * Marks a scheduled job as dispatched / completed. A cron job waits for its next time.
   */
  markDispatched?(jobId: string): Promise<void>;
}
