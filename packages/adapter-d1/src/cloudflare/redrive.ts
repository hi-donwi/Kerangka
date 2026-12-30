/**
 * Recovery from D1 of events that a queue accepted and no consumer finished, for example because
 * the message expired or went to a dead-letter queue. "The queue took it" is not "it was done".
 * License: Apache-2.0
 */

import type { D1Store } from "../store.js";

export interface UnreceivedEventsQuery {
  /** The consumer whose receipt says an event was done. */
  readonly consumer: string;
  /** The events that this consumer handles. Others have no receipt of it and stay as they are. */
  readonly eventTypes: readonly string[];
  /**
   * When this consumer began to write receipts. Older events have none although they may be done,
   * so they are never sent again.
   */
  readonly dispatchedAfter: Date;
  /** Only events handed to the queue before this instant, so those still in flight are left alone. */
  readonly dispatchedBefore: Date;
  /** After this many redrives (counted per event) it is isolated: reported and not sent again. */
  readonly maxRedrives?: number;
  readonly limit?: number;
}

const MAX_REDRIVES = 5;

function unreceived(query: UnreceivedEventsQuery, redrives: "<" | ">="): { sql: string; params: unknown[] } {
  if (!query.consumer || query.eventTypes.length === 0) {
    throw new Error("A redrive query needs a consumer and at least one event type.");
  }
  const types = query.eventTypes.map(() => "?").join(", ");
  return {
    sql: `SELECT o.id FROM "_outbox" o
      WHERE o.dispatched_at > ? AND o.dispatched_at <= ? AND o.event_type IN (${types}) AND o.redrives ${redrives} ?
        AND NOT EXISTS (SELECT 1 FROM "_receipts" r WHERE r.consumer = ? AND r.message_id = o.id)
      ORDER BY o.dispatched_at ASC LIMIT ?`,
    params: [
      query.dispatchedAfter.toISOString(),
      query.dispatchedBefore.toISOString(),
      ...query.eventTypes,
      query.maxRedrives ?? MAX_REDRIVES,
      query.consumer,
      query.limit ?? 100,
    ],
  };
}

/** Makes unfinished events pending again, with the same id, and returns their ids. */
export async function redriveUnreceived(store: D1Store, query: UnreceivedEventsQuery): Promise<string[]> {
  const select = unreceived(query, "<");
  await store.ensureInternal();
  const result = await store.d1
    .prepare(
      `UPDATE "_outbox" SET dispatched_at = NULL, claimed_by = NULL, claimed_until = NULL, redrives = redrives + 1
       WHERE id IN (${select.sql}) RETURNING id`
    )
    .bind(...select.params)
    .all<{ id: string }>();
  return result.results.map((row) => row.id);
}

/** The unfinished events that used up their redrives, for an operator to look at. */
export async function findIsolatedEvents(store: D1Store, query: UnreceivedEventsQuery): Promise<string[]> {
  const select = unreceived(query, ">=");
  await store.ensureInternal();
  const result = await store.d1.prepare(select.sql).bind(...select.params).all<{ id: string }>();
  return result.results.map((row) => row.id);
}
