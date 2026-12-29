/**
 * @kerangka/adapter-d1
 * Minimal Cloudflare D1 executor surface the store needs. A real `D1Database` binding
 * satisfies it, and a test executor can satisfy it with SQLite.
 *
 * Status: Draft 0.1
 * License: Apache-2.0
 */

export interface D1ResultMeta {
  changes?: number;
  last_row_id?: number;
  duration?: number;
  rows_read?: number;
  rows_written?: number;
  changed_db?: boolean;
}

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta: D1ResultMeta;
}

/** One bound statement, as `D1PreparedStatement` exposes it. Methods use bivariant parameters on purpose. */
export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[]>;
}

/** The part of `D1Database` the store uses. */
export interface D1DatabaseLike {
  prepare(sql: string): D1PreparedStatementLike;
  batch<T = unknown>(statements: D1PreparedStatementLike[]): Promise<D1Result<T>[]>;
  exec(sql: string): Promise<{ count: number; duration: number }>;
}
