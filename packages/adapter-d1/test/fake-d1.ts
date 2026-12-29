/**
 * A D1 executor for tests, backed by Node's SQLite. It keeps D1's contract that matters to
 * the store: `batch()` is one transaction that rolls back when any statement fails.
 */

import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { D1DatabaseLike, D1PreparedStatementLike, D1Result } from "../src/d1.js";

function cleanParams(values: unknown[]): SQLInputValue[] {
  return values.map((value) => {
    if (value === undefined) return null;
    if (typeof value === "boolean") return value ? 1 : 0;
    return value as SQLInputValue;
  });
}

export class FakeStatement implements D1PreparedStatementLike {
  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string,
    private readonly params: readonly unknown[] = []
  ) {}

  bind(...values: unknown[]): D1PreparedStatementLike {
    return new FakeStatement(this.db, this.sql, values);
  }

  executeSync(): D1Result<Record<string, unknown>> {
    const statement = this.db.prepare(this.sql);
    const results = statement.all(...cleanParams([...this.params])) as Record<string, unknown>[];
    const info = this.db.prepare("SELECT changes() AS changes, last_insert_rowid() AS last_row_id").get() as {
      changes: number;
      last_row_id: number;
    };
    return {
      results,
      success: true,
      meta: { changes: Number(info.changes), last_row_id: Number(info.last_row_id), changed_db: Number(info.changes) > 0 },
    };
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const row = this.executeSync().results[0];
    if (!row) return null;
    return (colName === undefined ? row : (row[colName] ?? null)) as T;
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.executeSync() as unknown as D1Result<T>;
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.executeSync() as unknown as D1Result<T>;
  }

  async raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[]> {
    const rows = this.executeSync().results;
    const names = rows.length > 0 ? Object.keys(rows[0]!) : [];
    const arrays = rows.map((row) => names.map((name) => row[name]));
    return (options?.columnNames ? [names, ...arrays] : arrays) as T[];
  }
}

export class FakeD1Database implements D1DatabaseLike {
  readonly db: DatabaseSync;
  private tail: Promise<unknown> = Promise.resolve();

  constructor() {
    this.db = new DatabaseSync(":memory:");
    this.db.exec("PRAGMA foreign_keys = ON;");
  }

  prepare(sql: string): D1PreparedStatementLike {
    return new FakeStatement(this.db, sql);
  }

  /** Batches run one at a time, as D1 serializes them, and each is one transaction. */
  batch<T = unknown>(statements: D1PreparedStatementLike[]): Promise<D1Result<T>[]> {
    const run = this.tail.then(
      () => this.runBatch<T>(statements),
      () => this.runBatch<T>(statements)
    );
    this.tail = run.catch(() => undefined);
    return run;
  }

  private runBatch<T>(statements: D1PreparedStatementLike[]): D1Result<T>[] {
    this.db.exec("BEGIN");
    try {
      const results: D1Result<T>[] = [];
      for (const item of statements) results.push((item as FakeStatement).executeSync() as unknown as D1Result<T>);
      this.db.exec("COMMIT");
      return results;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  async exec(sql: string): Promise<{ count: number; duration: number }> {
    const lines = sql.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    for (const line of lines) this.db.exec(line);
    return { count: lines.length, duration: 0 };
  }

  close(): void {
    this.db.close();
  }
}
