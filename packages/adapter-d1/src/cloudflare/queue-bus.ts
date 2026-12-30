/**
 * Portable Cloudflare Queues adapter implementing Kerangka's BusPort, plus an
 * idempotent outbox-to-Queue dispatch helper that preserves events on send errors.
 * Uses structural bindings with zero Cloudflare SDK runtime dependency.
 * License: Apache-2.0
 */

import {
  Worker,
  type BusPort,
  type EventMetadata,
  type OutboxMessage,
  type StorePort,
  type WorkClaim,
} from "@kerangka/ports";

export interface QueueSendOptions {
  contentType?: "json" | "text" | "bytes" | "v8";
  delaySeconds?: number;
}

/** Structural subset of a Cloudflare `Queue` binding. */
export interface QueueLike<T = unknown> {
  send(message: T, options?: QueueSendOptions): Promise<void>;
}

export interface OutboxQueueMessage {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly eventType: string;
  readonly payload: unknown;
  readonly tenantId?: string;
  readonly createdAt?: string;
  readonly aggregateId?: string;
  readonly aggregateType?: string;
}

export interface QueueBusAdapterOptions {
  readonly queue: QueueLike<OutboxQueueMessage>;
  readonly defaultDelaySeconds?: number;
}

export interface QueueDispatchError {
  readonly id: string;
  readonly error: unknown;
}

export interface QueueDispatchResult {
  readonly dispatched: number;
  readonly failed: number;
  readonly skipped: number;
  readonly errors: readonly QueueDispatchError[];
}

export interface DispatchOutboxToQueueOptions {
  readonly store: StorePort;
  readonly queue: QueueLike<OutboxQueueMessage>;
  readonly leaseMs?: number;
  readonly limit?: number;
  readonly delaySeconds?: number;
  /**
   * Optional external registry of already-sent idempotency keys to guard replay duplicates. Leave it
   * out where `redriveUnreceived` is used: a redrive sends the same key again on purpose.
   */
  readonly sentKeys?: Set<string>;
  readonly onError?: (err: unknown, message: OutboxMessage) => void;
}

function toQueueMessage(message: OutboxMessage): OutboxQueueMessage {
  return {
    id: message.id,
    idempotencyKey: message.id,
    eventType: message.eventType,
    payload: message.payload,
    tenantId: message.tenantId,
    createdAt: message.createdAt,
    aggregateId: message.aggregateId,
    aggregateType: message.aggregateType,
  };
}

/**
 * Publish-only BusPort backed by a Cloudflare Queue binding.
 * Send failures propagate to the caller so upstream transactions/outbox retry can act on them.
 */
export class QueueBusAdapter implements BusPort {
  private readonly queue: QueueLike<OutboxQueueMessage>;
  private readonly defaultDelaySeconds?: number;

  constructor(options: QueueBusAdapterOptions) {
    this.queue = options.queue;
    this.defaultDelaySeconds = options.defaultDelaySeconds;
  }

  async publish(event: string, payload: unknown, metadata?: EventMetadata): Promise<void> {
    const id = metadata?.id ?? crypto.randomUUID();
    const message: OutboxQueueMessage = {
      id,
      idempotencyKey: id,
      eventType: event,
      payload,
      tenantId: metadata?.tenantId,
      createdAt: metadata?.timestamp ?? new Date().toISOString(),
    };
    const sendOptions: QueueSendOptions = { contentType: "json" };
    if (this.defaultDelaySeconds !== undefined) sendOptions.delaySeconds = this.defaultDelaySeconds;
    await this.queue.send(message, sendOptions);
  }

  subscribe(
    _event: string,
    _handler: (payload: unknown, metadata?: EventMetadata) => Promise<void> | void
  ): () => void {
    throw new Error("QueueBusAdapter is publish-only; consume messages via the Queue consumer handler.");
  }
}

/**
 * Claims pending outbox rows and dispatches them to a Queue binding with idempotency keys.
 * A failed Queue send releases the claim with failure metadata and returns the error so the
 * message stays pending for retry without being lost or marked dispatched.
 */
export async function dispatchOutboxToQueue(
  options: DispatchOutboxToQueueOptions
): Promise<QueueDispatchResult> {
  const { store, queue, limit = 100, delaySeconds, onError } = options;
  const worker = new Worker(options.leaseMs);
  const seen = new Set<string>();
  const errors: QueueDispatchError[] = [];
  let dispatched = 0;
  let failed = 0;
  let skipped = 0;

  const claimRows = async (claim: WorkClaim): Promise<OutboxMessage[]> => {
    return store.claimOutbox ? store.claimOutbox(claim, limit) : store.fetchPendingOutbox(limit);
  };

  const rows = await claimRows(worker.claim);
  const sendOptions: QueueSendOptions = { contentType: "json" };
  if (delaySeconds !== undefined) sendOptions.delaySeconds = delaySeconds;

  for (const row of rows) {
    if (row.dispatchedAt || seen.has(row.id) || options.sentKeys?.has(row.id)) {
      skipped += 1;
      await store.releaseOutbox?.(row.id, worker.claim.owner).catch(() => undefined);
      continue;
    }
    seen.add(row.id);

    const ok = await worker.attempt(
      {
        done: async (id) => {
          await store.markOutboxDispatched(id);
          options.sentKeys?.add(id);
        },
        release: async (id, owner, failure) => store.releaseOutbox?.(id, owner, failure),
      },
      row,
      async (msg) => {
        await queue.send(toQueueMessage(msg), sendOptions);
      },
      (err, msg) => {
        errors.push({ id: msg.id, error: err });
        onError?.(err, msg);
      }
    );

    if (ok) dispatched += 1;
    else failed += 1;
  }

  return { dispatched, failed, skipped, errors };
}
