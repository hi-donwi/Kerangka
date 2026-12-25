/**
 * Declarations of `defs` (PLAN.md §7.5, ADR-0067)
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 *
 * Reads the two forms a def is written in, from every place that may declare one, and checks
 * what can be checked without knowing where it is used.
 */

import { compileExpression, ExprNode, K1_FUNCTIONS, K1_OPERATORS } from "@kerangka/k1";
import { closest, pointer } from "./diagnostics.js";

export interface DefDiagnostic {
  code: string;
  message: string;
  path: string;
  hint?: string;
}

export interface Def {
  name: string;
  /** The object form, called as `name(...)`; the string form is used by its bare name. */
  isFunction: boolean;
  params: readonly string[];
  body: ExprNode;
  path: string;
  /** Where the expression itself is written. */
  exprPath: string;
}

/** One place that declares defs: the document, a context or a package. */
export interface DefSource {
  /** How the place is named in a message. */
  label: string;
  path: string;
  defs: unknown;
}

export const DEF_KEYS = ["params", "expr", "description"] as const;

const NAME = /^[A-Za-z_]\w*$/;
const KEYWORDS = ["null", "true", "false", "and", "or", "not", "in", "eq", "neq", "neg"];
/** Words that mean something in an expression before any field or def does. */
export const EXPRESSION_ROOTS = ["record", "input", "actor", "uses", "ctx", "event", "eventMetadata"];
const RESERVED_DEF_NAMES = new Set([
  ...KEYWORDS,
  ...EXPRESSION_ROOTS,
  ...K1_FUNCTIONS,
  ...K1_OPERATORS,
  "user",
  "state",
  "data",
  "cell",
  "value",
  "id",
  "createdAt",
  "updatedAt",
  "createdBy",
  "updatedBy",
]);
const RESERVED_PARAMS = new Set([...KEYWORDS, ...EXPRESSION_ROOTS]);

/** A chain of defs that call defs, long past anything a person writes. */
const MAX_CHAIN = 32;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The roots of every path and the names of every call in an expression. */
export function referencedNames(node: ExprNode): { binds: Set<string>; calls: Map<string, number[]> } {
  const binds = new Set<string>();
  const calls = new Map<string, number[]>();
  const walk = (current: ExprNode): void => {
    if ("$bind" in current) binds.add(rootOf(current.$bind));
    if (!("$expr" in current)) return;
    calls.set(current.$expr, [...(calls.get(current.$expr) ?? []), current.args.length]);
    current.args.forEach(walk);
  };
  walk(node);
  return { binds, calls };
}

export function rootOf(path: string): string {
  return /^[^.[]*/.exec(path)![0];
}

/** Read and check the defs of every source. A name that two sources declare is an error. */
export function collectDefs(
  sources: readonly DefSource[],
  taken: { decisions: readonly string[]; tenantField?: string }
): { table: Map<string, Def>; diagnostics: DefDiagnostic[] } {
  const diagnostics: DefDiagnostic[] = [];
  const table = new Map<string, Def>();
  const declaredBy = new Map<string, string>();

  for (const source of sources) {
    if (source.defs === undefined) continue;
    if (!isPlainObject(source.defs)) {
      diagnostics.push({
        code: "SCHEMA_INVALID",
        message: `'defs' of ${source.label} must be an object.`,
        path: source.path,
        hint: 'Write "defs": { "isOverdue": "dueDate < today()" }.',
      });
      continue;
    }
    for (const [name, declared] of Object.entries(source.defs)) {
      const path = `${source.path}${pointer(name)}`;
      const earlier = declaredBy.get(name);
      if (earlier !== undefined) {
        diagnostics.push({
          code: "DEF_DUPLICATE",
          message: `Def '${name}' is declared by ${earlier} and again by ${source.label}.`,
          path,
          hint: "A def is never overridden silently. Rename or remove one of them.",
        });
        continue;
      }
      declaredBy.set(name, source.label);
      if (!NAME.test(name) || RESERVED_DEF_NAMES.has(name) || name === taken.tenantField) {
        diagnostics.push({
          code: "DEF_NAME",
          message: `'${name}' cannot name a def.`,
          path,
          hint: "Use a name of letters, digits and '_' that is no K1 function, operator, keyword or built-in name.",
        });
        continue;
      }
      if (taken.decisions.includes(name)) {
        diagnostics.push({
          code: "DEF_NAME",
          message: `'${name}' names both a def and a decision table.`,
          path,
          hint: "Rename one of them.",
        });
        continue;
      }
      const def = readDef(name, declared, path, diagnostics);
      if (def) table.set(name, def);
    }
  }

  for (const def of table.values()) checkUses(def, table, diagnostics);
  checkCycles(table, diagnostics);
  return { table, diagnostics };
}

function readDef(name: string, declared: unknown, path: string, diagnostics: DefDiagnostic[]): Def | undefined {
  const isFunction = isPlainObject(declared);
  const shape = 'Write "name": "expression", or { "params": ["a"], "expr": "a * 2" }.';
  const invalid = (code: string, message: string, at: string, hint: string): undefined => {
    diagnostics.push({ code, message, path: at, hint });
    return undefined;
  };
  if (!isFunction && typeof declared !== "string") {
    return invalid("SCHEMA_INVALID", `Def '${name}' must be an expression or an object.`, path, shape);
  }

  let params: string[] = [];
  let source = declared as string;
  let exprPath = path;
  if (isPlainObject(declared)) {
    for (const key of Object.keys(declared)) {
      if ((DEF_KEYS as readonly string[]).includes(key)) continue;
      const near = closest(key, DEF_KEYS);
      return invalid("UNKNOWN_KEY", `Unknown def key '${key}'.`, `${path}${pointer(key)}`, near ? `Did you mean '${near}'?` : shape);
    }
    if (declared.description !== undefined && typeof declared.description !== "string") {
      return invalid("SCHEMA_INVALID", `The 'description' of def '${name}' must be a string.`, `${path}/description`, shape);
    }
    if (typeof declared.expr !== "string") {
      return invalid("SCHEMA_INVALID", `Def '${name}' has no expression in 'expr'.`, `${path}/expr`, shape);
    }
    const written = declared.params ?? [];
    if (!Array.isArray(written) || !written.every((param) => typeof param === "string")) {
      return invalid("SCHEMA_INVALID", `The 'params' of def '${name}' must be a list of names.`, `${path}/params`, shape);
    }
    params = written as string[];
    source = declared.expr;
    exprPath = `${path}/expr`;
  }

  for (const [index, param] of params.entries()) {
    const at = `${path}/params/${index}`;
    if (!NAME.test(param) || RESERVED_PARAMS.has(param)) {
      return invalid("DEF_PARAMETER", `'${param}' cannot name a parameter of def '${name}'.`, at, "Use a plain word that is no keyword or built-in name.");
    }
    if (params.indexOf(param) !== index) {
      return invalid("DEF_PARAMETER", `Def '${name}' declares the parameter '${param}' twice.`, at, "Name each parameter once.");
    }
  }

  let body: ExprNode;
  try {
    body = compileExpression(source);
  } catch (error) {
    return invalid("DEF_SYNTAX", `Invalid expression in def '${name}': ${(error as Error).message}`, exprPath, "Expression syntax is in spec/k1.ebnf; string literals use single quotes.");
  }

  const used = referencedNames(body).binds;
  for (const [index, param] of params.entries()) {
    if (used.has(param)) continue;
    return invalid("DEF_PARAMETER", `Def '${name}' never uses its parameter '${param}'.`, `${path}/params/${index}`, "Use it in 'expr', or remove it.");
  }
  return { name, isFunction, params, body, path, exprPath };
}

/** Why a def cannot be used the way it is written, or undefined when it can. */
export function misuse(def: Def, args: number | undefined): DefDiagnostic["code"] | undefined {
  if (args === undefined) return def.isFunction ? "DEF_NOT_CALLED" : undefined;
  if (!def.isFunction) return "DEF_NOT_A_FUNCTION";
  return args === def.params.length ? undefined : "DEF_ARGUMENTS";
}

export function misuseText(code: string, def: Def, args: number | undefined): { message: string; hint: string } {
  const call = `${def.name}(${def.params.join(", ")})`;
  if (code === "DEF_NOT_CALLED") {
    return { message: `Def '${def.name}' is a function and is not called.`, hint: `Write ${call}.` };
  }
  if (code === "DEF_NOT_A_FUNCTION") {
    return { message: `Def '${def.name}' is an expression, not a function.`, hint: `Write ${def.name} without parentheses.` };
  }
  return {
    message: `Def '${def.name}' takes ${def.params.length} argument(s), and ${args} were given.`,
    hint: `Write ${call}.`,
  };
}

function checkUses(def: Def, table: ReadonlyMap<string, Def>, diagnostics: DefDiagnostic[]): void {
  const { binds, calls } = referencedNames(def.body);
  const report = (other: Def, args: number | undefined) => {
    const code = misuse(other, args);
    if (!code) return;
    const text = misuseText(code, other, args);
    diagnostics.push({ code, message: `${text.message} (in def '${def.name}')`, path: def.exprPath, hint: text.hint });
  };
  for (const name of binds) {
    const other = def.params.includes(name) ? undefined : table.get(name);
    if (other) report(other, undefined);
  }
  for (const [name, counts] of calls) {
    const other = table.get(name);
    if (other) counts.forEach((args) => report(other, args));
  }
}

/** The defs that the body of `def` uses. */
export function dependencies(def: Def, table: ReadonlyMap<string, Def>): string[] {
  const { binds, calls } = referencedNames(def.body);
  const used = [...binds].filter((name) => !def.params.includes(name));
  return [...used, ...calls.keys()].filter((name) => table.has(name));
}

function checkCycles(table: ReadonlyMap<string, Def>, diagnostics: DefDiagnostic[]): void {
  const done = new Map<string, number>();
  const stack: string[] = [];
  // The length of the longest chain below a def, or undefined when the walk was refused.
  const visit = (name: string): number | undefined => {
    const known = done.get(name);
    if (known !== undefined) return known;
    const at = stack.indexOf(name);
    if (at >= 0) {
      const cycle = [...stack.slice(at), name];
      diagnostics.push({
        code: "DEF_RECURSIVE",
        message: `Def '${name}' is recursive: ${cycle.join(" -> ")}.`,
        path: table.get(name)!.exprPath,
        hint: "A def may use other defs, never itself. The compiler replaces each use with the expression.",
      });
      return undefined;
    }
    if (stack.length >= MAX_CHAIN) {
      diagnostics.push({
        code: "DEF_TOO_COMPLEX",
        message: `Defs use defs more than ${MAX_CHAIN} deep, at '${name}'.`,
        path: table.get(name)!.exprPath,
        hint: "Flatten the chain.",
      });
      return undefined;
    }
    stack.push(name);
    let length = 0;
    for (const next of dependencies(table.get(name)!, table)) {
      const below = visit(next);
      if (below === undefined) {
        stack.pop();
        done.set(name, 0);
        return undefined;
      }
      length = Math.max(length, below + 1);
    }
    stack.pop();
    done.set(name, length);
    return length;
  };
  for (const name of table.keys()) visit(name);
}
