/**
 * Kerangka REST Cursor Pagination & Sorting Helpers
 * PLAN.md §8.4 API row: "named queries with filtering, sorting, and cursor pagination"
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 */

import { QueryOptions } from "@kerangka/ports";

/**
 * Parses a `sort` query value into QueryOptions.sort. Accepts comma-separated
 * field names with an optional `+`/`-` prefix (`-createdAt,title`), or with the
 * direction behind them, as the MCP tools describe it (`createdAt:desc`). The first
 * field is the primary sort key; MemoryStore sorts by the first entry.
 */
export function parseSortParam(sortParam: string | undefined): QueryOptions["sort"] | undefined {
  if (!sortParam) return undefined;

  const sort: Record<string, "asc" | "desc"> = {};
  for (const token of sortParam.split(",").map((t) => t.trim()).filter(Boolean)) {
    if (token.startsWith("-")) sort[token.slice(1)] = "desc";
    else if (token.startsWith("+")) sort[token.slice(1)] = "asc";
    else {
      // A direction that is none is kept: `assertQueryFields` names it to the caller.
      const [field = "", direction = "asc"] = token.split(":");
      sort[field] = direction as "asc" | "desc";
    }
  }

  return Object.keys(sort).length > 0 ? sort : undefined;
}

export interface CursorPayload {
  /** Primary sort field and direction, mirrored into the cursor for safety. */
  sort?: Record<string, "asc" | "desc">;
  /** Sort key values of the last record on the previous page. */
  last: Record<string, unknown>;
  /** Row offset of the next page (opaque to clients, honored internally). */
  offset: number;
}

function encodeBase64Url(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeBase64Url(text: string): string | null {
  try {
    const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

/** Encodes a cursor payload as a URL-safe opaque string. */
export function encodeCursor(payload: CursorPayload): string {
  return encodeBase64Url(JSON.stringify(payload));
}

/** Decodes an opaque cursor; returns null for malformed or foreign cursors. */
export function decodeCursor(cursor: string | undefined): CursorPayload | null {
  if (!cursor) return null;
  try {
    const decoded = decodeBase64Url(cursor);
    if (decoded === null) return null;
    const parsed = JSON.parse(decoded) as CursorPayload;
    if (typeof parsed !== "object" || parsed === null || typeof parsed.offset !== "number") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export interface PageLinks {
  next?: string;
}

/**
 * Builds the next-page cursor link from the final row of the current page.
 * Returns an empty object when the page is short (no more pages).
 */
export function buildNextCursor(params: {
  items: Record<string, unknown>[];
  limit: number;
  total: number;
  offset: number;
  sort?: QueryOptions["sort"];
  makeUrl: (cursor: string) => string;
}): PageLinks {
  const { items, limit, total, offset, sort, makeUrl } = params;
  const hasMore = offset + items.length < Math.min(total, offset + limit) || offset + limit < total;
  if (items.length === 0 || !hasMore) return {};

  const lastRecord = items[items.length - 1]!;
  const sortEntries = Object.entries(sort ?? {});
  const last: Record<string, unknown> = {};
  for (const [field] of sortEntries) {
    last[field] = lastRecord[field];
  }
  if (sortEntries.length === 0 && lastRecord.id !== undefined) {
    last["id"] = lastRecord["id"];
  }

  return { next: makeUrl(encodeCursor({ sort, last, offset: offset + items.length })) };
}
