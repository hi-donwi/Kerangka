/**
 * In-memory stand-ins for the R2, Queues and Workflows bindings. They keep the behaviour the
 * adapters rely on, as Cloudflare documents it: R2 lists by pages, a queue message is
 * acknowledged or retried, and a workflow instance id cannot be used twice.
 */

import type { QueueMessageLike, R2ListableBucketLike, R2ObjectLike, ScheduledRunParams } from "../src/index.js";

export function fakeBucket(pageSize = 1000) {
  const objects = new Map<string, { data: Uint8Array; meta: R2ObjectLike }>();
  const bucket: R2ListableBucketLike = {
    async put(key, value, options) {
      const data = typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value).slice();
      const meta = {
        key,
        size: data.byteLength,
        httpMetadata: options?.httpMetadata,
        customMetadata: options?.customMetadata,
      };
      objects.set(key, { data, meta });
      return meta;
    },
    async get(key) {
      const entry = objects.get(key);
      return entry ? { ...entry.meta, arrayBuffer: async () => entry.data.slice().buffer } : null;
    },
    async delete(keys) {
      for (const key of [keys].flat()) objects.delete(key);
    },
    async list({ prefix, cursor }) {
      const all = [...objects.values()].map((entry) => entry.meta).filter((meta) => meta.key.startsWith(prefix));
      const sorted = all.sort((a, b) => (a.key < b.key ? -1 : 1));
      const start = Number(cursor ?? 0);
      const truncated = start + pageSize < sorted.length;
      return {
        objects: sorted.slice(start, start + pageSize),
        truncated,
        cursor: truncated ? String(start + pageSize) : undefined,
      };
    },
  };
  return { bucket, objects };
}

export interface Delivery extends QueueMessageLike {
  acked: boolean;
  retriedAfter?: number;
}

export function delivery(body: unknown, attempts = 1): Delivery {
  const message: Delivery = {
    body,
    attempts,
    acked: false,
    ack: () => void (message.acked = true),
    retry: (options) => void (message.retriedAfter = options?.delaySeconds),
  };
  return message;
}

export function fakeWorkflow() {
  const instances = new Map<string, ScheduledRunParams>();
  const workflow = {
    async create({ id, params }: { id: string; params: ScheduledRunParams }) {
      if (instances.has(id)) throw new Error("(instance.already_exists) the id is taken");
      instances.set(id, params);
    },
    async get(id: string) {
      if (!instances.has(id)) throw new Error("instance.not_found");
      return { id };
    },
  };
  return { workflow, instances };
}
