/**
 * Resolution of `defs` (PLAN.md §7.5, ADR-0067)
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 *
 * Every use of a def is replaced by its expression, on the syntax tree, so precedence and names
 * stay what the author meant. The stages after this one, every engine and every projection see
 * an ordinary model, and the IR never holds a def (ADR-0011).
 */

import { compileExpression, ExprNode, K1_FUNCTIONS, K1_OPERATORS, K1_ROW_AGGREGATES, printExpression } from "@kerangka/k1";
import { pointer, suggestion } from "./diagnostics.js";
import { Fields, objectTypes, recordFields, Shared, Site, visitExpressions } from "./def-sites.js";
import {
  collectDefs,
  Def,
  DefDiagnostic,
  DefSource,
  dependencies,
  EXPRESSION_ROOTS,
  misuse,
  misuseText,
  referencedNames,
  rootOf,
} from "./def-table.js";
import type { ResolvedPackage } from "./packages/resolver.js";
import type { CompilerDiagnostic, RawKerangkaDocument } from "./types.js";
import type { LoadedContext } from "./workspace.js";

export type { DefSource } from "./def-table.js";

export interface DefResolution {
  document: RawKerangkaDocument;
  traits: Record<string, unknown>;
  /** The types of packages. */
  types: Record<string, unknown>;
  diagnostics: DefDiagnostic[];
  /** The defs that stood at each path. */
  uses: Map<string, string[]>;
}

/** Nodes built while one expression is expanded. It ends defs that double each other early. */
const MAX_BUILT = 1000;
const CALL_NAME = /^[A-Za-z_]\w*$/;
/** What the engines take for a reference, and not for a word, in a default or a policy value. */
const SCOPED_PATH = /^(event|eventMetadata|record|state|data|user|actor|input)\./;
const STORED_NAMES = ["id", "createdAt", "updatedAt", "createdBy", "updatedBy", "version", "deleted", "deletedAt", "deletedBy"];
/** Roots that keep their meaning when an argument moves into a row. */
const DOTTED_ROOTS = new Set(["user", "state", "data"]);

class DefError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly hint: string
  ) {
    super(message);
  }
}

interface Argument {
  node: ExprNode;
  /** How many rows deep the argument was written. */
  depth: number;
}

interface Frame {
  params: ReadonlyMap<string, Argument>;
  /** The def whose body this is; undefined for what the author wrote at the site. */
  from?: string;
}

/** A name that a def brought to the site. */
interface Brought {
  name: string;
  call: boolean;
  from: string;
  row?: Fields;
  inRow: boolean;
}

/** The expansion of one expression. */
class Expansion {
  readonly used = new Set<string>();
  readonly brought: Brought[] = [];
  /** The shapes of the rows that were entered. */
  readonly shapes: Fields[] = [];
  private built = 0;
  /** The fields of the rows entered so far; undefined where their shape is not known. */
  private readonly rows: (Fields | undefined)[] = [];

  constructor(
    private readonly table: ReadonlyMap<string, Def>,
    private readonly record: Fields | undefined,
    private readonly rowFields: (name: string) => Fields | undefined
  ) {}

  expand(node: ExprNode, frame: Frame): ExprNode {
    this.count(1);
    if ("$bind" in node) return this.bind(node.$bind, frame);
    if (!("$expr" in node)) return node;

    const def = this.table.get(node.$expr);
    if (def) return this.call(def, node.args, frame);

    this.note(node.$expr, true, frame);
    const [list, perRow, ...rest] = node.args;
    if (K1_ROW_AGGREGATES.includes(node.$expr) && list && perRow) {
      const over = this.expand(list, frame);
      const row = this.fieldsOfRows(over);
      if (row) this.shapes.push(row);
      this.rows.push(row);
      let inside: ExprNode;
      try {
        inside = this.expand(perRow, frame);
      } finally {
        this.rows.pop();
      }
      return { $expr: node.$expr, args: [over, inside, ...rest.map((arg) => this.expand(arg, frame))] };
    }
    return { $expr: node.$expr, args: node.args.map((arg) => this.expand(arg, frame)) };
  }

  private call(def: Def, args: ExprNode[], frame: Frame): ExprNode {
    this.check(def, args.length);
    this.used.add(def.name);
    const passed = args.map((arg) => ({ node: this.expand(arg, frame), depth: this.rows.length }));
    const params = new Map(def.params.map((param, i) => [param, passed[i]!]));
    return this.expand(def.body, { params, from: def.name });
  }

  private bind(path: string, frame: Frame): ExprNode {
    const root = rootOf(path);
    const member = path.slice(root.length);

    const argument = frame.params.get(root);
    if (argument) {
      this.count(size(argument.node));
      return this.withMember(this.moved(argument, root, frame), member, root);
    }

    const def = this.table.get(root);
    if (def) {
      this.check(def, undefined);
      this.used.add(def.name);
      return this.withMember(this.expand(def.body, { params: new Map(), from: def.name }), member, root);
    }

    this.note(root, false, frame);
    return { $bind: path };
  }

  private check(def: Def, args: number | undefined): void {
    const code = misuse(def, args);
    if (!code) return;
    const text = misuseText(code, def, args);
    throw new DefError(code, text.message, text.hint);
  }

  private note(name: string, call: boolean, frame: Frame): void {
    if (frame.from === undefined) return;
    this.brought.push({ name, call, from: frame.from, row: this.rows[this.rows.length - 1], inRow: this.rows.length > 0 });
  }

  /**
   * The argument as it reads where the parameter stands. Inside a row a bare name is a field of
   * the row, so a name of the record that moves in there is written `record.<name>`.
   */
  private moved(argument: Argument, param: string, frame: Frame): ExprNode {
    if (this.rows.length === argument.depth) return argument.node;
    if (argument.depth === 0) return qualify(argument.node);
    if (qualify(argument.node) === argument.node) return argument.node;
    throw new DefError(
      "DEF_CAPTURE",
      `Def '${frame.from}' uses '${param}' inside a row of its own, where the names of the row passed to it cannot be written.`,
      "Pass a field of the record, a literal or an input, or write the expression out."
    );
  }

  private withMember(node: ExprNode, member: string, name: string): ExprNode {
    if (member === "") return node;
    if ("$bind" in node) return { $bind: `${node.$bind}${member}` };
    throw new DefError("DEF_NOT_A_PATH", `'${name}${member}' reads a member of '${name}', which is not a path.`, "Use a member of a record or an input only.");
  }

  private fieldsOfRows(list: ExprNode): Fields | undefined {
    if (!("$bind" in list)) return undefined;
    const name = list.$bind.replace(/^record\./, "");
    const fields = this.rows.length > 0 && !list.$bind.startsWith("record.") ? this.rows[this.rows.length - 1] : this.record;
    const element = fields?.[name]?.element;
    const target = element?.target ?? element?.type;
    return target === undefined ? undefined : this.rowFields(target);
  }

  private count(nodes: number): void {
    this.built += nodes;
    if (this.built > MAX_BUILT) throw tooComplex("Its expansion grows without end in sight.");
  }
}

function tooComplex(why: string): DefError {
  return new DefError("DEF_TOO_COMPLEX", `The expression with its defs written out is too large. ${why}`, "Compute a part in a field, and use the field.");
}

function size(node: ExprNode): number {
  return "$expr" in node ? node.args.reduce((total, arg) => total + size(arg), 1) : 1;
}

/** The same node, or a copy where each name of the record is written `record.<name>`. */
function qualify(node: ExprNode): ExprNode {
  if ("$bind" in node) {
    const root = rootOf(node.$bind);
    const explicit = EXPRESSION_ROOTS.includes(root) || (DOTTED_ROOTS.has(root) && node.$bind !== root);
    return explicit ? node : { $bind: `record.${node.$bind}` };
  }
  if (!("$expr" in node)) return node;
  // The second argument of a row aggregate names its own rows.
  const perRow = K1_ROW_AGGREGATES.includes(node.$expr) ? 1 : -1;
  const args = node.args.map((arg, i) => (i === perRow ? arg : qualify(arg)));
  return args.every((arg, i) => arg === node.args[i]) ? node : { $expr: node.$expr, args };
}

/** Whether an expression calls a def or names one. */
function mentions(node: ExprNode, table: ReadonlyMap<string, Def>): { any: boolean; call: boolean } {
  if ("$bind" in node) return { any: table.has(rootOf(node.$bind)), call: false };
  if (!("$expr" in node)) return { any: false, call: false };
  const inner = node.args.map((arg) => mentions(arg, table));
  const call = table.has(node.$expr) || inner.some((found) => found.call);
  return { any: call || inner.some((found) => found.any), call };
}

/** Bare names of an expression that no field, def or built-in root explains. */
function unexplained(node: ExprNode, site: Site, table: ReadonlyMap<string, Def>): boolean {
  if ("$bind" in node) {
    const root = rootOf(node.$bind);
    return !table.has(root) && !knows(site.record!.fields, site.extra, root);
  }
  if (!("$expr" in node)) return false;
  // The names of a row are not looked into here.
  const perRow = K1_ROW_AGGREGATES.includes(node.$expr) ? 1 : -1;
  return node.args.some((arg, i) => i !== perRow && unexplained(arg, site, table));
}

function knows(fields: Fields, extra: readonly string[] | undefined, name: string): boolean {
  return name in fields || STORED_NAMES.includes(name) || EXPRESSION_ROOTS.includes(name) || name === "user" || (extra?.includes(name) ?? false);
}

interface Model {
  table: ReadonlyMap<string, Def>;
  /** The fields of the entities and the object types. */
  records: ReadonlyMap<string, Fields>;
  decisions: readonly string[];
  tenantField?: string;
  diagnostics: DefDiagnostic[];
  uses: Map<string, string[]>;
}

/** Expand what stands at one site, or report why it cannot be, and say what to put there. */
function resolveSite(text: string, site: Site, model: Model): { value: unknown } | undefined {
  const written = text.trim();
  // A cell or a value in quotes is that text (spec/semantics/cells.md).
  if (site.kind !== "expression" && /^(".*"|'.*')$/s.test(written)) return undefined;
  let ast: ExprNode;
  try {
    ast = compileExpression(written);
  } catch {
    return undefined; // text, or an error that the place reports itself
  }
  const found = mentions(ast, model.table);
  if (!found.any) return undefined;

  const report = (code: string, message: string, hint: string) => {
    model.diagnostics.push({ code, message, path: site.path, hint });
    return undefined;
  };

  const bare = "$bind" in ast ? model.table.get(ast.$bind) : undefined;
  if (bare) {
    if (site.words?.includes(bare.name)) {
      return report(
        "DEF_AMBIGUOUS",
        `'${bare.name}' is both a def and a value of this field.`,
        `Write "'${bare.name}'" for the value, or rename the def.`
      );
    }
    if (site.textual) return undefined;
  }
  // In a default or a policy value only a call is computed: a path or `a - b` is text there.
  const computedAsWritten = "$expr" in ast && CALL_NAME.test(ast.$expr);
  if (site.kind === "value" && !bare && !found.call && !computedAsWritten) return undefined;
  if (site.kind === "cell" && !found.call && !bare && site.record && unexplained(ast, site, model.table) && !/\s/.test(written)) {
    return undefined; // a code such as "INV-o-1", not a subtraction
  }

  const expansion = new Expansion(model.table, site.record?.fields, (name) => model.records.get(name));
  let result: ExprNode;
  try {
    result = expansion.expand(ast, { params: new Map() });
    if ("$expr" in result && result.$expr === "-" && result.args.length === 1) {
      const [only] = result.args;
      if (only && "literal" in only && typeof only.literal === "number") result = { literal: -only.literal };
    }
    printedWithinLimits(result);
  } catch (error) {
    if (!(error instanceof DefError)) throw error;
    return report(error.code, error.message, error.hint);
  }

  const used = [...expansion.used];
  model.uses.set(site.path, used);
  for (const name of used) {
    const holder = [site.record?.fields, ...expansion.shapes].find((fields) => fields && name in fields);
    if (holder || name === model.tenantField) {
      return report(
        "DEF_NAME_CONFLICT",
        `'${name}' is a def and also a field of ${site.record?.label ?? "the record"}${holder === site.record?.fields ? "" : " or of its rows"}.`,
        "Rename the def or the field, so the name says which one is meant."
      );
    }
  }

  if (!site.validated && site.record) checkBrought(expansion.brought, site, model, report);

  if ("literal" in result) {
    const value = result.literal;
    if (site.kind === "expression" || (site.kind === "cell" && typeof value === "string")) return { value: printExpression(result) };
    return { value };
  }
  if (site.kind === "value") {
    const computed = "$bind" in result ? SCOPED_PATH.test(result.$bind) : CALL_NAME.test((result as { $expr: string }).$expr);
    if (!computed) {
      return report(
        "DEF_UNSUPPORTED",
        `Def ${used.map((name) => `'${name}'`).join(", ")} expands to '${printExpression(result)}', which is read here as text.`,
        "A default or a policy value is computed when it is a call, such as addDays(today(), 3), or a path such as event.data.id."
      );
    }
  }
  return { value: printExpression(result) };
}

/** An expression is parsed again by the compiler or by an engine, so it is held to the limits of K1. */
function printedWithinLimits(node: ExprNode): void {
  try {
    compileExpression(printExpression(node));
  } catch (error) {
    throw tooComplex((error as Error).message);
  }
}

/** Unknown names that a def brought to a place nothing else checks, such as a permission condition. */
function checkBrought(
  brought: readonly Brought[],
  site: Site,
  model: Model,
  report: (code: string, message: string, hint: string) => void
): void {
  const functions = [...K1_FUNCTIONS, ...model.decisions];
  for (const { name, call, from, row, inRow } of brought) {
    if (call) {
      if (functions.includes(name) || K1_OPERATORS.includes(name)) continue;
      report("UNKNOWN_FUNCTION", `Unknown function '${name}' (in def '${from}')`, suggestion(name, functions, "functions and decision tables"));
      continue;
    }
    if (inRow && !row) continue;
    const fields = row ?? site.record!.fields;
    if (knows(fields, site.extra, name) || name === model.tenantField) continue;
    report("UNKNOWN_FIELD", `'${name}' in def '${from}' is not a field of ${site.record!.label}`, suggestion(name, Object.keys(fields), "fields"));
  }
}

/** Every place that may declare defs. */
export function declaredDefs(
  doc: RawKerangkaDocument,
  contexts: Record<string, LoadedContext>,
  packages: Record<string, ResolvedPackage>
): DefSource[] {
  return [
    { label: "the document", path: pointer("defs"), defs: doc.defs },
    ...Object.values(contexts).map((context) => ({
      label: `context '${context.name}'`,
      path: pointer("contexts", context.name, "defs"),
      defs: context.def.defs,
    })),
    ...Object.entries(packages).map(([name, resolved]) => ({
      label: `package '${name}'`,
      path: pointer("packages", name, "defs"),
      defs: resolved.manifest.defs,
    })),
  ];
}

/** Replace every use of a def in the document and in what it shares. The arguments are not changed. */
export function resolveDefs(
  doc: RawKerangkaDocument,
  shared: Shared,
  sources: readonly DefSource[]
): DefResolution {
  const untouched = { document: doc, ...shared, diagnostics: [], uses: new Map<string, string[]>() };
  if (sources.every((source) => source.defs === undefined)) return untouched;

  const decisions = Object.keys(doc.decisions ?? {});
  const tenantField = doc.multitenancy && (doc.multitenancy.field ?? "tenantId");
  const { table, diagnostics } = collectDefs(sources, { decisions, tenantField });
  if (diagnostics.length > 0 || table.size === 0) return { ...untouched, diagnostics };

  const document = structuredClone(doc);
  // Each name is copied on its own: a package trait stands under several names.
  const traits = Object.fromEntries(Object.entries(shared.traits).map(([name, trait]) => [name, structuredClone(trait)]));
  // A type that stands under several names stays one type, which is how the compiler tells.
  const copies: Shared = { traits, types: structuredClone(shared.types) };
  const model: Model = {
    table,
    records: new Map(
      [...objectTypes(document, copies), ...Object.entries(document.entities ?? {})].map(([name, record]) => [
        name,
        recordFields(record, document, copies),
      ])
    ),
    decisions,
    tenantField,
    diagnostics,
    uses: new Map(),
  };
  visitExpressions(document, copies, (text, site) => resolveSite(text, site, model));
  return { document, ...copies, diagnostics, uses: model.uses };
}

/** Say which defs were written out, on a finding about an expression that used any. */
export function nameDefs(diagnostics: CompilerDiagnostic[], uses: ReadonlyMap<string, string[]>): void {
  for (const diagnostic of diagnostics) {
    if (diagnostic.code.startsWith("DEF_") || diagnostic.message.includes("in def '")) continue;
    for (const [path, defs] of uses) {
      if (diagnostic.path !== path && !diagnostic.path?.startsWith(`${path}/`)) continue;
      diagnostic.message += ` (in the expansion of def ${defs.map((name) => `'${name}'`).join(", ")})`;
      break;
    }
  }
}

export interface DefUsage {
  /** The defs a model reads, itself or through a def that it reads. */
  used: Set<string>;
  /** The expressions that use a def, as their author wrote them, by path. */
  written: Map<string, ExprNode>;
}

/** What a document and its contexts use, for the lint of unused defs and of expression size. */
export function defUsage(
  documents: readonly Record<string, unknown>[],
  table: ReadonlyMap<string, Def>
): DefUsage {
  const used = new Set<string>();
  const written = new Map<string, ExprNode>();
  const reach = (name: string): void => {
    const def = table.get(name);
    if (!def || used.has(name)) return;
    used.add(name);
    dependencies(def, table).forEach(reach);
  };
  const read = (text: string): ExprNode | undefined => {
    let ast: ExprNode;
    try {
      ast = compileExpression(text.trim());
    } catch {
      return undefined; // text
    }
    if (!mentions(ast, table).any) return undefined;
    const { binds, calls } = referencedNames(ast);
    [...binds, ...calls.keys()].forEach(reach);
    return ast;
  };

  const traits = Object.assign({}, ...documents.map((doc) => doc.traits ?? {})) as Record<string, unknown>;
  for (const doc of documents) {
    const copy = structuredClone(doc);
    visitExpressions(copy, { traits: structuredClone(traits), types: {} }, (text, site) => {
      const ast = read(text);
      if (ast) written.set(site.path, ast);
      return undefined;
    });
    // A template takes expressions as arguments, under a shape of its own.
    templateArguments(doc).forEach(read);
  }
  return { used, written };
}

function templateArguments(value: unknown, inside = false): string[] {
  if (typeof value === "string") return inside ? [value] : [];
  if (value === null || typeof value !== "object") return [];
  const instance = "use" in value && "with" in value;
  return Object.entries(value).flatMap(([key, entry]) => templateArguments(entry, inside || (instance && key === "with")));
}
