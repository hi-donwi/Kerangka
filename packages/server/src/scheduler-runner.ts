/**
 * Kerangka Scheduler Runner / Timer Dispatcher
 * Specification: PLAN.md §5.9 & §21
 * Status: Draft 0.2
 * License: Apache-2.0
 */

import { ScheduledJob, SchedulerPort, Worker } from "@kerangka/ports";

export interface SchedulerRunnerOptions {
  scheduler: SchedulerPort;
  /** `now` is the time of the tick. */
  executeJob: (job: ScheduledJob, now: Date) => Promise<void>;
  /** Called before the due jobs are read, to schedule what is not there yet. */
  plan?: (now: Date) => Promise<void>;
  pollIntervalMs?: number;
  /**
   * For how many milliseconds this runner holds the jobs it takes, 60,000 by default. A job has to
   * finish within it: after it, another server may run the job as well.
   */
  leaseMs?: number;
  /** A job failed. It is tried again, after a second at first and five minutes at most. */
  onError?: (err: unknown, job: ScheduledJob) => void;
  /** The due jobs could not be read. Called once for each time the scheduler stops answering. */
  onPollError?: (err: unknown) => void;
}

export class SchedulerRunner {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly pollIntervalMs: number;
  private readonly worker: Worker;

  constructor(private readonly options: SchedulerRunnerOptions) {
    this.pollIntervalMs = options.pollIntervalMs ?? 1000;
    this.worker = new Worker(options.leaseMs);
  }

  /**
   * Executes one tick: takes the due timers that no other server holds (ADR-0059), executes them,
   * and marks each dispatched. Returns number of executed jobs.
   */
  async tick(now?: Date | string): Promise<number> {
    const { scheduler, executeJob, onError, plan } = this.options;
    const at = new Date(now ?? Date.now());
    await plan?.(at);
    return this.worker.run<ScheduledJob>(
      {
        claim: (claim) => scheduler.claimDueJobs?.(claim, now) ?? scheduler.getDueJobs(now),
        done: async (id) => scheduler.markDispatched?.(id),
        release: async (id, owner, failure) => scheduler.releaseJob?.(id, owner, failure),
      },
      (job) => executeJob(job, at),
      (err, job) => onError?.(err, job)
    );
  }

  /**
   * Starts periodic polling in background.
   */
  start(): void {
    if (this.running) return;
    this.running = true;
    let polling = false;
    let failing = false;
    this.timer = setInterval(async () => {
      // A job is due until it is marked, so a second tick would run what the first still runs.
      if (polling) return;
      polling = true;
      try {
        await this.tick();
        failing = false;
      } catch (err) {
        if (!failing) this.options.onPollError?.(err);
        failing = true;
      } finally {
        polling = false;
      }
    }, this.pollIntervalMs);

    if (this.timer.unref) {
      this.timer.unref();
    }
  }

  /**
   * Stops periodic polling.
   */
  stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Returns true if the background polling loop is active.
   */
  isRunning(): boolean {
    return this.running;
  }
}
