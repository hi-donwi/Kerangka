/**
 * Consumer side of the outbox on Cloudflare Queues. Every message is acknowledged or retried by
 * itself: a batch handler that returns acknowledges whatever it did not retry.
 * License: Apache-2.0
 */

import type { StorePort } from "@kerangka/ports";
import type { D1Store } from "../store.js";
import type { OutboxQueueMessage } from "./queue-bus.js";
import { applyOnce } from "./receipts.js";

/** Structural subset of a Cloudflare `Message`. */
export interface QueueMessageLike {
  readonly body: unknown;
  readonly attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

/** Structural subset of a Cloudflare `MessageBatch`. */
export interface QueueBatchLike {
  readonly messages: readonly QueueMessageLike[];
}

export interface ConsumeQueueBatchOptions {
  readonly store: D1Store;
  /** Names this consumer in the receipts. Two consumers of one event each need their own name. */
  readonly consumer: string;
  /** Writes through `tx`, so the effect and the receipt are stored together. */
  readonly handle: (message: OutboxQueueMessage, tx: StorePort) => Promise<void>;
  readonly onError?: (err: unknown, body: unknown) => void;
}

export interface QueueConsumeResult {
  applied: number;
  duplicates: number;
  failed: number;
}

const MAX_RETRY_DELAY_SECONDS = 300;

function parseQueueMessage(body: unknown): OutboxQueueMessage {
  const message = body as Partial<OutboxQueueMessage> | null;
  if (typeof message?.id !== "string" || !message.id || typeof message.eventType !== "string" || !message.eventType) {
    throw new Error("Queue message needs a string 'id' and 'eventType'.");
  }
  return message as OutboxQueueMessage;
}

/**
 * Applies each message once. A failed or malformed message is retried with a growing delay, so
 * the queue's dead-letter configuration can take it out after its last attempt.
 */
export async function consumeQueueBatch(
  batch: QueueBatchLike,
  options: ConsumeQueueBatchOptions
): Promise<QueueConsumeResult> {
  const result: QueueConsumeResult = { applied: 0, duplicates: 0, failed: 0 };
  for (const message of batch.messages) {
    try {
      const body = parseQueueMessage(message.body);
      const outcome = await applyOnce(options.store, options.consumer, body.id, (tx) => options.handle(body, tx));
      message.ack();
      if (outcome === "applied") result.applied += 1;
      else result.duplicates += 1;
    } catch (err) {
      message.retry({ delaySeconds: Math.min(2 ** Math.max(message.attempts - 1, 0), MAX_RETRY_DELAY_SECONDS) });
      result.failed += 1;
      options.onError?.(err, message.body);
    }
  }
  return result;
}
