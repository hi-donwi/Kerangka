/**
 * Acceptance U37: a Worker stops between the D1 commit, the queue send, the consumer's receipt,
 * the workflow creation and the confirmation. Each stop is made by failing the call that would
 * have recorded the step, over SQLite-backed D1 and in-memory Queue and Workflows stand-ins.
 */

import { StoreScheduler, type StorePort } from "@kerangka/ports";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyOnce,
  consumeQueueBatch,
  D1Store,
  dispatchDueJobs,
  dispatchOutboxToQueue,
  findIsolatedEvents,
  redriveUnreceived,
  workflowInstanceId,
  type OutboxQueueMessage,
} from "../src/index.js";
import { delivery, fakeWorkflow } from "./fake-cloudflare.js";
import { FakeD1Database } from "./fake-d1.js";

const START = new Date("2026-12-30T00:00:00.000Z").getTime();
const later = (milliseconds: number) => vi.setSystemTime(Date.now() + milliseconds);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
});
afterEach(() => vi.useRealTimers());

function setup() {
  const store = new D1Store({ d1: new FakeD1Database() });
  const sent: OutboxQueueMessage[] = [];
  const queue = { send: async (message: OutboxQueueMessage) => void sent.push(structuredClone(message)) };
  return { store, queue, sent };
}

/** The business command: an order and its event in one transaction. */
async function placeOrder(store: D1Store, eventId: string): Promise<void> {
  await store.transaction(async (tx) => {
    await tx.create("Order", { id: `order-${eventId}` });
    await tx.enqueueOutbox({ id: eventId, eventType: "order.placed", payload: { eventId }, createdAt: new Date().toISOString() });
  });
}

/** The consumer's effect: one card, and the durable intent to start its workflow. */
async function followUp(message: OutboxQueueMessage, tx: StorePort): Promise<void> {
  await tx.create("Card", { id: crypto.randomUUID(), event: message.id });
  await new StoreScheduler(tx).scheduleAt("followUp", new Date(), message.payload, { id: message.id });
}

async function consume(store: D1Store, body: unknown, handle = followUp) {
  const message = delivery(body);
  const result = await consumeQueueBatch({ messages: [message] }, { store, consumer: "cards", handle });
  return { result, message };
}

const cards = async (store: D1Store) => (await store.find("Card")).total;

/** A store whose Worker is gone before it can record what it did. */
function stopped<T extends object>(target: T, methods: readonly string[]): T {
  const dead = async () => {
    throw new Error("worker stopped");
  };
  return Object.create(target, Object.fromEntries(methods.map((name) => [name, { value: dead }]))) as T;
}

const redrive = (maxRedrives?: number) => ({
  consumer: "cards",
  eventTypes: ["order.placed"],
  dispatchedAfter: new Date(START - 1),
  dispatchedBefore: new Date(Date.now() - 60_000),
  maxRedrives,
});

describe("U37: stops between D1, Queues and Workflows", () => {
  it("keeps an event whose Worker stopped after the commit, before the send", async () => {
    const { store, queue, sent } = setup();
    await placeOrder(store, "evt-1");
    // Nothing was sent. A later Cron run finds the row.
    expect((await dispatchOutboxToQueue({ store, queue })).dispatched).toBe(1);
    expect(sent.map((message) => message.id)).toEqual(["evt-1"]);
  });

  it("sends again after a stop between the send and its record, with one effect", async () => {
    const { store, queue, sent } = setup();
    await placeOrder(store, "evt-1");
    await dispatchOutboxToQueue({ store: stopped(store, ["markOutboxDispatched", "releaseOutbox"]), queue });
    expect(sent).toHaveLength(1);
    expect((await dispatchOutboxToQueue({ store, queue })).dispatched).toBe(0);
    later(61_000);
    expect((await dispatchOutboxToQueue({ store, queue })).dispatched).toBe(1);
    expect(sent).toHaveLength(2);
    for (const message of sent) await consume(store, message);
    expect(await cards(store)).toBe(1);
  });

  it("applies once when the consumer stops between its commit and the ack", async () => {
    const { store, queue, sent } = setup();
    await placeOrder(store, "evt-1");
    await dispatchOutboxToQueue({ store, queue });
    await consume(store, sent[0]);
    const again = await consume(store, sent[0]);
    expect(again.result).toEqual({ applied: 0, duplicates: 1, failed: 0 });
    expect(again.message.acked).toBe(true);
    expect(await cards(store)).toBe(1);
  });

  it("leaves no part of an effect behind, and retries with a delay", async () => {
    const { store } = setup();
    const body = { id: "evt-1", eventType: "order.placed", payload: {} };
    const failed = await consume(store, body, async (message, tx) => {
      await followUp(message, tx);
      throw new Error("worker stopped");
    });
    expect(failed.result).toEqual({ applied: 0, duplicates: 0, failed: 1 });
    expect(failed.message).toMatchObject({ acked: false, retriedAfter: 1 });
    expect(await cards(store)).toBe(0);
    expect(await store.fetchDueTimers()).toEqual([]);
    expect((await consume(store, body)).result.applied).toBe(1);
    expect(await cards(store)).toBe(1);
  });

  it("applies once when two deliveries of one message run at the same time", async () => {
    const { store } = setup();
    const body = { id: "evt-1", eventType: "order.placed", payload: {} };
    const both = await Promise.all([consume(store, body), consume(store, body)]);
    expect(both.map((each) => each.result.applied).sort()).toEqual([0, 1]);
    expect(both.every((each) => each.message.acked)).toBe(true);
    expect(await cards(store)).toBe(1);
  });

  it("creates nothing twice when messages arrive in reverse order and again", async () => {
    const { store, queue, sent } = setup();
    await placeOrder(store, "evt-1");
    later(1000);
    await placeOrder(store, "evt-2");
    await dispatchOutboxToQueue({ store, queue });
    for (const message of [sent[1], sent[0], sent[1], sent[0]]) await consume(store, message);
    expect(await cards(store)).toBe(2);
  });

  it("starts one workflow instance after a stop between its creation and the confirmation", async () => {
    const { store } = setup();
    const { workflow, instances } = fakeWorkflow();
    await consume(store, { id: "evt-1", eventType: "order.placed", payload: {} });
    const dying = new StoreScheduler(stopped(store, ["markTimerDispatched", "releaseTimer"]));
    expect(await dispatchDueJobs({ scheduler: dying, workflow })).toMatchObject({ started: 1, failed: 1 });
    later(61_000);
    const scheduler = new StoreScheduler(store);
    expect(await dispatchDueJobs({ scheduler, workflow })).toEqual({ started: 0, alreadyStarted: 1, failed: 0 });
    expect(instances.size).toBe(1);
    expect(await store.fetchDueTimers()).toEqual([]);
  });

  it("keeps the job when the workflow cannot be created", async () => {
    const { store } = setup();
    const { workflow, instances } = fakeWorkflow();
    const scheduler = new StoreScheduler(store);
    await scheduler.scheduleAt("followUp", new Date(), {}, { id: "job-1" });
    const down = { ...workflow, create: async () => Promise.reject(new Error("unavailable")) };
    expect(await dispatchDueJobs({ scheduler, workflow: down })).toMatchObject({ started: 0, failed: 1 });
    later(1001);
    expect(await dispatchDueJobs({ scheduler, workflow })).toMatchObject({ started: 1 });
    expect(instances.size).toBe(1);
  });

  it("applies a replayed workflow step once", async () => {
    const { store } = setup();
    const id = await workflowInstanceId({ id: "evt-1", runAt: new Date(START).toISOString() });
    expect(id).toMatch(/^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,99}$/);
    const step = () => applyOnce(store, "workflow:followUp", id, async (tx) => void (await tx.create("Card", { id })));
    expect([await step(), await step()]).toEqual(["applied", "duplicate"]);
    expect(await cards(store)).toBe(1);
  });

  it("starts a new instance for each run of a cron job", async () => {
    const { store } = setup();
    const { workflow, instances } = fakeWorkflow();
    const scheduler = new StoreScheduler(store);
    await scheduler.scheduleCron("daily", "0 0 * * *", {});
    for (const day of [1, 2]) {
      vi.setSystemTime(START + day * 86_400_000);
      await dispatchDueJobs({ scheduler, workflow });
    }
    expect(instances.size).toBe(2);
  });

  it("sends an event again from D1 after its queue message expired", async () => {
    const { store, queue, sent } = setup();
    await placeOrder(store, "evt-1");
    await dispatchOutboxToQueue({ store, queue });
    sent.length = 0; // The queue dropped it: no consumer ran.
    expect(await redriveUnreceived(store, redrive())).toEqual([]);
    later(120_000);
    expect(await redriveUnreceived(store, redrive())).toEqual(["evt-1"]);
    await dispatchOutboxToQueue({ store, queue });
    await consume(store, sent[0]);
    later(120_000);
    expect(await redriveUnreceived(store, redrive())).toEqual([]);
    expect(await cards(store)).toBe(1);
  });

  it("never sends again what was dispatched before the consumer wrote receipts", async () => {
    const { store, queue } = setup();
    await placeOrder(store, "evt-old");
    await dispatchOutboxToQueue({ store, queue });
    later(120_000);
    expect(await redriveUnreceived(store, { ...redrive(), dispatchedAfter: new Date(START + 1) })).toEqual([]);
    expect(await store.fetchPendingOutbox()).toEqual([]);
  });

  it("isolates an event that no redrive gets done", async () => {
    const { store, queue } = setup();
    await placeOrder(store, "evt-1");
    for (let round = 0; round < 3; round += 1) {
      await dispatchOutboxToQueue({ store, queue });
      later(120_000);
      await redriveUnreceived(store, redrive(2));
    }
    expect((await dispatchOutboxToQueue({ store, queue })).dispatched).toBe(0);
    expect(await findIsolatedEvents(store, redrive(2))).toEqual(["evt-1"]);
  });

  it("retries a malformed message so a dead-letter queue can take it", async () => {
    const { store } = setup();
    const bad = await consume(store, { eventType: "order.placed" });
    expect(bad.result.failed).toBe(1);
    expect(bad.message.acked).toBe(false);
  });
});
