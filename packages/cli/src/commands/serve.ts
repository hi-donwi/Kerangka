/**
 * Kerangka CLI - serve command
 *
 * The L1 sidecar of PLAN.md §11: the engine over HTTP/JSON, or over stdio JSON-RPC
 * when `--stdio` is given. In stdio mode stdout carries the protocol only; every
 * human-readable line goes to stderr.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { compile, CompilerError, declaredStoreRules } from "@kerangka/compiler";
import { KerangkaServer, SqliteSessionStore, serveStdio } from "@kerangka/server";
import { loadEngine } from "@kerangka/engine-ts";
import { MemoryStore } from "@kerangka/ports";
import { resolveTargetFile } from "../target.js";
import { untilStopped } from "./until-stopped.js";

export interface ServeOptions {
  port?: number;
  /** Default: this machine only. The server takes the actor from a header, so it needs a login in front of it. */
  host?: string;
  /** A path prefix, such as `/v1`, that everything is served under. */
  basePath?: string;
  quiet?: boolean;
  /** Serve JSON-RPC 2.0 over stdin/stdout instead of listening on a port. */
  stdio?: boolean;
  /**
   * Keep the sidecar session durable. A file path selects SQLite; a Postgres URL
   * selects the optional node-postgres connector. Available with --stdio.
   */
  session?: string;
}

export async function serveCommand(filePath: string, options: ServeOptions = {}): Promise<boolean> {
  try {
    const fullPath = resolveTargetFile(filePath);
    if (!fs.existsSync(fullPath)) {
      console.error(`Error: File not found: ${filePath}`);
      return false;
    }

    if (options.session && !options.stdio) {
      throw new Error("--session is supported with --stdio; use `kerangka serve <file> --stdio --session <path|postgresql-url>`. ");
    }

    const source = fs.readFileSync(fullPath, "utf-8");
    let kir;
    try {
      kir = compile(source, { sourcePath: fullPath });
    } catch (err) {
      if (err instanceof CompilerError) {
        for (const diag of err.diagnostics) {
          console.error(`  - [${diag.code}] ${diag.message}`);
        }
      }
      throw err;
    }

    if (options.stdio) {
      const postgresUrl = options.session ? postgresSessionUrl(options.session) : undefined;
      let store;
      let closeStore = async () => {};
      let sessionLabel = "";
      if (options.session && postgresUrl) {
        const { openPostgresSessionStore } = await import("@kerangka/session-postgres");
        const opened = await openPostgresSessionStore({ connectionString: postgresUrl });
        store = opened.store;
        closeStore = opened.close;
        sessionLabel = " (PostgreSQL session)";
      } else if (options.session) {
        store = new SqliteSessionStore({ path: options.session });
        sessionLabel = ` (session in ${options.session})`;
      }
      console.error(`kerangka serve: stdio JSON-RPC for '${kir.app}' (${fullPath})${sessionLabel}`);
      try {
        await serveStdio(loadEngine(kir), { store });
        return true;
      } finally {
        await closeStore();
      }
    }

    const server = new KerangkaServer(kir, {
      port: options.port ?? 3000,
      host: options.host ?? "localhost",
      basePath: options.basePath,
      enableSchedulerRunner: true,
      store: new MemoryStore(undefined, declaredStoreRules(kir)),
      quiet: options.quiet ?? false,
      // No devActor: a deployed server takes the actor from each request (X-Actor-Id,
      // X-Actor-Roles), set by the host's authentication in front of it, and a request that
      // names no one holds no role.
    });

    await server.start();
    return await untilStopped(() => server.stop());
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Error starting server: ${redactSessionUrl(message, options.session)}`);
    return false;
  }
}

function postgresSessionUrl(session: string): string | undefined {
  if (/^postgres(?:ql)?:\/\//i.test(session)) return session;
  if (/^postgres:/i.test(session)) {
    const nested = session.slice("postgres:".length);
    if (/^postgres(?:ql)?:\/\//i.test(nested)) return nested;
    throw new Error("Postgres --session must contain a postgres:// or postgresql:// connection URL.");
  }
  return undefined;
}

function redactSessionUrl(message: string, session?: string): string {
  if (!session || !/^postgres(?:ql)?:/i.test(session)) return message;
  return message
    .replaceAll(session, "[PostgreSQL session URL redacted]")
    .replace(/(postgres(?:ql)?:\/\/)[^/@\s]+@/gi, "$1[REDACTED]@");
}
