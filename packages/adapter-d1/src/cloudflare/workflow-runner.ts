/**
 * The Cron Trigger side of the SchedulerPort: takes the due jobs and starts one Workflows
 * instance for each run. The instance id comes from the job and its due time, so a run that is
 * handed out again after a crash finds its instance instead of starting a second one.
 *
 * That holds while Workflows retains the instance. An effect inside the workflow still needs its
 * own receipt (`applyOnce`), because steps are retried and retention ends.
 * License: Apache-2.0
 */

import { Worker, type ScheduledJob, type SchedulerPort } from "@kerangka/ports";

export interface ScheduledRunParams {
  readonly jobId: string;
  readonly name: string;
  readonly payload: unknown;
  readonly runAt?: string;
  readonly target?: string;
  readonly action?: string;
  readonly tenantId?: string;
}

/** Structural subset of a Cloudflare `Workflow` binding. */
export interface WorkflowLike {
  create(options: { id: string; params: ScheduledRunParams }): Promise<unknown>;
  /** Rejects when there is no instance with that id. */
  get(id: string): Promise<unknown>;
}

/** A scheduler that can hand a job to one owner, which `StoreScheduler` over `D1Store` can. */
export type ClaimingScheduler = SchedulerPort & Required<Pick<SchedulerPort, "claimDueJobs" | "releaseJob" | "markDispatched">>;

export interface DispatchDueJobsOptions {
  readonly scheduler: ClaimingScheduler;
  readonly workflow: WorkflowLike;
  /** The instant jobs are due at, usually the `scheduledTime` of the Cron Trigger. */
  readonly now?: Date;
  readonly leaseMs?: number;
  readonly onError?: (err: unknown, job: ScheduledJob) => void;
}

export interface DispatchDueJobsResult {
  started: number;
  alreadyStarted: number;
  failed: number;
}

/** A valid instance id (at most 100 characters of letters, digits, `-` and `_`) for one run. */
export async function workflowInstanceId(job: Pick<ScheduledJob, "id" | "runAt">): Promise<string> {
  const bytes = new TextEncoder().encode(`${job.id}\n${job.runAt ?? ""}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return `run-${[...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function runParams(job: ScheduledJob): ScheduledRunParams {
  const { id: jobId, name, payload, runAt, target, action, tenantId } = job;
  return { jobId, name, payload, runAt, target, action, tenantId };
}

/** Creates the instance, or reports that an earlier attempt already did. */
async function startOnce(workflow: WorkflowLike, job: ScheduledJob): Promise<"started" | "alreadyStarted"> {
  const id = await workflowInstanceId(job);
  try {
    await workflow.create({ id, params: runParams(job) });
    return "started";
  } catch (err) {
    const exists = await workflow.get(id).then(() => true, () => false);
    if (!exists) throw err;
    return "alreadyStarted";
  }
}

/** Starts the due jobs. A job is marked dispatched only once its instance is there. */
export async function dispatchDueJobs(options: DispatchDueJobsOptions): Promise<DispatchDueJobsResult> {
  const { scheduler, workflow, now, onError } = options;
  const result: DispatchDueJobsResult = { started: 0, alreadyStarted: 0, failed: 0 };
  await new Worker(options.leaseMs).run<ScheduledJob>(
    {
      claim: (claim) => scheduler.claimDueJobs(claim, now),
      done: (id) => scheduler.markDispatched(id),
      release: (id, owner, failure) => scheduler.releaseJob(id, owner, failure),
    },
    async (job) => {
      const outcome = await startOnce(workflow, job);
      result[outcome] += 1;
    },
    (err, job) => {
      result.failed += 1;
      onError?.(err, job);
    }
  );
  return result;
}
