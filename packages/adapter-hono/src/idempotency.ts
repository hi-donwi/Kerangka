/**
 * Kerangka Idempotency-Key Support (PLAN.md §8.4 API table, ADR-0020 companion)
 * Specification Version: 0.3
 * Status: Draft
 * License: Apache-2.0
 *
 * Tracks mutating requests keyed by the client-supplied `Idempotency-Key` header:
 * replays the original response for identical retries, rejects key reuse with a
 * different payload (IDEMPOTENCY_CONFLICT), and rejects concurrent duplicates of
 * a request that is still in flight (IDEMPOTENCY_IN_PROGRESS).
 */

import type { ActorContext } from "@kerangka/engine-ts";

export interface CachedResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
  timestamp: number;
}

export type IdempotencyBeginResult =
  | { kind: "new" }
  | { kind: "replay"; res: CachedResponse }
  | { kind: "conflict"; res: CachedResponse }
  | { kind: "in-flight" };

export interface IdempotencyStore {
  /** Returns the cached response for a completed request, or null. */
  get(key: string): Promise<CachedResponse | null> | CachedResponse | null;
  /** Stores (or overwrites) the completed response for a key. */
  set(key: string, res: CachedResponse, ttlMs?: number): Promise<void> | void;
  /**
   * Marks a key as in flight and classifies the request. Optional: when absent,
   * adapters fall back to get/set-only behavior (no conflict or in-flight detection).
   */
  begin?(key: string, fingerprint: string, ttlMs?: number): IdempotencyBeginResult | Promise<IdempotencyBeginResult>;
  /** Records the successful response for a key begun earlier. */
  complete?(key: string, res: CachedResponse, ttlMs?: number): Promise<void> | void;
  /** Releases an in-flight key after a failure so the client may retry. */
  fail?(key: string): Promise<void> | void;
}

interface IdempotencyEntry {
  /** null while the request is in flight. */
  res: CachedResponse | null;
  fingerprint?: string;
  expiresAt: number;
}

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const IN_FLIGHT_TTL_MS = 5 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 10_000;

export class MemoryIdempotencyStore implements IdempotencyStore {
  private readonly store = new Map<string, IdempotencyEntry>();

  /** `maxEntries` bounds what a day of keys may hold in memory: past it, the oldest answers go first. */
  constructor(
    private readonly defaultTtlMs: number = DEFAULT_TTL_MS,
    private readonly maxEntries: number = DEFAULT_MAX_ENTRIES
  ) {}

  get(key: string): CachedResponse | null {
    const entry = this.store.get(key);
    if (!entry || !entry.res) return null;
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return null;
    }
    return entry.res;
  }

  set(key: string, res: CachedResponse, ttlMs = this.defaultTtlMs): void {
    const existing = this.store.get(key);
    this.store.set(key, {
      res,
      fingerprint: existing?.fingerprint,
      expiresAt: Date.now() + ttlMs,
    });
  }

  begin(key: string, fingerprint: string, ttlMs = this.defaultTtlMs): IdempotencyBeginResult {
    const now = Date.now();
    const existing = this.store.get(key);

    if (existing && now <= existing.expiresAt) {
      if (!existing.res) return { kind: "in-flight" };
      if (existing.fingerprint !== undefined && existing.fingerprint !== fingerprint) {
        return { kind: "conflict", res: existing.res };
      }
      // Sliding window: a legitimate retry refreshes the retention period.
      existing.expiresAt = now + ttlMs;
      return { kind: "replay", res: existing.res };
    }

    if (this.store.size >= this.maxEntries) this.makeRoom(now);
    this.store.set(key, {
      res: null,
      fingerprint,
      expiresAt: now + Math.min(ttlMs, IN_FLIGHT_TTL_MS),
    });
    return { kind: "new" };
  }

  complete(key: string, res: CachedResponse, ttlMs = this.defaultTtlMs): void {
    const existing = this.store.get(key);
    this.store.set(key, {
      res,
      fingerprint: existing?.fingerprint,
      expiresAt: Date.now() + ttlMs,
    });
  }

  fail(key: string): void {
    const existing = this.store.get(key);
    // Release only in-flight keys; completed responses stay replayable.
    if (existing && !existing.res) this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }

  /** Drops what has expired, then the oldest answers. A request still in flight keeps its key. */
  private makeRoom(now: number): void {
    for (const [key, entry] of this.store) {
      if (now > entry.expiresAt) this.store.delete(key);
    }
    for (const [key, entry] of this.store) {
      if (this.store.size < this.maxEntries) return;
      if (entry.res) this.store.delete(key);
    }
  }
}

/**
 * The key an answer is stored under: the caller's own key, within the caller. Without the caller
 * in it, anyone who sent a key another caller had used was answered with that caller's record.
 */
export async function scopedIdempotencyKey(
  app: string | undefined,
  actor: ActorContext | undefined,
  key: string
): Promise<string> {
  const caller = { ...actor, roles: [...(actor?.roles ?? [])].sort() };
  return JSON.stringify([await computeRequestFingerprint("CONTEXT", app ?? "", caller), key]);
}

/** Claims a key. A store without `begin` only replays: it cannot tell a conflict or a request in flight. */
export async function beginIdempotent(
  store: IdempotencyStore,
  key: string,
  fingerprint: string
): Promise<IdempotencyBeginResult> {
  if (store.begin) return store.begin(key, fingerprint);
  const res = await store.get(key);
  return res ? { kind: "replay", res } : { kind: "new" };
}

/** Stores the answer a retry of the same request will be given. */
export async function completeIdempotent(
  store: IdempotencyStore,
  key: string,
  status: number,
  body: unknown
): Promise<void> {
  const res: CachedResponse = { status, headers: { "X-Idempotent-Replayed": "true" }, body, timestamp: Date.now() };
  await (store.complete ? store.complete(key, res) : store.set(key, res));
}

/** Deterministic JSON serialization with recursively sorted object keys. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

/** The SHA-256 digest of a text as hex, through Web Crypto so it runs in a Worker. */
export async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Computes a deterministic fingerprint of an idempotent request: method, path,
 * and the exact body payload. Identical retries must produce identical bodies
 * (semantically — object key order does not matter).
 */
export async function computeRequestFingerprint(method: string, path: string, body: unknown): Promise<string> {
  return sha256Hex(`${method.toUpperCase()} ${path} ${stableStringify(body ?? null)}`);
}
