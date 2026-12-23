/**
 * Kerangka Database Outbox Bus Adapter
 * Specification Version: 0.2
 * Status: Draft
 * License: Apache-2.0
 */

import { randomUUID } from "node:crypto";
import { BusPort, EventMetadata } from "./bus.js";
import { Worker, WorkSource } from "./shared-work.js";
import { OutboxMessage, StorePort } from "./store.js";

export type EventHandler = (payload: unknown, metadata?: EventMetadata) => Promise<void> | void;

export interface DatabaseOutboxBusOptions {
  store: StorePort;
  /**
   * If true (default), immediately delivers to in-process subscribers during publish
   * and marks the outbox message dispatched.
   * If false, messages remain in the outbox until pollAndDispatch() is called.
   */
  immediateDispatch?: boolean;
  /**
   * For how many milliseconds this bus holds the messages it takes, 60,000 by default. A handler
   * has to finish within it: after it, another server may deliver the message as well.
   */
  leaseMs?: number;
  /** Told about a message whose delivery failed. It stays in the outbox. Logs the error by default. */
  onError?: (err: unknown, message: OutboxMessage) => void;
}

/**
 * Delivers the events of an outbox to the subscribers in this process.
 *
 * Several servers may share one store. Each message goes to one of them (ADR-0059), so all of them
 * need the same subscriptions. A message is dispatched once every handler has succeeded. When one
 * fails, the message stays and all handlers get it again at a later poll: a handler has to take the
 * same event twice, which `metadata.id` tells.
 */
export class DatabaseOutboxBus implements BusPort {
  readonly store: StorePort;
  private readonly immediateDispatch: boolean;
  private readonly worker: Worker;
  private readonly source: WorkSource<OutboxMessage>;
  private readonly onError: (err: unknown, message: OutboxMessage) => void;
  private readonly handlers = new Map<string, Set<EventHandler>>();

  constructor(options: DatabaseOutboxBusOptions) {
    this.store = options.store;
    this.immediateDispatch = options.immediateDispatch ?? true;
    this.worker = new Worker(options.leaseMs);
    this.source = this.messages(100);
    this.onError = options.onError ??
      ((err, message) => console.error(`Error in event handler for "${message.eventType}":`, err));
  }

  /**
   * Publishes an event by persisting it to the outbox table.
   * If immediateDispatch is enabled, dispatches to matching in-process subscribers. An event that a
   * handler fails on is published all the same, and `pollAndDispatch` delivers it again. One that is
   * published in a transaction of the store is delivered once that is committed, or never.
   */
  async publish(event: string, payload: unknown, metadata?: EventMetadata): Promise<void> {
    const id = metadata?.id ?? randomUUID();
    const createdAt = metadata?.timestamp ?? new Date().toISOString();

    const message: OutboxMessage = {
      id,
      eventType: event,
      payload,
      tenantId: metadata?.tenantId,
      createdAt,
    };

    if (!this.immediateDispatch) return this.store.enqueueOutbox(message);

    await this.store.enqueueOutbox(message, this.worker.claim);
    const deliver = async () => {
      await this.worker.attempt(this.source, message, () => this.dispatchToHandlers(event, payload, metadata), this.onError);
    };
    await (this.store.afterCommit ? this.store.afterCommit(deliver) : deliver());
  }

  /**
   * Subscribes a handler to a specific event or wildcard pattern (e.g. "billing:*", "*").
   */
  subscribe(event: string, handler: EventHandler): () => void {
    if (!this.handlers.has(event)) {
      this.handlers.set(event, new Set());
    }
    this.handlers.get(event)!.add(handler);

    return () => {
      const set = this.handlers.get(event);
      if (set) {
        set.delete(handler);
        if (set.size === 0) {
          this.handlers.delete(event);
        }
      }
    };
  }

  /**
   * Takes pending messages from the store, dispatches them to matching handlers, and marks them as
   * dispatched. A message another server holds is left to it.
   * Returns the count of dispatched messages.
   */
  async pollAndDispatch(limit = 100): Promise<number> {
    return this.worker.run(
      this.messages(limit),
      (msg) => this.dispatchToHandlers(msg.eventType, msg.payload, {
        id: msg.id,
        timestamp: msg.createdAt,
        tenantId: msg.tenantId,
        source: msg.eventType,
      }),
      this.onError
    );
  }

  private messages(limit: number): WorkSource<OutboxMessage> {
    const { store } = this;
    return {
      claim: (claim) => store.claimOutbox?.(claim, limit) ?? store.fetchPendingOutbox(limit),
      done: (id) => store.markOutboxDispatched(id),
      release: async (id, owner, failure) => store.releaseOutbox?.(id, owner, failure),
    };
  }

  /**
   * Starts periodic polling in the background.
   * Returns a cleanup function to stop the poller.
   */
  startPolling(intervalMs = 1000, limit = 100): () => void {
    let polling = false;
    const timer = setInterval(async () => {
      // A poll that takes longer than the interval would have others pile up behind it.
      if (polling) return;
      polling = true;
      try {
        await this.pollAndDispatch(limit);
      } catch (err) {
        // Suppress or log background polling errors
        console.error("DatabaseOutboxBus polling error:", err);
      } finally {
        polling = false;
      }
    }, intervalMs);

    return () => {
      clearInterval(timer);
    };
  }

  /** Calls every matching handler, and fails once all have settled when one of them did. */
  private async dispatchToHandlers(
    event: string,
    payload: unknown,
    metadata?: EventMetadata
  ): Promise<void> {
    const matching = [...this.handlers].filter(([pattern]) => this.matchesTopic(pattern, event));
    const results = await Promise.allSettled(
      matching.flatMap(([, handlers]) => [...handlers].map(async (handler) => handler(payload, metadata)))
    );
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []));
    if (errors.length > 1) throw new AggregateError(errors, errors.map(String).join("; "));
    if (errors.length === 1) throw errors[0];
  }

  private matchesTopic(pattern: string, event: string): boolean {
    if (pattern === "*" || pattern === event) {
      return true;
    }

    if (pattern.includes("*")) {
      const regexStr = "^" + pattern.split("*").map((s) => s.replace(/[-[\]{}()+?.,\\^$|#\s]/g, "\\$&")).join(".*") + "$";
      return new RegExp(regexStr).test(event);
    }

    return false;
  }
}
