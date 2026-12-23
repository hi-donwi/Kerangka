/**
 * Work that several servers share, such as the events of an outbox and the timers that are due.
 * Specification: ADR-0059
 * License: Apache-2.0
 */

import { randomUUID } from "node:crypto";

/** Takes work out of a table that several servers read, so that one of them does it at a time. */
export interface WorkClaim {
  /** Who takes the work. It names one worker, so two in the same process have two names. */
  owner: string;
  /** For how many milliseconds. After that the work is free again, so none is lost with a server. */
  leaseMs: number;
}

/** Why work goes back undone, and when it may be taken again. */
export interface WorkFailure {
  error: string;
  retryInMs: number;
}

/** Where a worker gets its work from. A source that cannot claim hands the same work to everyone who asks. */
export interface WorkSource<T extends { id: string; attempts?: number }> {
  claim(claim: WorkClaim): Promise<T[]>;
  done(id: string): Promise<void>;
  /** Gives work back before its lease ends. With a failure the attempt is counted. */
  release(id: string, owner: string, failure?: WorkFailure): Promise<void>;
}

const LEASE_MS = 60_000;
const FIRST_RETRY_MS = 1000;
const LAST_RETRY_MS = 5 * 60_000;
const ERROR_LENGTH = 1000;

export class Worker {
  readonly claim: WorkClaim;

  constructor(leaseMs = LEASE_MS) {
    if (!Number.isFinite(leaseMs) || leaseMs <= 0) throw new Error("leaseMs must be a positive finite number.");
    this.claim = { owner: randomUUID(), leaseMs };
  }

  /**
   * Takes what is there and does it, one after the other. Returns how much was done.
   *
   * What fails goes back and is tried again, after a second at first and five minutes at most.
   */
  async run<T extends { id: string; attempts?: number }>(
    source: WorkSource<T>,
    perform: (work: T) => Promise<void>,
    onError: (err: unknown, work: T) => void
  ): Promise<number> {
    const claimedAt = performance.now();
    const taken = await source.claim(this.claim);
    let done = 0;
    for (const [index, work] of taken.entries()) {
      // The lease of everything taken began at once. What it might not cover goes back untouched.
      if (index > 0 && performance.now() - claimedAt > this.claim.leaseMs / 2) {
        for (const { id } of taken.slice(index)) await source.release(id, this.claim.owner);
        break;
      }
      if (await this.attempt(source, work, perform, onError)) done++;
    }
    return done;
  }

  /** Does one piece of work that this worker holds. Returns whether it was done. */
  async attempt<T extends { id: string; attempts?: number }>(
    source: Pick<WorkSource<T>, "done" | "release">,
    work: T,
    perform: (work: T) => Promise<void>,
    onError: (err: unknown, work: T) => void
  ): Promise<boolean> {
    try {
      await perform(work);
      await source.done(work.id);
      return true;
    } catch (err) {
      const failure = {
        error: (err instanceof Error ? err.message : String(err)).slice(0, ERROR_LENGTH),
        retryInMs: Math.min(FIRST_RETRY_MS * 2 ** (work.attempts ?? 0), LAST_RETRY_MS),
      };
      // When the store does not answer either, the work is free again once the lease is over.
      await source.release(work.id, this.claim.owner, failure).catch(() => undefined);
      onError(err, work);
      return false;
    }
  }
}
