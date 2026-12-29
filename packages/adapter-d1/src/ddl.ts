/**
 * Splits multi-statement DDL scripts so D1 executes each statement via `prepare`/`batch`.
 * Cloudflare D1 `exec()` splits input by newline and rejects multi-line statements.
 * License: Apache-2.0
 */

import type { D1DatabaseLike } from "./d1.js";

/** Splits SQL into individual statements, ignoring semicolons inside quotes or comments. */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (ch === "'" || ch === "\"") {
      i = skipQuoted(sql, i, ch);
      continue;
    }
    if (ch === "-" && next === "-") {
      i = skipLineComment(sql, i + 2);
      continue;
    }
    if (ch === "/" && next === "*") {
      i = skipBlockComment(sql, i + 2);
      continue;
    }
    if (ch === ";") {
      pushStatement(statements, sql.slice(start, i));
      start = i + 1;
    }
    i += 1;
  }
  pushStatement(statements, sql.slice(start));
  return statements;
}

function skipQuoted(sql: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === quote) {
      if (sql[i + 1] === quote) i += 2;
      else return i + 1;
    } else {
      i += 1;
    }
  }
  return i;
}

function skipLineComment(sql: string, start: number): number {
  const newline = sql.indexOf("\n", start);
  return newline === -1 ? sql.length : newline + 1;
}

function skipBlockComment(sql: string, start: number): number {
  const end = sql.indexOf("*/", start);
  return end === -1 ? sql.length : end + 2;
}

function hasSqlBody(fragment: string): boolean {
  const stripped = fragment
    .replace(/--[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .trim();
  return stripped.length > 0;
}

function pushStatement(out: string[], raw: string): void {
  const trimmed = raw.trim();
  if (trimmed.length > 0 && hasSqlBody(trimmed)) out.push(trimmed);
}

/** Runs a single- or multi-line SQL script against D1 using `batch(prepare(...))`. */
export async function execSqlScript(d1: D1DatabaseLike, sql: string): Promise<void> {
  const statements = splitSqlStatements(sql);
  if (statements.length === 0) return;
  await d1.batch(statements.map((stmt) => d1.prepare(stmt)));
}
