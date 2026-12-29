import { describe, expect, it, vi } from "vitest";
import { MemoryStore, type OutboxMessage } from "@kerangka/ports";
import {
  QueueBusAdapter,
  R2FilesAdapter,
  R2FilesError,
  dispatchOutboxToQueue,
  validateUtcCronTrigger,
  type OutboxQueueMessage,
  type QueueLike,
  type R2BucketLike,
  type R2ObjectBodyLike,
  type R2ObjectLike,
} from "../src/index.js";

function createFakeR2Bucket() {
  const objects = new Map<string, { data: Uint8Array; meta: R2ObjectLike }>();
  const encoder = new TextEncoder();
  const bucket: R2BucketLike = {
    async put(key, value, options) {
      const bytes =
        typeof value === "string"
          ? encoder.encode(value)
          : value instanceof Uint8Array
            ? new Uint8Array(value)
            : new Uint8Array(value);
      const meta: R2ObjectLike = {
        key,
        size: bytes.byteLength,
        uploaded: new Date("2026-12-29T00:00:00.000Z"),
        httpMetadata: options?.httpMetadata,
        customMetadata: options?.customMetadata,
      };
      objects.set(key, { data: bytes, meta });
      return meta;
    },
    async get(key): Promise<R2ObjectBodyLike | null> {
      const entry = objects.get(key);
      if (!entry) return null;
      return {
        ...entry.meta,
        async arrayBuffer() {
          return entry.data.slice().buffer;
        },
      };
    },
    async delete(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        objects.delete(key);
      }
    },
  };
  return { bucket, objects };
}

function createFakeQueue() {
  const sent: OutboxQueueMessage[] = [];
  const queue: QueueLike<OutboxQueueMessage> = {
    async send(message) {
      sent.push(message);
    },
  };
  return { queue, sent };
}

describe("R2FilesAdapter (U40 quarantine-first & tenant scope)", () => {
  it("stores uploads under quarantine/<orgId>/<workspaceId>/ by default and round-trips", async () => {
    const { bucket, objects } = createFakeR2Bucket();
    const files = new R2FilesAdapter({
      bucket,
      scope: { orgId: "org-1", workspaceId: "ws-a" },
      publicUrlBase: "https://cdn.example.test",
    });

    const descriptor = await files.upload("docs/invoice.txt", "hello", { contentType: "text/plain" });
    expect(descriptor.path).toBe("quarantine/org-1/ws-a/docs/invoice.txt");
    expect(descriptor.url).toBe("r2://quarantine/org-1/ws-a/docs/invoice.txt");
    expect(descriptor.size).toBe(5);
    expect(objects.has("quarantine/org-1/ws-a/docs/invoice.txt")).toBe(true);

    const downloaded = await files.download("docs/invoice.txt");
    expect(downloaded).not.toBeNull();
    expect(new TextDecoder().decode(downloaded!)).toBe("hello");

    await files.delete("docs/invoice.txt");
    expect(await files.download("docs/invoice.txt")).toBeNull();
  });

  it("rejects missing tenant scope fail-closed with TENANT_REQUIRED", () => {
    const { bucket } = createFakeR2Bucket();
    expect(() => new R2FilesAdapter({ bucket, scope: { orgId: "", workspaceId: "ws-a" } })).toThrowError(R2FilesError);
    try {
      new R2FilesAdapter({ bucket, scope: { orgId: "org-1", workspaceId: "   " } });
    } catch (err) {
      expect(err).toBeInstanceOf(R2FilesError);
      expect((err as R2FilesError).code).toBe("TENANT_REQUIRED");
    }
  });

  it("rejects path traversal, leading slash, backslash, control chars, and encoded traversal", async () => {
    const { bucket } = createFakeR2Bucket();
    const files = new R2FilesAdapter({ bucket, scope: { orgId: "org-1", workspaceId: "ws-a" } });
    const badPaths = [
      "../secret.txt",
      "docs/../../secret.txt",
      "/leading.txt",
      "trailing/",
      "a//b.txt",
      "win\\path.txt",
      "bad\x00name.txt",
      "encoded/%2e%2e/secret.txt",
    ];
    for (const badPath of badPaths) {
      await expect(files.upload(badPath, "x")).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      await expect(files.download(badPath)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      await expect(files.delete(badPath)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    }
  });

  it("rejects public uploads while in quarantine and allows public URL only when verified", async () => {
    const { bucket } = createFakeR2Bucket();
    const quarantined = new R2FilesAdapter({
      bucket,
      scope: { orgId: "org-1", workspaceId: "ws-a" },
      publicUrlBase: "https://cdn.example.test",
    });
    await expect(quarantined.upload("logo.png", new Uint8Array([1, 2]), { isPublic: true })).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
    });

    const verified = new R2FilesAdapter({
      bucket,
      scope: { orgId: "org-1", workspaceId: "ws-a", stage: "verified" },
      quarantineByDefault: false,
      publicUrlBase: "https://cdn.example.test/",
    });
    const result = await verified.upload("logo.png", new Uint8Array([1, 2]), { isPublic: true });
    expect(result.path).toBe("verified/org-1/ws-a/logo.png");
    expect(result.url).toBe("https://cdn.example.test/verified/org-1/ws-a/logo.png");
  });

  it("isolates workspaces sharing the same underlying bucket", async () => {
    const { bucket } = createFakeR2Bucket();
    const wsA = new R2FilesAdapter({ bucket, scope: { orgId: "org-1", workspaceId: "ws-a" } });
    const wsB = new R2FilesAdapter({ bucket, scope: { orgId: "org-1", workspaceId: "ws-b" } });
    await wsA.upload("report.csv", "a-data");
    expect(await wsB.download("report.csv")).toBeNull();
  });
});

describe("QueueBusAdapter & dispatchOutboxToQueue (U37/U42)", () => {
  it("publishes with idempotencyKey and fails closed on subscribe", async () => {
    const { queue, sent } = createFakeQueue();
    const bus = new QueueBusAdapter({ queue });
    await bus.publish("order.created", { orderId: "1" }, { id: "evt-1", tenantId: "ws-a" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      id: "evt-1",
      idempotencyKey: "evt-1",
      eventType: "order.created",
      tenantId: "ws-a",
      payload: { orderId: "1" },
    });
    expect(() => bus.subscribe("order.created", () => undefined)).toThrowError(/publish-only/i);
  });

  it("dispatches pending outbox messages once and skips duplicates", async () => {
    const store = new MemoryStore();
    const msg: OutboxMessage = {
      id: "outbox-1",
      eventType: "invoice.issued",
      payload: { total: 42 },
      tenantId: "ws-a",
      createdAt: "2026-12-29T00:00:00.000Z",
    };
    await store.enqueueOutbox(msg);
    const { queue, sent } = createFakeQueue();
    const sentKeys = new Set<string>();

    const first = await dispatchOutboxToQueue({ store, queue, sentKeys });
    expect(first).toEqual({ dispatched: 1, failed: 0, skipped: 0, errors: [] });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.idempotencyKey).toBe("outbox-1");
    expect(await store.fetchPendingOutbox()).toHaveLength(0);

    // Replay with the same key does not send a duplicate.
    await store.enqueueOutbox({ ...msg });
    const replay = await dispatchOutboxToQueue({ store, queue, sentKeys });
    expect(replay).toEqual({ dispatched: 0, failed: 0, skipped: 1, errors: [] });
    expect(sent).toHaveLength(1);
  });

  it("surfaces Queue send errors, leaves message undispatched, and delivers on retry", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-29T00:00:00.000Z"));
      const store = new MemoryStore();
      await store.enqueueOutbox({
        id: "outbox-retry",
        eventType: "shipment.queued",
        payload: { id: "s1" },
        tenantId: "ws-a",
        createdAt: "2026-12-29T00:00:00.000Z",
      });

      const send = vi
        .fn<QueueLike<OutboxQueueMessage>["send"]>()
        .mockRejectedValueOnce(new Error("queue unavailable"))
        .mockResolvedValueOnce(undefined);
      const releaseSpy = vi.spyOn(store, "releaseOutbox");
      const onError = vi.fn();

      const first = await dispatchOutboxToQueue({ store, queue: { send }, onError });
      expect(first.dispatched).toBe(0);
      expect(first.failed).toBe(1);
      expect(first.errors).toHaveLength(1);
      expect(first.errors[0]?.id).toBe("outbox-retry");
      expect(onError).toHaveBeenCalledTimes(1);
      expect(releaseSpy).toHaveBeenCalledWith(
        "outbox-retry",
        expect.any(String),
        expect.objectContaining({ error: "queue unavailable" })
      );
      expect(await store.fetchPendingOutbox()).toHaveLength(1);

      // Immediate retry respects the backoff lease; advancing past 1s retries delivery.
      expect(await dispatchOutboxToQueue({ store, queue: { send }, onError })).toEqual({
        dispatched: 0,
        failed: 0,
        skipped: 0,
        errors: [],
      });
      vi.advanceTimersByTime(1_001);

      const retry = await dispatchOutboxToQueue({ store, queue: { send }, onError });
      expect(retry).toEqual({ dispatched: 1, failed: 0, skipped: 0, errors: [] });
      expect(send).toHaveBeenCalledTimes(2);
      expect(await store.fetchPendingOutbox()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("validateUtcCronTrigger", () => {
  it("accepts a valid 5-field UTC cron expression and returns a UTC ISO instant", () => {
    const result = validateUtcCronTrigger("0 9 * * 1-5", { timezone: "UTC" });
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.timezone).toBe("UTC");
      expect(result.expression).toBe("0 9 * * 1-5");
      expect(result.nextRunAt.endsWith("Z")).toBe(true);
    }
  });

  it("rejects non-UTC timezones and malformed cron expressions", () => {
    expect(validateUtcCronTrigger("0 9 * * *", { timezone: "Asia/Jakarta" })).toMatchObject({
      valid: false,
      code: "VALIDATION_FAILED",
    });
    expect(validateUtcCronTrigger("")).toMatchObject({ valid: false, code: "VALIDATION_FAILED" });
    expect(validateUtcCronTrigger("0 9 * *")).toMatchObject({ valid: false, code: "VALIDATION_FAILED" });
    expect(validateUtcCronTrigger("0 0 9 * * *")).toMatchObject({ valid: false, code: "VALIDATION_FAILED" });
    expect(validateUtcCronTrigger("99 * * * *")).toMatchObject({ valid: false, code: "VALIDATION_FAILED" });
  });
});
