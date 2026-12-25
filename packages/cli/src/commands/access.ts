/**
 * Kerangka CLI - access command
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 *
 * Who may do what, per entity. The order is that of the model, so the output can be committed and
 * reviewed.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import {
  accessMatrix,
  compile,
  CompilerError,
  type AccessCell,
  type AccessEntity,
  type AccessMatrix,
  type AccessNote,
  type AccessRow,
} from "@kerangka/compiler";
import { resolveTargetFile } from "../target.js";

export interface AccessCommandOptions {
  format?: string;
  output?: string;
  entity?: string;
  /** A role of the model, or `none` for a caller without a role. */
  role?: string;
}

const WIDTH = 80;
const NO_ROLE = "no role";

const NOTES: Record<AccessNote, string> = {
  guard: "a guard must hold too",
  "read-filter": "a read filter narrows the records",
  "deleted-hidden": "deleted records are not read",
  "conditions-cannot-list": "a role with a condition cannot list",
};
const TENANT = "held to the tenant of the caller";

const callerName = (role: string | null): string => role ?? NO_ROLE;

const rowName = (row: AccessRow): string => (row.kind === "operation" || row.kind === "field" ? row.name : `${row.kind} ${row.name}`);

/** Why everyone or nobody is answered so, where no role in the model says it. */
function reason(row: AccessRow, closed: boolean): string {
  if (row.source === "everyone") return "the model says everyone";
  if (row.source === "unsaid") return "nothing said, open model";
  if (row.source === "nobody") return closed ? "no role is named, closed model" : "no role is named";
  return "by role";
}

/** `text` in lines of at most `width`, broken at spaces. A longer word keeps a line to itself. */
function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  for (const word of text.split(/\s+/)) {
    const last = lines[lines.length - 1];
    if (last !== undefined && last.length + 1 + word.length <= width) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  return lines;
}

/** The answers of a row, the callers who get the same one together. */
function answerLines(matrix: AccessMatrix, row: AccessRow): [answer: string, who: string][] {
  const who = (cells: AccessCell[]) =>
    cells.length === matrix.callers.length && cells.length > 1
      ? "every caller"
      : cells.map((cell) => callerName(cell.role)).join(", ");
  const lines: [string, string][] = [];
  const allowed = row.cells.filter((cell) => cell.answer === "allowed");
  const conditions = [...new Set(row.cells.flatMap((cell) => cell.condition ?? []))];
  const denied = row.cells.filter((cell) => cell.answer === "denied");
  if (allowed.length > 0) lines.push(["allowed", who(allowed)]);
  for (const condition of conditions) {
    lines.push(["if", `${who(row.cells.filter((cell) => cell.condition === condition))}: ${condition}`]);
  }
  if (denied.length > 0) lines.push(["denied", who(denied)]);
  const why = row.source === "roles" ? "" : reason(row, matrix.closed);
  if (why && lines[0]) lines[0][1] += ` (${why})`;
  return lines;
}

function entityText(matrix: AccessMatrix, entity: AccessEntity): string[] {
  const column = Math.min(24, Math.max(...entity.rows.map((row) => rowName(row).length)));
  const indent = 2 + column + 2;
  const room = WIDTH - indent - 9;
  const out = [entity.tenantScoped ? `${entity.name} (${TENANT})` : entity.name];

  for (const row of entity.rows) {
    const name = rowName(row);
    let label = `  ${name.padEnd(column)}  `;
    if (name.length > column) {
      out.push(`  ${name}`);
      label = " ".repeat(indent);
    }
    for (const [answer, who] of answerLines(matrix, row)) {
      wrap(who, room).forEach((part, index) => {
        out.push(`${label}${(index === 0 ? answer : "").padEnd(9)}${part}`);
        label = " ".repeat(indent);
      });
    }
    if (row.notes.length > 0) {
      wrap(row.notes.map((note) => NOTES[note]).join("; "), room).forEach((part, index) => {
        out.push(`${label}${(index === 0 ? "note" : "").padEnd(9)}${part}`);
        label = " ".repeat(indent);
      });
    }
  }
  return out;
}

const header = (matrix: AccessMatrix): string =>
  matrix.closed
    ? "Closed model: what it says nothing about is open to nobody."
    : "Open model: what it says nothing about is open to every caller.";

export function formatAccessText(matrix: AccessMatrix): string {
  return [
    `Access: ${matrix.app}`,
    header(matrix),
    ...matrix.entities.flatMap((entity) => ["", ...entityText(matrix, entity)]),
    "",
  ].join("\n");
}

/** In a table a `|` ends the cell, also inside code. */
const cellText = (text: string): string => text.replace(/\|/g, "\\|").replace(/\s+/g, " ");

export function formatAccessMarkdown(matrix: AccessMatrix): string {
  const out = [`# Access: ${matrix.app}`, "", header(matrix)];
  const table = (cells: string[]) => `| ${cells.join(" | ")} |`;

  for (const entity of matrix.entities) {
    out.push("", `## ${entity.name}`, "");
    if (entity.tenantScoped) out.push(`Every request is ${TENANT}.`, "");
    const head = ["Operation", ...matrix.callers.map(callerName), "Said", "Notes"];
    out.push(table(head), table(head.map(() => "---")));
    for (const row of entity.rows) {
      out.push(
        table([
          rowName(row),
          ...row.cells.map((cell) =>
            cell.condition === undefined ? (cell.answer === "allowed" ? "yes" : "no") : `if \`${cellText(cell.condition)}\``
          ),
          reason(row, matrix.closed),
          row.notes.map((note) => NOTES[note]).join("; "),
        ])
      );
    }
  }
  out.push("");
  return out.join("\n");
}

const FORMATS: Record<string, (matrix: AccessMatrix) => string> = {
  text: formatAccessText,
  json: (matrix) => `${JSON.stringify(matrix, null, 2)}\n`,
  markdown: formatAccessMarkdown,
};

/** The matrix with only the entity and the role asked for. Throws where the model has no such name. */
export function narrowAccess(
  matrix: AccessMatrix,
  { entity, role }: Pick<AccessCommandOptions, "entity" | "role">
): AccessMatrix {
  let { entities } = matrix;
  if (entity !== undefined) {
    entities = entities.filter((one) => one.name === entity);
    if (entities.length === 0) {
      throw new Error(
        `No entity '${entity}' with operations of its own. Entities: ${matrix.entities.map((one) => one.name).join(", ")}.`
      );
    }
  }
  if (role === undefined) return { ...matrix, entities };

  const wanted = matrix.callers.includes(role) ? role : role === "none" ? null : undefined;
  if (wanted === undefined) {
    const roles = matrix.callers.filter((caller) => caller !== null);
    throw new Error(`No role '${role}'. Roles: ${roles.join(", ") || "(none)"}; 'none' is a caller without a role.`);
  }
  return {
    ...matrix,
    callers: [wanted],
    entities: entities.map((one) => ({
      ...one,
      rows: one.rows.map((row) => ({ ...row, cells: row.cells.filter((cell) => cell.role === wanted) })),
    })),
  };
}

export function accessCommand(filePath: string, options: AccessCommandOptions = {}): boolean {
  try {
    const format = options.format ?? "text";
    const write = Object.hasOwn(FORMATS, format) ? FORMATS[format] : undefined;
    if (!write) {
      console.error(`Error: Unknown format '${format}'. Use text, json or markdown.`);
      return false;
    }
    // A workspace directory resolves to its manifest, the same as every other command.
    const fullPath = resolveTargetFile(filePath);
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      console.error(`Error: File not found: ${filePath}`);
      return false;
    }

    const kir = compile(fs.readFileSync(fullPath, "utf-8"), { sourcePath: fullPath });
    const text = write(narrowAccess(accessMatrix(kir), options));

    if (options.output && options.output !== "-") {
      const outPath = path.resolve(process.cwd(), options.output);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, text, "utf-8");
      console.log(`Wrote the access of ${kir.app} to ${options.output}`);
    } else {
      process.stdout.write(text);
    }
    return true;
  } catch (err) {
    if (err instanceof CompilerError) {
      console.error(`Error: ${filePath} does not compile:`);
      for (const diag of err.diagnostics) console.error(`  - [${diag.code}] ${diag.message}`);
    } else {
      console.error(`Error: ${(err as Error).message}`);
    }
    return false;
  }
}
