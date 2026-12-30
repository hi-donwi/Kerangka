/**
 * Consumer receipts: what makes an effect in D1 happen once for a message that arrives twice.
 * The receipt is written in the same batch as the effect, so both are stored or neither is.
 * License: Apache-2.0
 */

import type { StorePort } from "@kerangka/ports";
import { statement } from "../statements.js";
import type { D1Store } from "../store.js";

export type ReceiptOutcome = "applied" | "duplicate";

export async function hasReceipt(store: D1Store, consumer: string, messageId: string): Promise<boolean> {
  await store.ensureInternal();
  const row = await store.d1
    .prepare(`SELECT 1 AS found FROM "_receipts" WHERE consumer = ? AND message_id = ?`)
    .bind(consumer, messageId)
    .first();
  return row !== null;
}

/**
 * Runs `effect` once per consumer and message. The effect has to write through the transaction
 * store it is handed: a write made elsewhere, or a call to another service, is not undone.
 */
export async function applyOnce(
  store: D1Store,
  consumer: string,
  messageId: string,
  effect: (tx: StorePort) => Promise<void>
): Promise<ReceiptOutcome> {
  if (!consumer || !messageId) throw new Error("applyOnce needs a consumer name and a message id.");
  if (await hasReceipt(store, consumer, messageId)) return "duplicate";
  try {
    await store.transaction(async (tx) => {
      await (tx as D1Store).stage(
        statement(
          `INSERT INTO "_receipts" (consumer, message_id, applied_at) VALUES (?, ?, ?)`,
          consumer,
          messageId,
          new Date().toISOString()
        )
      );
      await effect(tx);
    });
  } catch (err) {
    // Another delivery of the same message may have committed first, and its receipt refused this batch.
    if (await hasReceipt(store, consumer, messageId)) return "duplicate";
    throw err;
  }
  return "applied";
}
