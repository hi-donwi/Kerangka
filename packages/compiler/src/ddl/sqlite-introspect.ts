/**
 * Reads a SQLite database schema into a draft KIR document. Node only: this module is reached
 * through `@kerangka/compiler/node`, never from the portable compiler entry.
 * License: Apache-2.0
 */

import type { KIRDocument } from "../types.js";
import { draftFromTables, type ParsedSqlTable } from "./diff.js";

/** Loads a SQLite database file and drafts a KIR document from its schema. */
export async function loadSqliteSchema(dbPath: string): Promise<KIRDocument> {
  let DatabaseSync: typeof import("node:sqlite").DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch {
    throw new Error(
      "SQLite introspection requires the built-in 'node:sqlite' module (Node.js 22.5+). " +
        "Export the schema to a .sql file instead: `sqlite3 db.sqlite .schema > schema.sql`."
    );
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as { name: string }[];

    const parsed: ParsedSqlTable[] = [];
    for (const { name } of tables) {
      const columns = db.prepare(`PRAGMA table_info("${name}")`).all() as {
        name: string;
        type: string;
        notnull: number;
        pk: number;
        dflt_value: unknown;
      }[];
      if (columns.length === 0) continue;

      parsed.push({
        name,
        columns: columns.map((col) => ({
          name: col.name,
          type: col.type || "TEXT",
          notNull: col.notnull === 1 || col.pk > 0,
          ...(col.dflt_value !== null && col.dflt_value !== undefined
            ? { default: String(col.dflt_value) }
            : {}),
        })),
      });
    }

    return draftFromTables("Imported from SQLite database", parsed);
  } finally {
    db.close();
  }
}
