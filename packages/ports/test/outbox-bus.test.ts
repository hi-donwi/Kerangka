import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DatabaseOutboxBus,
  MemoryStore,
  type StorePort,
} from "../src/index.js";
import { createBusTestKit } from "../src/test-kits/index.js";

// Certify DatabaseOutboxBus with standard BusPort test kit
createBusTestKit("DatabaseOutboxBus (immediate)", () => {
  const store = new MemoryStore();
  return new DatabaseOutboxBus({ store, immediateDispatch: true });
});

describe("DatabaseOutboxBus - Polling and Transactional Outbox Semantics", () => {
  it("buffers messages in outbox when immediateDispatch is false and dispatches on poll", async () => {
    const store = new MemoryStore();
    const bus = new DatabaseOutboxBus({ store, immediateDispatch: false });

    const received: string[] = [];
    bus.subscribe("order:Created", (payload) => {
      received.push((payload as { orderId: string }).orderId);
    });

    // 1. Publish should not immediately deliver when immediateDispatch is false
    await bus.publish("order:Created", { orderId: "ORD-999" });
    expect(received).toHaveLength(0);

    // 2. Pending outbox in store must have the message
    const pendingBefore = await store.fetchPendingOutbox(10);
    expect(pendingBefore).toHaveLength(1);
    expect(pendingBefore[0]?.eventType).toBe("order:Created");

    // 3. pollAndDispatch delivers to subscriber and marks dispatched
    const dispatchedCount = await bus.pollAndDispatch();
    expect(dispatchedCount).toBe(1);
    expect(received).toEqual(["ORD-999"]);

    // 4. Pending outbox in store must now be empty
    const pendingAfter = await store.fetchPendingOutbox(10);
    expect(pendingAfter).toHaveLength(0);
  });
});

describe("DatabaseOutboxBus on a store that several servers share (ADR-0059)", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("delivers each event to one server", async () => {
    const store = new MemoryStore();
    const received: string[] = [];
    const servers = [1, 2, 3].map(() => new DatabaseOutboxBus({ store, immediateDispatch: false }));
    for (const server of servers) server.subscribe("E", (_, metadata) => void received.push(metadata!.id!));
    for (let n = 0; n < 30; n++) await servers[0]!.publish("E", { n });

    const counts = await Promise.all(servers.map((server) => server.pollAndDispatch(10)));
    expect(counts).toEqual([10, 10, 10]);
    expect(new Set(received).size).toBe(30);
    expect(received).toHaveLength(30);
  });

  it("leaves an event to the server that publishes it", async () => {
    const store = new MemoryStore();
    let finish = () => {};
    const publisher = new DatabaseOutboxBus({ store });
    publisher.subscribe("E", () => new Promise<void>((resolve) => { finish = resolve; }));
    const other = new DatabaseOutboxBus({ store });
    other.subscribe("E", () => expect.unreachable("the publisher holds the event"));

    const published = publisher.publish("E", {});
    await vi.advanceTimersByTimeAsync(10);
    expect(await other.pollAndDispatch()).toBe(0);
    finish();
    await published;
    expect(await store.fetchPendingOutbox()).toEqual([]);
  });

  it("delivers what a transaction publishes once it is committed, and nothing of one that is undone", async () => {
    const store = new MemoryStore();
    const bus = new DatabaseOutboxBus({ store });
    const seen: unknown[] = [];
    bus.subscribe("*", async (payload) => void seen.push([payload, await store.get("Order", "o1")]));

    await store.transaction(async (tx) => {
      await tx.create("Order", { id: "o1" });
      await bus.publish("placed", "undone");
      throw new Error("no stock");
    }).catch(() => undefined);
    expect([seen, await store.fetchPendingOutbox()]).toEqual([[], []]);

    await store.transaction(async (tx) => {
      await bus.publish("placed", "stored");
      expect(seen).toEqual([]);
      await tx.create("Order", { id: "o1" });
    });
    expect(seen).toMatchObject([["stored", { id: "o1" }]]);
    expect(await store.fetchPendingOutbox()).toEqual([]);
  });

  it.each([true, false])("keeps an event whose handler fails, and tries later (published at once: %s)", async (immediateDispatch) => {
    const store = new MemoryStore();
    const onError = vi.fn();
    const bus = new DatabaseOutboxBus({ store, immediateDispatch, onError });
    let up = false;
    const calls: string[] = [];
    bus.subscribe("mail", async (_, metadata) => {
      calls.push(metadata!.id!);
      if (!up) throw new Error("mail server is down");
    });
    bus.subscribe("*", () => {
      if (!up) throw new Error("log is full");
    });

    await bus.publish("mail", {}, { id: "m1" });
    if (!immediateDispatch) expect(await bus.pollAndDispatch()).toBe(0);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(await store.fetchPendingOutbox()).toMatchObject([
      { id: "m1", attempts: 1, lastError: "Error: mail server is down; Error: log is full" },
    ]);

    // Not at every poll: after one second, then after two.
    expect(await bus.pollAndDispatch()).toBe(0);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await bus.pollAndDispatch()).toBe(0);
    expect(calls).toHaveLength(2);
    up = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(await bus.pollAndDispatch()).toBe(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await bus.pollAndDispatch()).toBe(1);
    expect(calls).toEqual(["m1", "m1", "m1"]);
    expect(await store.fetchPendingOutbox()).toEqual([]);
  });

  it("waits five minutes at most, however often an event failed", async () => {
    const store = new MemoryStore();
    const bus = new DatabaseOutboxBus({ store, onError: () => {} });
    let calls = 0;
    bus.subscribe("E", () => {
      calls++;
      throw new Error("never works");
    });
    await bus.publish("E", {});
    for (let n = 0; n < 1100; n++) {
      await vi.advanceTimersByTimeAsync(300_000);
      await bus.pollAndDispatch();
    }
    expect(calls).toBe(1101);
  });

  it("delivers what a server that stopped had taken", async () => {
    const store = new MemoryStore();
    await store.enqueueOutbox({ id: "m1", eventType: "E", payload: {} }, { owner: "stopped", leaseMs: 60_000 });
    const received: string[] = [];
    const bus = new DatabaseOutboxBus({ store });
    bus.subscribe("E", (_, metadata) => void received.push(metadata!.id!));
    await vi.advanceTimersByTimeAsync(59_000);
    expect(await bus.pollAndDispatch()).toBe(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await bus.pollAndDispatch()).toBe(1);
    expect(received).toEqual(["m1"]);
  });

  it("does not poll again while handlers still run", async () => {
    const store = new MemoryStore();
    const bus = new DatabaseOutboxBus({ store, immediateDispatch: false });
    const claims = vi.spyOn(store, "claimOutbox");
    let calls = 0;
    bus.subscribe("E", async () => {
      calls++;
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    await bus.publish("E", {});
    const stop = bus.startPolling(10);
    await vi.advanceTimersByTimeAsync(400);
    expect([calls, claims.mock.calls.length]).toEqual([1, 1]);
    await vi.advanceTimersByTimeAsync(400);
    stop();
    expect(calls).toBe(1);
    expect(claims.mock.calls.length).toBeGreaterThan(1);
  });

  it("gives back what it cannot finish within its lease, without counting an attempt", async () => {
    const store = new MemoryStore();
    const bus = new DatabaseOutboxBus({ store, immediateDispatch: false, leaseMs: 1000 });
    bus.subscribe("E", () => new Promise((resolve) => setTimeout(resolve, 300)));
    for (let n = 0; n < 5; n++) await bus.publish("E", { n });
    const polled = bus.pollAndDispatch();
    await vi.advanceTimersByTimeAsync(600);
    expect(await polled).toBe(2);
    const taken = await store.claimOutbox({ owner: "other", leaseMs: 1000 });
    expect(taken.map(({ payload, attempts }) => [payload, attempts])).toEqual([2, 3, 4].map((n) => [{ n }, undefined]));
  });

  it("still delivers from a store that cannot claim", async () => {
    const memory = new MemoryStore();
    const store = {
      enqueueOutbox: memory.enqueueOutbox.bind(memory),
      fetchPendingOutbox: memory.fetchPendingOutbox.bind(memory),
      markOutboxDispatched: memory.markOutboxDispatched.bind(memory),
    } as unknown as StorePort;
    const bus = new DatabaseOutboxBus({ store, immediateDispatch: false, onError: () => {} });
    let up = false;
    bus.subscribe("E", () => {
      if (!up) throw new Error("down");
    });
    await bus.publish("E", {});
    expect(await bus.pollAndDispatch()).toBe(0);
    up = true;
    expect(await bus.pollAndDispatch()).toBe(1);
  });

  it("refuses a lease that is no length of time", () => {
    for (const leaseMs of [0, -1, NaN, Infinity]) {
      expect(() => new DatabaseOutboxBus({ store: new MemoryStore(), leaseMs })).toThrow("leaseMs");
    }
  });
});
