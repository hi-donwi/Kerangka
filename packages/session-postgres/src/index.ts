import { Pool, type PoolClient } from "pg";
import {
  PostgresSessionStore,
  type PostgresSessionExecutor,
  type PostgresSessionStoreOptions,
} from "@kerangka/server";

export interface OpenPostgresSessionStoreOptions {
  /** PostgreSQL connection URL. It is never logged by this package. */
  connectionString: string;
  /** Maximum number of idle/checked-out connections in the owned pool. */
  maxConnections?: number;
  /** Passed to the store for lease ownership and duration. */
  workerId?: string;
  leaseMs?: number;
}

export interface OpenPostgresSessionStoreResult {
  store: PostgresSessionStore;
  /** Close the pool created by this helper. */
  close(): Promise<void>;
}

/**
 * Open a durable Postgres session using node-postgres. Transaction callbacks are pinned
 * to one checked-out connection; reads use the pool. The returned close method owns the
 * pool lifecycle. The connection URL is not included in diagnostics.
 */
export async function openPostgresSessionStore(
  options: OpenPostgresSessionStoreOptions,
): Promise<OpenPostgresSessionStoreResult> {
  const pool = new Pool({
    connectionString: options.connectionString,
    ...(options.maxConnections === undefined ? {} : { max: options.maxConnections }),
  });
  let closed = false;

  const query = async <T = Record<string, unknown>>(
    sql: string,
    values: unknown[] = [],
  ): Promise<{ rows: T[] }> => {
    const result = await pool.query(sql, values);
    return { rows: result.rows as T[] };
  };

  const executor: PostgresSessionExecutor = {
    query,
    async transaction<R>(fn: (tx: PostgresSessionExecutor) => Promise<R>): Promise<R> {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await fn(connectionExecutor(client));
        await client.query("COMMIT");
        return result;
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Preserve the error that caused the transaction to abort.
        }
        throw error;
      } finally {
        client.release();
      }
    },
  };

  try {
    const storeOptions: PostgresSessionStoreOptions = {
      executor,
      ...(options.workerId === undefined ? {} : { workerId: options.workerId }),
      ...(options.leaseMs === undefined ? {} : { leaseMs: options.leaseMs }),
    };
    const store = await PostgresSessionStore.open(storeOptions);
    return {
      store,
      async close() {
        if (closed) return;
        closed = true;
        await pool.end();
      },
    };
  } catch (error) {
    await pool.end();
    throw error;
  }
}

function connectionExecutor(client: PoolClient): PostgresSessionExecutor {
  return {
    async query<T = Record<string, unknown>>(
      sql: string,
      values: unknown[] = [],
    ): Promise<{ rows: T[] }> {
      const result = await client.query(sql, values);
      return { rows: result.rows as T[] };
    },
  };
}
