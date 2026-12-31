/**
 * Kerangka TypeScript Reference Engine Core
 * Specification Version: 0.2
 * Status: Draft
 * License: Apache-2.0
 */

import { filterForRoles } from "./read-scope.js";
import { decideWrite, hasProperty, sameValue, snakeCase, type WriteContext, type WriteDecision } from "./write-boundary.js";
import {
  evaluate,
  compileExpression,
  ExprNode,
  addDuration,
  parseInstant,
  getNextCronRun,
  K1EvaluationError,
  Decimal,
  compareNumeric,
  decimalText,
  exactDecimal,
  isNumeric,
  sameScalar,
  type Numeric,
  withoutDecimals,
} from "@kerangka/k1";
import type { FileRefVerifier } from "@kerangka/ports";
import {
  ActorContext,
  KpiDefinition,
  KpiOutcome,
  KpiSource,
  ReadScope,
  AvailableOperation,
  CanResult,
  CloudEvent,
  CreatedRecord,
  CreatedRecordsDecision,
  DecisionHitPolicy,
  DecisionResult,
  DecisionRule,
  DecisionRow,
  DecisionTableDef,
  DeclarativeExample,
  Effect,
  ExecutionPlan,
  ExecutionResult,
  ExecutionTrace,
  NewRecordContext,
  NewRecordDecision,
  PolicyInvocation,
  QueryPlan,
  ReactionResult,
  RunOptions,
  ScheduledTrigger,
  TraceStep,
  ValidationErrorItem,
  ValidationResult,
  EngineOptions,
} from "./types.js";

interface NormalizedArgs {
  entityName: string;
  opName: string;
  record: Record<string, unknown>;
  input: Record<string, unknown>;
  actor?: ActorContext;
  options: RunOptions;
}

const RUN_OPTIONS = new Set<string>(["now", "trace", "eventSource", "idempotencyKey"] satisfies (keyof RunOptions)[]);

/**
 * The arguments that follow the record: `(input, actor, options)`.
 *
 * What comes first is the input, whatever it holds. The input of a request is what its caller wrote,
 * so one that has `roles` in it names no actor, also where nothing follows it.
 */
function afterRecord(rest: unknown[]): Pick<NormalizedArgs, "input" | "actor" | "options"> {
  const [first, second, third] = rest;
  const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !(value instanceof Date);
  const optionsOf = (value: unknown): RunOptions =>
    typeof value === "string" || value instanceof Date ? { now: value } : isObject(value) ? value : {};

  const input = isObject(first) ? first : {};
  // Options may stand where the actor does. An actor that has no roles is still one.
  const actorGiven = isObject(second) && (rest.length > 2 || !Object.keys(second).every((name) => RUN_OPTIONS.has(name)));
  if (actorGiven) return { input, actor: second, options: optionsOf(third) };
  return { input, actor: undefined, options: { ...optionsOf(second), ...optionsOf(third) } };
}

/** How deep `if` and `transition` statements may nest before the model is refused. */
const MAX_STATEMENT_DEPTH = 8;

/** The operations every entity has. An action of the same name is that operation, as the model wants it. */
const BUILT_IN_WRITES: ReadonlySet<string> = new Set(["create", "update", "delete"]);

/**
 * Whether an actor may run what names these roles. Without `roles` everyone may; an empty list lets
 * nobody, as it does in `permissions` (ADR-0044), and so does what is no list.
 */
function holdsRole(required: unknown, held: readonly string[] | undefined): boolean {
  if (required === undefined || required === null) return true;
  return Array.isArray(required) && required.some((role) => held?.includes(role) ?? false);
}

/** What `permissions` of a field decide. */
export type FieldOperation = "create" | "read" | "update";

/** The statements that change the record they run on. */
const OWN_WRITES = ["set", "append", "remove", "transition"];

/** Whether statements, or those inside them, change the record they run on. */
function changesOwnRecord(statements: unknown): boolean {
  return (
    Array.isArray(statements) &&
    statements.some(
      (statement) =>
        isPlainRecord(statement) &&
        (OWN_WRITES.some((verb) => statement[verb] !== undefined) ||
          changesOwnRecord(statement.then) ||
          changesOwnRecord(statement.else)),
    )
  );
}

interface StatementContext {
  entityName: string;
  opName: string;
  /** The working record, mutated in place so later statements see earlier ones. */
  record: Record<string, unknown>;
  workingRecord: Record<string, unknown>;
  input: Record<string, unknown>;
  actor?: ActorContext;
  nowIso: string;
  events: CloudEvent[];
  effects: Effect[];
}

/** The field types a blank string is no value of: for these, "" means the field was left empty. */
const BLANK_IS_ABSENT = new Set([
  "int", "integer", "float", "number", "double", "decimal", "bool", "boolean",
  "date", "datetime", "instant", "time", "email", "url", "uuid", "enum", "ref", "file",
]);

/** The types of a field that hold a number. */
const NUMBER_TYPES = new Set(["int", "integer", "float", "number", "double", "decimal"]);

/** A decision cell that names a range, such as `[0..100)` or `[-5 .. 5]`. */
const DECISION_RANGE = /^([[(])\s*(-?[0-9.]+)\s*\.\.\s*(-?[0-9.]+)\s*([\])])$/;

/** The JSON string form of a decimal (spec/semantics/numbers.md §2.1). */
const DECIMAL_WIRE = /^-?\d+(\.\d+)?$/;

/** The declared scale of a decimal field, from a compiled field or a shorthand string. */
function decimalScale(def: unknown): number | undefined {
  if (isPlainRecord(def) && typeof def.scale === "number") return def.scale;
  if (typeof def === "string") {
    const match = /decimal\(\d+,(\d+)\)/.exec(def);
    if (match) return parseInt(match[1]!, 10);
  }
  return undefined;
}

/**
 * The wire form of a decimal field, rounded HALF_EVEN at the declared scale (`300` at scale 2 is
 * `"300.00"`). A string that fits the scale, or that `validate` would refuse, stays as it is.
 */
function decimalWire(value: unknown, scale: number | undefined): unknown {
  const places = scale !== undefined && Number.isInteger(scale) && scale >= 0 ? scale : undefined;
  if (isNumeric(value)) return decimalText(value, places);
  if (typeof value !== "string" || places === undefined || !DECIMAL_WIRE.test(value)) return value;
  const fraction = value.split(".")[1] ?? "";
  const exact = fraction.length > places ? exactDecimal(value) : undefined;
  return exact === undefined ? value : decimalText(exact, places);
}

/** The field types that hold a binary float by declaration, so their values stay numbers. */
const FLOAT_TYPES = new Set(["float", "number", "double"]);

/** A computed value in the form its field holds: a float is a number, however many digits it has. */
function heldBy(def: unknown, value: unknown): unknown {
  return value instanceof Decimal && FLOAT_TYPES.has(fieldTypeName(def) ?? "") ? Number(value) : value;
}

/** Embedded entities may nest; a self-referencing one must not recurse forever. */
const MAX_DECODE_DEPTH = 16;

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The type name of a compiled field (`{ type }`) or of a value type's shorthand (`"decimal(12,2)!"`). */
function fieldTypeName(def: unknown): string | undefined {
  if (typeof def === "string") return /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(def)?.[1];
  if (isPlainRecord(def) && typeof def.type === "string") return def.type;
  return undefined;
}

/** Whether `year-month-day` is a day on the calendar, so `2026-02-30` is not. */
function isCalendarDay(year: number, month: number, day: number): boolean {
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

/**
 * What a `date`, `datetime` or `instant` field must look like on the wire (spec/semantics/temporal.md
 * section 2): a date is `YYYY-MM-DD`, an instant is `YYYY-MM-DDTHH:MM:SS`, optional fraction, then
 * `Z`. Returns the form the value should have, or `undefined` when it already has it. A `Date`
 * object passes: SQL adapters hand one back for a stored column, and it is a valid instant.
 */
function temporalProblem(type: string, value: unknown): string | undefined {
  if (type !== "date" && type !== "datetime" && type !== "instant") return undefined;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "a valid date" : undefined;
  const expected = type === "date"
    ? 'a date written YYYY-MM-DD, such as "2026-12-06"'
    : 'a UTC datetime written YYYY-MM-DDTHH:MM:SSZ, such as "2026-12-06T04:50:10.000Z"';
  if (typeof value !== "string") return expected;
  const match = type === "date"
    ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
    : /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.\d{1,9})?Z$/.exec(value);
  if (!match || !isCalendarDay(Number(match[1]), Number(match[2]), Number(match[3]))) return expected;
  return undefined;
}

const INT_WIRE = /^-?\d+$/;
const EMAIL_SIMPLE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A hash of 32 hex digits or more as a UUID of version 8, the one for values of one's own (RFC 9562). */
function uuidOf(hash: string): string {
  const variant = ((parseInt(hash[16]!, 16) & 0x3) | 0x8).toString(16);
  return [hash.slice(0, 8), hash.slice(8, 12), `8${hash.slice(13, 16)}`, variant + hash.slice(17, 20), hash.slice(20, 32)].join("-");
}

/** The length of a string as spec/semantics/strings.md counts it: Unicode code points, not UTF-16 units. */
function codePointLength(text: string): number {
  let count = 0;
  for (const _ of text) count++;
  return count;
}

/** Whether `text` is an absolute `http` or `https` URL: what a `url` field is shown and followed as. */
function isWebUrl(text: string): boolean {
  if (/\s/.test(text)) return false;
  try {
    const url = new URL(text);
    return (url.protocol === "http:" || url.protocol === "https:") && url.hostname !== "";
  } catch {
    return false;
  }
}

/** What a bound on this value counts: the code points of a text, the items of a list. */
function sizeOf(type: string | undefined, value: unknown): { count: number; unit: "character" | "item" } | undefined {
  if (typeof value === "string" && (type === "string" || type === "text" || type === "email" || type === "url")) {
    return { count: codePointLength(value), unit: "character" };
  }
  if (Array.isArray(value) && type === "list") return { count: value.length, unit: "item" };
  return undefined;
}

interface ValueProblem {
  code: "TYPE_MISMATCH" | "INVALID_FORMAT";
  expected: string;
}

/**
 * A decision table that does not decide, thrown by `compute`. The field it computes has no value, so
 * the record cannot be stored. `can`, `plan` and `run` refuse with its code.
 */
export class DecisionError extends K1EvaluationError {}

const mismatch = (expected: string): ValueProblem => ({ code: "TYPE_MISMATCH", expected });
const badFormat = (expected: string): ValueProblem => ({ code: "INVALID_FORMAT", expected });

/** How many decision tables may ask one another before the answer is given up. */
const MAX_TABLES = 16;

export class Engine {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly ir: any;

  /** How many decision tables led to the one that is being asked. */
  private tablesAsked = 0;
  private readonly fileRefVerifier?: FileRefVerifier;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  constructor(ir: any, options: EngineOptions = {}) {
    this.ir = ir;
    this.fileRefVerifier = options.fileRefVerifier;
  }

  // ---------------------------------------------------------------------------
  // Internal Helpers
  // ---------------------------------------------------------------------------

  /**
   * Canonical IR keeps decision tables as `rows` keyed by column name
   * (ADR-0002, `spec/kir.schema.json`). Host-built tables may still pass `rules`.
   */
  private decisionRules(table: DecisionTableDef): DecisionRule[] {
    if (Array.isArray(table.rules)) {
      return table.rules;
    }
    const rows: DecisionRow[] = Array.isArray(table.rows) ? table.rows : [];
    return rows.map((row, index) => ({
      id: `row-${index + 1}`,
      inputs: table.inputs.map((col) => {
        const cell = row[col.name];
        return cell === undefined || cell === null ? "-" : (cell as string | number | boolean);
      }),
      outputs: Object.fromEntries(
        table.outputs.map((out) => [out.name, this.coerceCell(row[out.name], out.type)]),
      ),
    }));
  }

  /** A row cell is written as its literal JSON value; a CSV import may deliver a string. */
  private coerceCell(value: unknown, type?: string): unknown {
    if (value === undefined || value === null) return null;
    if (typeof value !== "string") return value;
    const declared = (type ?? "").toLowerCase();
    const numeric = /^(int|integer|number|decimal|numeric|float|double|money)/.test(declared);
    const isBoolean = /^(bool)/.test(declared);
    if (numeric && DECIMAL_WIRE.test(value.trim())) {
      return exactDecimal(value.trim()) ?? Number(value.trim());
    }
    if (isBoolean && /^(true|false)$/i.test(value.trim())) {
      return value.trim().toLowerCase() === "true";
    }
    return value;
  }

  /**
   * The one cell rule (spec/semantics/cells.md §2). A cell is computed only when it
   * unambiguously compiles to K1 and evaluates to a non-null value; otherwise it is a
   * literal, exactly as written. `set`, `emit.data`, action `run`, and decision-table
   * output cells all resolve through here, so the same text means the same thing
   * everywhere.
   */
  private resolveCell(
    value: unknown,
    record: Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ): unknown {
    if (value instanceof Decimal) return value;
    if (Array.isArray(value)) {
      return value.map((item) => this.resolveCell(item, record, extra));
    }
    if (value && typeof value === "object") {
      const obj = value as Record<string, unknown>;

      // A declared operation: `{ "operator": "multiply", "args": [ … ] }`.
      if (typeof obj.operator === "string") {
        const node = { $expr: obj.operator, args: this.cellArgs(obj, record, extra) };
        return this.evaluateCellNode(node as ExprNode, record, extra, value);
      }

      if ("literal" in obj) {
        return obj.literal;
      }
      if ("$bind" in obj || "$expr" in obj) {
        return this.evaluateCellNode(obj as unknown as ExprNode, record, extra, value);
      }

      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) {
        out[k] = this.resolveCell(v, record, extra);
      }
      return out;
    }
    if (typeof value !== "string") {
      return value;
    }

    const node = this.cellNode(value, record, extra);
    if (!node) {
      return value;
    }
    return this.evaluateCellNode(node, record, extra, value);
  }

  /** Compile a cell to an expression node, or `null` when it is plainly a literal. */
  private cellNode(
    value: unknown,
    record: Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ): ExprNode | null {
    if (value && typeof value === "object") {
      const obj = value as Record<string, unknown>;
      if ("literal" in obj) {
        return { literal: this.cellLiteral(obj.literal) };
      }
      if ("$bind" in obj || "$expr" in obj) {
        return obj as unknown as ExprNode;
      }
      if (typeof obj.path === "string" && Object.keys(obj).length === 1) {
        return { $bind: obj.path };
      }
      if (typeof obj.operator === "string") {
        return { $expr: obj.operator, args: this.cellArgs(obj, record, extra) };
      }
      return null;
    }
    if (typeof value !== "string") {
      return null;
    }

    const trimmed = value.trim();
    if (trimmed.length >= 2) {
      const first = trimmed[0];
      const last = trimmed[trimmed.length - 1];
      if ((first === "'" && last === "'") || (first === '"' && last === '"')) {
        return { literal: trimmed.slice(1, -1) };
      }
    }

    try {
      const node = compileExpression(trimmed);
      return "$bind" in node || "$expr" in node ? node : null;
    } catch {
      return null;
    }
  }

  /** A literal node accepts only JSON scalars; anything else stays a string. */
  private cellLiteral(value: unknown): string | number | boolean | null {
    if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      return value;
    }
    return JSON.stringify(value);
  }

  /** Compile each declared argument of an operation cell, a list or a single one, to an expression node. */
  private cellArgs(cell: Record<string, unknown>, record: Record<string, unknown>, extra: Record<string, unknown>): ExprNode[] {
    const declared = cell.args ?? cell.value ?? cell.path ?? [];
    return (Array.isArray(declared) ? declared : [declared]).map((arg: unknown) => {
      if (arg !== null && typeof arg === "object") {
        return this.cellNode(arg, record, extra) ?? { literal: null };
      }
      if (typeof arg === "number" || typeof arg === "boolean" || arg === null) {
        return { literal: arg };
      }
      if (arg === undefined) {
        return { literal: null };
      }
      if (typeof arg === "string") {
        return this.cellNode(arg, record, extra) ?? { literal: arg };
      }
      return { literal: null };
    });
  }

  private evaluateCellNode(
    node: ExprNode,
    record: Record<string, unknown>,
    extra: Record<string, unknown>,
    original: unknown,
  ): unknown {
    try {
      const value = evaluate(node, this.evalContext({ record, data: record, ...extra }));
      return value === null ? original : value;
    } catch (err) {
      // A table that does not decide refuses the operation, as it does in a computed field. The text
      // of the call is no answer of it.
      if (err instanceof DecisionError) throw err;
      return original;
    }
  }

  /**
   * `then[].emit.data` values are references into the record, not literals:
   * `{ "orderId": "id", "amount": "totalAmount" }` (PLAN.md 5.1).
   */
  private resolveEventData(
    data: unknown,
    record: Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ): unknown {
    return this.resolveCell(data, record, extra);
  }

  /**
   * A `with` cell is a literal unless it parses to a K1 operation. `issued` and `INV-o-1`
   * parse to a literal or nothing and stay as written; `concat(...)` and `now()` parse to a
   * call and are evaluated. Anything that fails to parse is a literal.
   */
  private asExpression(value: string): ExprNode | null {
    try {
      const node = compileExpression(value);
      if ("$bind" in node) {
        // `issued` parses as the bind `issued`; only a path rooted in the evaluation
        // context (`event.data.orderId`) is a reference rather than a literal word.
        return /^(event|eventMetadata|record|state|data|user|actor|input)\./.test(node.$bind) ? node : null;
      }
      if (!("$expr" in node)) return null;
      // `o-7` parses as the subtraction `o - 7`; only a named call such as `concat(...)`
      // or `now()` is an operation. A cell that is a value stays a value.
      return /^[A-Za-z_][A-Za-z0-9_.]*$/.test(node.$expr) ? node : null;
    } catch {
      return null;
    }
  }

  /**
   * Model-level functions callable from a K1 expression. Decision tables are the
   * built-in case (PLAN.md §5.8): `compute: "approverRouting(days)"`.
   */
  private decisionFunctions(now?: string | Date): Record<string, (args: unknown[]) => unknown> {
    const tables = (this.ir.decisions ?? {}) as Record<string, DecisionTableDef>;
    const fns: Record<string, (args: unknown[]) => unknown> = {};
    for (const name of Object.keys(tables)) {
      fns[name] = (args: unknown[]) => this.callDecision(name, args, now);
    }
    return fns;
  }

  /**
   * Decision-table output cells follow the same cell rule (spec/semantics/cells.md §2),
   * scoped to the row input plus `cell`/`value` for the column in question. A row may
   * therefore compute its output from the input that matched it, and a plain literal such
   * as `"auto"` still stays a literal.
   */
  private resolveDecisionOutputs(
    outputs: Record<string, unknown>,
    columns: { name: string; type?: string }[],
    input: Record<string, unknown>,
    now?: string | Date,
  ): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const col of columns) {
      const coerced = this.coerceCell(outputs[col.name], col.type);
      out[col.name] = this.resolveCell(coerced, input, {
        now,
        ...input,
        cell: input[col.name],
        value: input[col.name],
      });
    }
    for (const [k, v] of Object.entries(outputs)) {
      if (!(k in out)) {
        out[k] = this.coerceCell(v);
      }
    }
    return out;
  }

  private callDecision(name: string, args: unknown[], now?: string | Date): unknown {
    const table = (this.ir.decisions ?? {})[name] as DecisionTableDef | undefined;
    if (!table) {
      throw new DecisionError(`Unknown decision table '${name}'`, "DECISION_UNKNOWN");
    }
    if (this.tablesAsked >= MAX_TABLES) {
      throw new DecisionError(`Decision table '${name}' asks itself for its answer`, "DECISION_TOO_DEEP");
    }

    // Inputs arrive positionally and are bound in declared order (PLAN.md §5.8).
    const input: Record<string, unknown> = {};
    table.inputs.forEach((col, index) => {
      input[col.name] = args[index] ?? null;
    });

    this.tablesAsked += 1;
    let result: DecisionResult;
    try {
      result = this.decide(name, input, now);
    } finally {
      this.tablesAsked -= 1;
    }
    if (!result.matched || !result.outputs) {
      const code = result.code ?? "DECISION_NO_MATCH";
      throw new DecisionError(
        `${code}: ${result.error ?? `Decision table '${name}' matched no row`}`,
        code,
      );
    }

    // The one output of a table, or an object of several. A table that collects answers with a list.
    const [only, ...others] = table.outputs.map((out) => out.name);
    const answer = (outputs: Record<string, unknown>): unknown => (others.length === 0 ? outputs[only!] : outputs);
    return Array.isArray(result.outputs) ? result.outputs.map(answer) : answer(result.outputs);
  }

  /** Evaluation context with the model's decision tables bound as functions. */
  /**
   * The date a period is chosen by: the field the model names, or the date of the
   * call. A record keeps the rules that were valid when it happened, so this is
   * explicit input rather than whatever the clock says later (PLAN.md §5.12).
   */
  private effectiveDateOf(
    fieldName: string | undefined,
    source: Record<string, unknown>,
    now?: string | Date
  ): { value: unknown; error?: string } {
    if (!fieldName) {
      return { value: now ? (typeof now === "string" ? now : now.toISOString()) : new Date().toISOString() };
    }
    const value = source?.[fieldName];
    if (value === undefined || value === null || value === "") {
      return {
        value: undefined,
        error: `Field '${fieldName}' selects the effective date but the record has no value for it.`,
      };
    }
    return { value };
  }

  /**
   * The version whose period contains the effective date. Periods are half-open in
   * the sense §5.12 reads them: `validFrom` and `validTo` are both inclusive days, a
   * version without `validTo` ends the day before the next one starts, and a date
   * outside every period is an error rather than a silent fall-through — which is why
   * `keranga verify` rejects overlaps and gaps before a run can reach here.
   */
  private applicableVersion(
    versions: EffectiveVersion[],
    effective: { value: unknown; error?: string }
  ):
    | { version: EffectiveVersion; error?: undefined; code?: undefined }
    | { version?: undefined; error: string; code: string } {
    if (effective.error !== undefined) {
      return { error: effective.error, code: "EFFECTIVE_DATE_MISSING" };
    }

    const at = dayOf(effective.value);
    if (at === null) {
      return {
        error: `'${String(effective.value)}' is not a date, so no period can be selected.`,
        code: "EFFECTIVE_DATE_INVALID",
      };
    }

    const periods = versions;
    let applicable: EffectiveVersion | undefined;
    for (const version of periods) {
      const from = dayOf(version?.validFrom);
      if (from === null || at < from) continue;
      applicable = version;
    }

    if (applicable) {
      const to = dayOf(applicable.validTo);
      if (to !== null && at > to) {
        return {
          error: `No version covers ${isoDay(at)}; the closest one ended on ${isoDay(to)}.`,
          code: "EFFECTIVE_VERSION_GAP",
        };
      }
    } else {
      return {
        error: `No version covers ${isoDay(at)}; the first one starts on ${isoDay(dayOf(periods[0]?.validFrom) ?? at)}.`,
        code: "EFFECTIVE_VERSION_BEFORE_ORIGIN",
      };
    }

    return { version: applicable! };
  }

  private evalContext(base: Record<string, unknown>): Record<string, unknown> {
    return {
      ...base,
      functions: this.decisionFunctions(base.now as string | Date | undefined),
      $timezone: this.ir.meta?.timezone ?? "UTC",
    };
  }

  // ---------------------------------------------------------------------------
  // Wire decoding
  // ---------------------------------------------------------------------------

  /**
   * A decimal travels as a JSON string such as "150.00" (PLAN.md §9.1,
   * spec/semantics/numbers.md §2.1), and K1 compares and computes numbers. Handed the string,
   * `price > 0` was false (a guard failing closed on every spec-encoded record) and a
   * `>= 0` constraint never ran (failing open). Every record and input is read through this
   * before anything evaluates it. Numbers pass through, so callers that send numbers are
   * unaffected; a string that is not a decimal is left as it is, for `validate` to refuse.
   */
  decodeRecord(entityName: string, record: Record<string, unknown>): Record<string, unknown> {
    return withoutDecimals(this.exactRecord(entityName, record));
  }

  /**
   * The record as K1 computes with it, where a decimal that no number holds is a `Decimal`
   * (ADR-0057). That form stays inside the engine: every record it hands back is plain data.
   */
  private exactRecord(entityName: string, record: Record<string, unknown>): Record<string, unknown> {
    const fields = this.ir.entities?.[entityName]?.fields as Record<string, unknown> | undefined;
    return fields ? this.decodeFields(fields, record, 0) : record;
  }

  private decodeInput(entityName: string, opName: string, input: Record<string, unknown>): Record<string, unknown> {
    const defs = this.ir.entities?.[entityName]?.actions?.[opName]?.input as Record<string, unknown> | undefined;
    return defs ? this.decodeFields(defs, input, 0) : input;
  }

  private decodeFields(defs: Record<string, unknown>, value: Record<string, unknown>, depth: number): Record<string, unknown> {
    if (depth > MAX_DECODE_DEPTH || !isPlainRecord(value)) return value;
    const out: Record<string, unknown> = { ...value };
    for (const [name, def] of Object.entries(defs)) {
      if (out[name] === undefined || out[name] === null) continue;
      out[name] = this.decodeValue(def, out[name], depth + 1);
    }
    return out;
  }

  private decodeValue(def: unknown, value: unknown, depth: number): unknown {
    const type = fieldTypeName(def);
    if (value instanceof Decimal) return heldBy(def, value);
    // A form sends "" for a field it left empty. No value of these types is blank, a SQL column
    // of most of them refuses an empty string, and two blanks in a unique one would collide.
    if (value === "" && (BLANK_IS_ABSENT.has(type ?? "") || this.valueTypeOf(def))) return null;
    if (type === "decimal") {
      return typeof value === "string" ? (exactDecimal(value.trim()) ?? value) : value;
    }
    // An int may travel as a string (spec/semantics/types.md), and a form sends one. A whole
    // number inside the safe range becomes the number it names; anything else is left as it is,
    // for `validate` to refuse.
    if ((type === "int" || type === "integer") && typeof value === "string" && INT_WIRE.test(value.trim())) {
      const whole = Number(value.trim());
      return Number.isSafeInteger(whole) ? whole : value;
    }
    if (FLOAT_TYPES.has(type ?? "") && typeof value === "string" && DECIMAL_WIRE.test(value.trim())) {
      return Number(value.trim());
    }
    if (type === "list") {
      const element = (def as { element?: unknown }).element;
      return Array.isArray(value) && element !== undefined
        ? value.map((entry) => this.decodeValue(element, entry, depth + 1))
        : value;
    }
    // An embedded entity is written either as `ref(Line)` inside a list or by its name; a
    // value type (`Money`) by its name. A reference to a stored entity is an id: left alone.
    const target = type === "ref" ? (def as { target?: string }).target : type;
    if (!target || !isPlainRecord(value)) return value;
    const entity = this.ir.entities?.[target];
    if (entity) {
      return entity.embedded ? this.decodeFields(entity.fields ?? {}, value, depth) : value;
    }
    const valueType = this.ir.types?.[target];
    if (!valueType?.fields) return value;
    // The defaults of a type are filled in as a value is read, so that what is stored has them.
    const filled: Record<string, unknown> = { ...value };
    for (const [name, field] of Object.entries(valueType.fields as Record<string, { default?: unknown }>)) {
      if (filled[name] === undefined && field.default !== undefined) filled[name] = structuredClone(field.default);
    }
    return this.decodeFields(valueType.fields, filled, depth);
  }

  /**
   * The wire form of a record: a decimal field becomes a JSON string (spec/semantics/numbers.md
   * §2.1), formatted at its declared scale. This is the inverse of `decodeRecord` and belongs at
   * the output boundary — the caller's HTTP response — not inside `compute`, which guards and
   * validation still read as numbers.
   */
  encodeRecord(entityName: string, record: Record<string, unknown>): Record<string, unknown> {
    const fields = this.ir.entities?.[entityName]?.fields as Record<string, unknown> | undefined;
    return fields ? this.encodeFields(fields, record, 0) : record;
  }

  private encodeFields(defs: Record<string, unknown>, value: Record<string, unknown>, depth: number): Record<string, unknown> {
    if (depth > MAX_DECODE_DEPTH || !isPlainRecord(value)) return value;
    const out: Record<string, unknown> = { ...value };
    for (const [name, def] of Object.entries(defs)) {
      if (out[name] === undefined || out[name] === null) continue;
      out[name] = this.encodeValue(def, out[name], depth + 1);
    }
    return out;
  }

  private encodeValue(def: unknown, value: unknown, depth: number): unknown {
    const type = fieldTypeName(def);
    if (type === "decimal") return decimalWire(value, decimalScale(def));
    if (type === "list") {
      const element = (def as { element?: unknown }).element;
      return Array.isArray(value) && element !== undefined
        ? value.map((entry) => this.encodeValue(element, entry, depth + 1))
        : value;
    }
    const target = type === "ref" ? (def as { target?: string }).target : type;
    if (!target || !isPlainRecord(value)) return value;
    const entity = this.ir.entities?.[target];
    if (entity) {
      return entity.embedded ? this.encodeFields(entity.fields ?? {}, value, depth) : value;
    }
    const valueType = this.ir.types?.[target];
    return valueType?.fields ? this.encodeFields(valueType.fields, value, depth) : value;
  }

  private normalizeArgs(args: unknown[]): NormalizedArgs {
    const [first, second, third] = args;
    const objectOr = (value: unknown) => (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;

    let entityName = "";
    let opName = "";
    let record: Record<string, unknown> = {};
    let rest: unknown[] = [];

    if (typeof first === "string" && typeof second === "string") {
      // ("Invoice", "send", record, input, actor, options)
      entityName = first;
      opName = second;
      record = objectOr(third);
      rest = args.slice(3);
    } else if (typeof first === "string" && typeof second === "object" && typeof third === "string") {
      // ("Invoice", record, "send", input, actor, options)
      entityName = first;
      record = objectOr(second);
      opName = third;
      rest = args.slice(3);
    } else if (typeof first === "string") {
      // ("Invoice.send", record, input, actor, options)
      if (first.includes(".")) {
        const parts = first.split(".");
        entityName = parts[0]!;
        opName = parts.slice(1).join(".");
      } else {
        entityName = Object.keys(this.ir.entities ?? {})[0] ?? "";
        opName = first;
      }
      record = objectOr(second);
      rest = args.slice(2);
    }

    const { input, actor, options } = afterRecord(rest);
    return {
      entityName,
      opName,
      record: this.exactRecord(entityName, record),
      input: this.decodeInput(entityName, opName, input),
      actor,
      options,
    };
  }

  private createCloudEvent<T = unknown>(
    type: string,
    data: T,
    entityName: string,
    record: Record<string, unknown>,
    actor?: ActorContext,
    now?: string | Date,
    source?: string
  ): CloudEvent<T> {
    const nowIso = now ? new Date(now).toISOString() : new Date().toISOString();
    const id = `evt_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
    const src = source ?? `kerangka/${this.ir.app ?? "app"}/${entityName}`;
    const subject = record.id !== undefined ? String(record.id) : undefined;
    const tenantid = actor?.tenantId !== undefined ? String(actor.tenantId) : undefined;

    return {
      specversion: "1.0",
      id,
      source: src,
      type,
      name: type,
      time: nowIso,
      datacontenttype: "application/json",
      data,
      subject,
      tenantid,
    };
  }

  // ---------------------------------------------------------------------------
  // Computation & Validation
  // ---------------------------------------------------------------------------

  /**
   * Materializes declared field defaults without overwriting caller-provided values.
   * Literal defaults remain literals; expression defaults such as `today()` and `actor.id`
   * are evaluated in the same context used by the rest of the engine.
   */
  applyDefaults(
    entityName: string,
    record: Record<string, unknown>,
    actor?: ActorContext,
    now?: string | Date,
  ): Record<string, unknown> {
    const entity = this.ir.entities?.[entityName];
    if (!entity) return { ...record };

    const result = this.exactRecord(entityName, record);
    for (const [fieldName, fieldDef] of Object.entries(entity.fields ?? {})) {
      if (result[fieldName] !== undefined) continue;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const defaultValue = (fieldDef as any).default;
      if (defaultValue === undefined) continue;

      if (typeof defaultValue === "string") {
        const expression = this.asExpression(defaultValue);
        if (expression) {
          try {
            result[fieldName] = heldBy(fieldDef, evaluate(
              expression,
              this.evalContext({ record: result, data: result, actor, now }),
            ));
            continue;
          } catch {
            // Fall through to the declared string when an expression cannot be evaluated.
          }
        }
      }
      result[fieldName] = this.valueTypeOf(fieldDef) ? this.decodeValue(fieldDef, structuredClone(defaultValue), 0) : defaultValue;
    }
    return withoutDecimals(result);
  }

  /** The record with its computed fields. `now` is the moment they are computed at, the clock's by default. */
  compute(entityName: string, record: Record<string, unknown>, now?: string | Date): Record<string, unknown> {
    return withoutDecimals(this.exactlyComputed(entityName, record, now));
  }

  /**
   * Whether a condition, such as the `for` of a schedule, holds for a stored record. Its computed
   * fields are those of `now`, not those it was stored with. What cannot be evaluated throws.
   */
  matches(entityName: string, condition: string, record: Record<string, unknown>, options: { actor?: ActorContext; now?: string | Date } = {}): boolean {
    const computed = this.exactlyComputed(entityName, record, options.now);
    return evaluate(compileExpression(condition), this.evalContext({ record: computed, data: computed, ...options })) === true;
  }

  private exactlyComputed(
    entityName: string,
    record: Record<string, unknown>,
    now?: string | Date
  ): Record<string, unknown> {
    const entity = this.ir.entities?.[entityName];
    if (!entity) return { ...record };

    return this.computeFields(entity, this.exactRecord(entityName, record), now, 0);
  }

  /** The rows a record holds are computed first, so that its own fields read what they hold now. */
  private computeFields(
    owner: { fields?: Record<string, unknown>; computeOrder?: string[] },
    record: Record<string, unknown>,
    now: string | Date | undefined,
    depth: number
  ): Record<string, unknown> {
    const defs = owner.fields ?? {};
    const result = { ...record };
    if (depth <= MAX_DECODE_DEPTH) {
      for (const [name, def] of Object.entries(defs)) {
        if (result[name] === undefined || result[name] === null) continue;
        result[name] = this.computeRows(def, result[name], now, depth + 1);
      }
    }

    // A field that the order leaves out still comes after it, so that no value sent for it stays.
    const names = Object.keys(defs);
    for (const fieldName of owner.computeOrder ? new Set([...owner.computeOrder, ...names]) : names) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const f = defs[fieldName] as any;
      if (f?.compute && typeof f.compute === "object") {
        try {
          const val = evaluate(
            f.compute as ExprNode,
            this.evalContext({ record: result, data: result, now }),
          );
          result[fieldName] = heldBy(f, val);
        } catch (err) {
          // The value it came with may be the caller's, so it never stands in for the one that could
          // not be computed (ADR-0008, fail closed). A table that does not decide fails the operation;
          // after any other failure the field has no value, which validation then reports on.
          if (err instanceof DecisionError) {
            throw err;
          }
          result[fieldName] = null;
        }
      }
    }

    return result;
  }

  private computeRows(def: unknown, value: unknown, now: string | Date | undefined, depth: number): unknown {
    const type = fieldTypeName(def);
    if (type === "list") {
      const element = (def as { element?: unknown }).element;
      return Array.isArray(value) && element !== undefined
        ? value.map((entry) => this.computeRows(element, entry, now, depth + 1))
        : value;
    }
    const target = type === "ref" ? (def as { target?: string }).target : type;
    if (!target || !isPlainRecord(value)) return value;
    const entity = this.ir.entities?.[target];
    if (entity) return entity.embedded ? this.computeFields(entity, value, now, depth) : value;
    const valueType = this.valueTypeOf(def);
    return valueType ? this.computeFields(valueType, value, now, depth) : value;
  }

  /**
   * The field constraints of one record, or of one row of an embedded entity. A row's errors name
   * the field by its path (`lines.0.qty`), so a caller can tell which row broke which constraint.
   */
  private validateFields(
    defs: Record<string, unknown>,
    record: Record<string, unknown>,
    prefix: string,
    errors: ValidationErrorItem[],
    depth: number,
    now?: string | Date
  ): void {
    for (const [fieldName, fieldDef] of Object.entries(defs)) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const f = fieldDef as any;
      const val = record[fieldName];
      const path = `${prefix}${fieldName}`;

      if (f.required && (val === undefined || val === null || val === "")) {
        errors.push({
          field: path,
          message: `Field '${path}' is required`,
          code: "REQUIRED_FIELD",
        });
        continue;
      }

      if (val !== undefined && val !== null) this.validateValue(f, val, path, errors, depth, now);
    }
  }

  /** Checks one value, of a field or of an entry of a list, against the type and bounds it is declared with. */
  private validateValue(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    f: any,
    val: unknown,
    path: string,
    errors: ValidationErrorItem[],
    depth: number,
    now?: string | Date
  ): void {
    // Decoded above, so a decimal that is still not numeric was never one. Its min and
    // max below compare numbers only, so letting it through would skip them silently.
    if (f.type === "decimal" && !isNumeric(val)) {
      errors.push({
        field: path,
        message: `Field '${path}' must be a decimal number, such as "12.50"`,
        code: "INVALID_DECIMAL",
      });
      return;
    }
    // A blank is how a form says "no value": `required` above already treats it so.
    const temporal = val === "" ? undefined : temporalProblem(String(f.type), val);
    if (temporal) {
      errors.push({
        field: path,
        message: `Field '${path}' must be ${temporal}`,
        code: "TYPE_MISMATCH",
      });
      return;
    }
    // A value of the wrong type is reported as that, not as whatever the bounds below make
    // of it. A blank is no value (see `required`), so it is neither a type nor a bound.
    const wrong = val === "" ? undefined : this.valueProblem(f, val);
    if (wrong) {
      errors.push({
        field: path,
        message: `Field '${path}' must be ${wrong.expected}`,
        code: wrong.code,
      });
      return;
    }
    if (f.type === "file" && val !== "" && !this.hasVerifiedFileRef(val as string)) {
      errors.push({ field: path, message: `Field '${path}' does not reference an available file`, code: "REFERENCE_NOT_FOUND" });
      return;
    }
    const size = val === "" ? undefined : sizeOf(fieldTypeName(f), val);
    if (size !== undefined) {
      const unit = (count: number) => `${count} ${size.unit}${count === 1 ? "" : "s"}`;
      if (f.min !== undefined && size.count < f.min) {
        errors.push({
          field: path,
          message: `Field '${path}' must have at least ${unit(f.min)}`,
          code: "MIN_CONSTRAINT",
        });
      }
      if (f.max !== undefined && size.count > f.max) {
        errors.push({
          field: path,
          message: `Field '${path}' must have at most ${unit(f.max)}`,
          code: "MAX_CONSTRAINT",
        });
      }
    }
    if (f.min !== undefined && isNumeric(val) && compareNumeric(val, Number(f.min)) < 0) {
      errors.push({
        field: path,
        message: `Field '${path}' must be >= ${f.min}`,
        code: "MIN_CONSTRAINT",
      });
    }
    if (f.max !== undefined && isNumeric(val) && compareNumeric(val, Number(f.max)) > 0) {
      errors.push({
        field: path,
        message: `Field '${path}' must be <= ${f.max}`,
        code: "MAX_CONSTRAINT",
      });
    }
    if (f.type === "enum" && Array.isArray(f.values) && !f.values.includes(String(val))) {
      errors.push({
        field: path,
        message: `Field '${path}' must be one of: ${f.values.join(", ")}`,
        code: "INVALID_ENUM_VALUE",
      });
    }
    this.validateEmbedded(f, val, path, errors, depth, now);
  }

  /**
   * Whether a value is one of the field's type (PLAN.md section 9.1, spec/semantics/types.md): the
   * kind of JSON value it travels as, and for `email`, `url` and `uuid` the simple format check
   * that is specified. Returns what the value should have been, or `undefined` when it is fine.
   * A decimal, a date and an enum are checked by their own rules in `validateValue`.
   */
  private valueProblem(def: unknown, value: unknown): ValueProblem | undefined {
    const type = fieldTypeName(def);
    switch (type) {
      case "string":
      case "text":
        return typeof value === "string" ? undefined : mismatch("text");
      case "file":
        return typeof value === "string" && value.trim() !== ""
          ? undefined
          : mismatch("a file reference id");
      case "email":
        if (typeof value !== "string") return mismatch("text");
        return EMAIL_SIMPLE.test(value) ? undefined : badFormat('an email address, such as "name@example.com"');
      case "url":
        if (typeof value !== "string") return mismatch("text");
        return isWebUrl(value) ? undefined : badFormat('a web address starting with http:// or https://, such as "https://example.com"');
      case "uuid":
        if (typeof value !== "string") return mismatch("text");
        return UUID_SHAPE.test(value) ? undefined : badFormat('a UUID, such as "123e4567-e89b-12d3-a456-426614174000"');
      case "int":
      case "integer":
        return typeof value === "number" && Number.isSafeInteger(value)
          ? undefined
          : mismatch("a whole number between -9007199254740991 and 9007199254740991");
      case "float":
      case "number":
      case "double":
        return typeof value === "number" && Number.isFinite(value) ? undefined : mismatch("a number");
      case "boolean":
      case "bool":
        return typeof value === "boolean" ? undefined : mismatch("true or false");
      case "list":
        return Array.isArray(value) ? undefined : mismatch("a list");
      case "ref": {
        const target = (def as { target?: string }).target;
        if (target && this.ir.entities?.[target]?.embedded) {
          return isPlainRecord(value) ? undefined : mismatch("an object");
        }
        return typeof value === "string" || (typeof value === "number" && Number.isFinite(value))
          ? undefined
          : mismatch(`the key of a ${target ?? "referenced"} record`);
      }
      default: {
        if (!type) return undefined;
        const embedded = this.ir.entities?.[type]?.embedded || this.ir.types?.[type];
        return embedded && !isPlainRecord(value) ? mismatch("an object") : undefined;
      }
    }
  }

  /** Treat a verifier exception or an absent verifier as a denied reference. */
  private hasVerifiedFileRef(id: string): boolean {
    try {
      return this.fileRefVerifier?.verifyFileRef(id) === true;
    } catch {
      return false;
    }
  }

  /** The object type of `types` that a field, or an entry of a list, holds, if it holds one. */
  private valueTypeOf(def: unknown) {
    const type = fieldTypeName(def);
    const target = type === "ref" ? (def as { target?: string }).target : type;
    if (!target || this.ir.entities?.[target]) return undefined;
    const valueType = this.ir.types?.[target];
    return valueType?.fields ? { name: target, ...valueType } : undefined;
  }

  /**
   * A value of an object type (ADR-0066): nothing but its fields, each as declared, and then its
   * rules. A rule is only asked about a value whose fields hold, so that it cannot fail for them.
   */
  private validateTyped(
    type: NonNullable<ReturnType<Engine["valueTypeOf"]>>,
    value: Record<string, unknown>,
    path: string,
    errors: ValidationErrorItem[],
    depth: number,
    now?: string | Date
  ): void {
    const before = errors.length;
    // An IR of an older compiler has the fields as it was written, which nothing here reads.
    if (Object.values(type.fields).some((field) => typeof field === "string")) {
      errors.push({ field: path, message: `The type ${type.name} is not compiled; compile the model again`, code: "TYPE_UNSUPPORTED" });
      return;
    }
    for (const key of Object.keys(value)) {
      if (Object.hasOwn(type.fields, key) || value[key] === undefined) continue;
      errors.push({
        field: `${path}.${key}`,
        message: `Field '${path}.${key}' is not a field of ${type.name}`,
        code: "UNKNOWN_FIELD",
      });
    }
    this.validateFields(type.fields, value, `${path}.`, errors, depth + 1, now);
    if (errors.length > before) return;
    this.checkConditions(type, value, path, errors, now);
  }

  /**
   * The rules and invariants of an entity or an object type, for one record of it. A row or a value
   * has a `path`, under which its findings stand; the record itself has none.
   */
  private checkConditions(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    owner: any,
    record: Record<string, unknown>,
    path: string | undefined,
    errors: ValidationErrorItem[],
    now?: string | Date
  ): void {
    const holds = (check: unknown): boolean | undefined => {
      try {
        return Boolean(evaluate(check as ExprNode, this.evalContext({ record, data: record, now })));
      } catch {
        return undefined;
      }
    };
    const at = (field: string | undefined) =>
      path === undefined ? field : field === undefined ? path : `${path}.${field}`;

    for (const rule of owner.rules ?? []) {
      // A versioned rule (PLAN.md §5.12) keeps the check that was valid when the
      // record happened, so a rate change does not rewrite history.
      let check: unknown = rule.check;
      let message: string = rule.message;
      if (Array.isArray(rule.versions) && rule.versions.length > 0) {
        const chosen = this.applicableVersion(rule.versions, this.effectiveDateOf(rule.effectiveDate, record, now));
        if (chosen.error !== undefined) {
          errors.push({ id: rule.id, field: at(rule.field), message: chosen.error, code: chosen.code });
          continue;
        }
        check = chosen.version.check;
        message = chosen.version.message ?? rule.message;
      }

      // A check that nobody compiled: a record is let by, as it was; a row or a value is refused.
      if (path === undefined && (!check || typeof check !== "object")) continue;
      const passed = holds(check);
      if (passed) continue;
      errors.push({
        id: rule.id,
        field: at(rule.field),
        message,
        code: passed === false ? "RULE_FAILED" : "RULE_EVALUATION_ERROR",
      });
    }
    for (const invariant of owner.invariants ?? []) {
      if (path === undefined && (!invariant.assert || typeof invariant.assert !== "object")) continue;
      const passed = holds(invariant.assert);
      if (passed) continue;
      errors.push({
        id: invariant.id,
        ...(path === undefined ? {} : { field: path }),
        message: invariant.message,
        code: passed === false ? "INVARIANT_FAILED" : "INVARIANT_EVALUATION_ERROR",
      });
    }
  }

  /**
   * The first input of an action that is no value of the type it declares. An input that was not
   * sent is not asked for here.
   */
  private inputError(
    entityName: string,
    opName: string,
    input: Record<string, unknown>,
    now: string,
  ): ValidationErrorItem | undefined {
    const defs = this.ir.entities?.[entityName]?.actions?.[opName]?.input as Record<string, unknown> | undefined;
    const errors: ValidationErrorItem[] = [];
    for (const [name, def] of Object.entries(defs ?? {})) {
      const value = input?.[name];
      // The rows of an input are checked as they will stand in a record: with their computed fields.
      if (value !== undefined && value !== null) {
        this.validateValue(def, this.computeRows(def, value, now, 0), name, errors, 0, now);
      }
    }
    return errors[0];
  }

  /** Walks into a list of embedded rows, or one embedded row, and checks each against its entity. */
  private validateEmbedded(
    def: unknown,
    value: unknown,
    path: string,
    errors: ValidationErrorItem[],
    depth: number,
    now?: string | Date
  ): void {
    if (depth > MAX_DECODE_DEPTH) return;
    const type = fieldTypeName(def);
    if (type === "list") {
      const element = (def as { element?: unknown }).element;
      if (Array.isArray(value) && element !== undefined) {
        value.forEach((entry, index) => {
          if (entry === undefined || entry === null || entry === "") return;
          this.validateValue(element, entry, `${path}.${index}`, errors, depth + 1, now);
        });
      }
      return;
    }
    const target = type === "ref" ? (def as { target?: string }).target : type;
    if (!target || !isPlainRecord(value)) return;
    const entity = this.ir.entities?.[target];
    if (entity?.embedded) {
      // As for a value of an object type: a rule is only asked about a row whose fields hold.
      const before = errors.length;
      this.validateFields(entity.fields ?? {}, value, `${path}.`, errors, depth + 1, now);
      if (errors.length === before) this.checkConditions(entity, value, path, errors, now);
    }
    const valueType = this.valueTypeOf(def);
    if (valueType) this.validateTyped(valueType, value, path, errors, depth, now);
  }

  validate(
    entityName: string,
    record: Record<string, unknown>,
    now?: string | Date
  ): ValidationResult {
    const entity = this.ir.entities?.[entityName];
    if (!entity) {
      return {
        valid: false,
        errors: [{ message: `Unknown entity '${entityName}'`, code: "UNKNOWN_ENTITY" }],
      };
    }

    const errors: ValidationErrorItem[] = [];
    record = this.exactRecord(entityName, record);

    // 1. Field-level validation, and the rows of an embedded entity the record holds
    this.validateFields(entity.fields ?? {}, record, "", errors, 0, now);

    // 2. Business rules and domain invariants
    this.checkConditions(entity, record, undefined, errors, now);

    return {
      valid: errors.length === 0,
      errors,
    };
  }

  /**
   * A record as it will be stored, with its computed fields, and what is wrong with it. A rule reads
   * those fields too, so it is asked after they are computed: before that they are absent, or those
   * of the record before the change.
   *
   * @param options.unnamed The key, where it was made for the record and so does not count as given.
   */
  checked(
    entityName: string,
    record: Record<string, unknown>,
    options: { now?: string | Date; unnamed?: string } = {}
  ): { record: Record<string, unknown>; errors: ValidationErrorItem[] } {
    const { now, unnamed } = options;
    const given = (from: Record<string, unknown>) =>
      unnamed === undefined ? from : Object.fromEntries(Object.entries(from).filter(([name]) => name !== unnamed));
    try {
      const computed = this.exactlyComputed(entityName, record, now);
      return { record: withoutDecimals(computed), errors: this.validate(entityName, given(computed), now).errors };
    } catch (err) {
      if (!(err instanceof DecisionError)) throw err;
      // A table does not decide about a value that is wrong or missing, which is then what to report.
      const fields = this.ir.entities?.[entityName]?.fields ?? {};
      const own = Object.fromEntries(Object.entries(fields).filter(([, field]) => !(field as { compute?: unknown }).compute));
      const errors: ValidationErrorItem[] = [];
      this.validateFields(own, this.exactRecord(entityName, given(record)), "", errors, 0, now);
      if (errors.length === 0) throw err;
      return { record, errors };
    }
  }

  // ---------------------------------------------------------------------------
  // Gating & Discovery: can and available
  // ---------------------------------------------------------------------------

  /**
   * Whether an operation may run: `can("Invoice.send", record, input, actor, options)`.
   *
   * What follows the record is told by its place, here and in `plan` and `run`. A call without an
   * input gives `{}` for it. Without an actor nobody calls, whatever the input says.
   */
  can(...args: unknown[]): CanResult {
    const { entityName, opName, record, input, actor, options } = this.normalizeArgs(args);

    const entity = this.ir.entities?.[entityName];
    if (!entity) {
      return { allowed: false, code: "UNKNOWN_ENTITY", reason: `Entity '${entityName}' not found` };
    }

    const isTransition = Boolean(entity.workflow?.transitions?.[opName]);
    const isAction = Boolean(entity.actions?.[opName]);

    if (!isTransition && !isAction) {
      return {
        allowed: false,
        code: "UNKNOWN_OPERATION",
        reason: `Operation '${opName}' is neither an action nor a transition on '${entityName}'`,
      };
    }

    const opDef = isTransition ? entity.workflow.transitions[opName] : entity.actions[opName];

    // Role authorization check
    if (!holdsRole(opDef.roles, actor?.roles)) {
      return { allowed: false, code: "PERMISSION_DENIED", reason: "Actor lacks required role" };
    }

    // An action with the name of an operation is that operation, so `permissions` say too (ADR-0064).
    if (!isTransition && BUILT_IN_WRITES.has(opName)) {
      const permitted = this.canOperate(entityName, opName, actor, record);
      if (!permitted.allowed) return permitted;
    }

    // State machine check
    if (isTransition) {
      const statusField = entity.workflow.field ?? "status";
      const currentStatus = record[statusField];
      const allowedFrom = Array.isArray(opDef.from) ? opDef.from : [opDef.from];
      if (!allowedFrom.includes(currentStatus)) {
        return {
          allowed: false,
          code: "INVALID_STATE_TRANSITION",
          reason: `Cannot transition '${opName}' from current state '${currentStatus}'`,
        };
      }
    }

    // Guard condition check. Source text is a guard nobody compiled: it cannot be evaluated here,
    // so it is refused and not skipped (ADR-0008).
    if (opDef.when !== undefined && opDef.when !== null) {
      if (typeof opDef.when !== "object") {
        return {
          allowed: false,
          code: "GUARD_UNSUPPORTED",
          reason: `The guard of '${opName}' is not a compiled expression`,
        };
      }
      const nowIso = options.now
        ? (typeof options.now === "string" ? options.now : options.now.toISOString())
        : new Date().toISOString();
      try {
        const workingRecord = this.exactlyComputed(entityName, record, nowIso);
        const passed = Boolean(
          evaluate(
            opDef.when as ExprNode,
            this.evalContext({
              record: workingRecord,
              data: workingRecord,
              actor,
              input,
              now: nowIso,
            }),
          )
        );
        if (!passed) {
          return {
            allowed: false,
            code: "GUARD_FAILED",
            reason: "Guard condition evaluated to false",
          };
        }
      } catch (err) {
        if (err instanceof DecisionError) return { allowed: false, code: err.code, reason: err.message };
        return {
          allowed: false,
          code: "GUARD_FAILED",
          reason: `Guard evaluation error: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    return { allowed: true };
  }

  available(
    entityName: string,
    record: Record<string, unknown>,
    actor?: ActorContext,
    now?: string | Date
  ): AvailableOperation[] {
    const entity = this.ir.entities?.[entityName];
    if (!entity) return [];

    const results: AvailableOperation[] = [];

    // 1. Workflow transitions
    if (entity.workflow?.transitions) {
      for (const [transName, transDef] of Object.entries(entity.workflow.transitions)) {
        const canRes = this.can(entityName, transName, record, {}, actor, { now });
        if (canRes.allowed) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const t = transDef as any;
          results.push({
            name: transName,
            type: "transition",
            label: t.label ?? transName,
            targetStatus: t.to,
            roles: t.roles,
          });
        }
      }
    }

    // 2. Actions
    if (entity.actions) {
      for (const [actionName, actionDef] of Object.entries(entity.actions)) {
        const canRes = this.can(entityName, actionName, record, {}, actor, { now });
        if (canRes.allowed) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const a = actionDef as any;
          results.push({
            name: actionName,
            type: "action",
            label: a.label ?? actionName,
            roles: a.roles,
            inputSchema: a.params ?? a.input,
          });
        }
      }
    }

    return results;
  }

  // ---------------------------------------------------------------------------
  // Simulation & Execution: plan and run
  // ---------------------------------------------------------------------------

  /** What an operation would do: `plan("Invoice.send", record, input, actor, options)`. Its arguments are those of `can`. */
  plan(...args: unknown[]): ExecutionPlan {
    try {
      return this.planned(args);
    } catch (err) {
      if (err instanceof DecisionError || err instanceof TimerError) {
        return { ok: false, error: err.message, code: err.code };
      }
      throw err;
    }
  }

  private planned(args: unknown[]): ExecutionPlan {
    const { entityName, opName, record, input, actor, options } = this.normalizeArgs(args);

    const canRes = this.can(entityName, opName, record, input, actor, options);
    if (!canRes.allowed) {
      return {
        ok: false,
        error: canRes.reason,
        code: canRes.code,
      };
    }

    const entity = this.ir.entities?.[entityName];
    const isTransition = Boolean(entity.workflow?.transitions?.[opName]);
    const nowIso = options.now
      ? (typeof options.now === "string" ? options.now : options.now.toISOString())
      : new Date().toISOString();
    const inputRefused = isTransition ? undefined : this.inputError(entityName, opName, input as Record<string, unknown>, nowIso);
    if (inputRefused) {
      return { ok: false, error: inputRefused.message, code: inputRefused.code };
    }
    const workingRecord = this.exactlyComputed(entityName, record, nowIso);
    const nextRecord: Record<string, unknown> = { ...workingRecord };
    const events: CloudEvent[] = [];
    const effects: Effect[] = [];

    if (isTransition) {
      const transition = entity.workflow.transitions[opName];
      const statusField = entity.workflow.field ?? "status";
      const fromState = record[statusField];
      const toState = transition.to;
      nextRecord[statusField] = toState;
      const recordId = record.id !== undefined ? String(record.id) : (record._id !== undefined ? String(record._id) : "");

      // 1. Leaving fromState: cancel any existing timers for fromState (PLAN.md §5.9)
      if (fromState && entity.workflow) {
        if (entity.workflow.tasks) {
          for (const [, taskDef] of Object.entries(entity.workflow.tasks)) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const task = taskDef as any;
            if (task.state === fromState && task.due && task.onOverdue) {
              effects.push({
                type: "cancel-timer",
                target: recordId,
                action: `${entityName}.${task.onOverdue}`,
              });
            }
          }
        }
        if (entity.workflow.transitions) {
          for (const [tName, tDef] of Object.entries(entity.workflow.transitions)) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const t = tDef as any;
            const matchesFrom = t.from === fromState || (Array.isArray(t.from) && t.from.includes(fromState));
            if (matchesFrom && (t.after || t.timer)) {
              effects.push({
                type: "cancel-timer",
                target: recordId,
                action: `${entityName}.${tName}`,
              });
            }
          }
        }
      }

      // 2. Entering toState: schedule timers for toState (PLAN.md §5.9)
      if (toState && entity.workflow) {
        if (entity.workflow.tasks) {
          for (const [taskName, taskDef] of Object.entries(entity.workflow.tasks)) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const task = taskDef as any;
            if (task.state === toState && task.due && task.onOverdue) {
              effects.push({
                type: "timer",
                at: timerAt({ after: task.due }, nextRecord, nowIso, taskName)!,
                action: `${entityName}.${task.onOverdue}`,
                target: recordId,
                payload: { entity: entityName, id: recordId, transition: task.onOverdue },
              });
            }
          }
        }
        if (entity.workflow.transitions) {
          for (const [tName, tDef] of Object.entries(entity.workflow.transitions)) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const t = tDef as any;
            const matchesTo = t.from === toState || (Array.isArray(t.from) && t.from.includes(toState));
            if (matchesTo && (t.after || t.timer)) {
              const triggerAt = timerAt(t.after ? { after: t.after } : t.timer, nextRecord, nowIso, tName);
              if (triggerAt) {
                effects.push({
                  type: "timer",
                  at: triggerAt,
                  action: `${entityName}.${tName}`,
                  target: recordId,
                  payload: { entity: entityName, id: recordId, transition: tName },
                });
              }
            }
          }
        }
      }

      if (Array.isArray(transition.then)) {
        const applied = this.applyStatements(transition.then, {
          entityName,
          opName,
          record: nextRecord,
          workingRecord,
          input,
          actor,
          nowIso,
          events,
          effects,
        });
        if (!applied.ok) {
          return { ok: false, error: applied.error, code: applied.code };
        }
      }
    } else {
      const action = entity.actions[opName];
      if (action.run && typeof action.run === "object") {
        for (const [targetField, cell] of Object.entries(action.run)) {
          nextRecord[targetField] = this.resolveCell(cell, workingRecord, {
            input,
            actor,
            now: nowIso,
          });
        }
      }
      // An action may declare the same statement list as a transition, under `do`
      // (PLAN.md §5.6) or `then`. `run` above stays a shorthand for a single `set`.
      const actionStatements = (action as { do?: unknown; then?: unknown }).do ??
        (action as { then?: unknown }).then;
      if (Array.isArray(actionStatements)) {
        const applied = this.applyStatements(actionStatements, {
          entityName,
          opName,
          record: nextRecord,
          workingRecord,
          input,
          actor,
          nowIso,
          events,
          effects,
        });
        if (!applied.ok) {
          return { ok: false, error: applied.error, code: applied.code };
        }
      }
    }

    // The events a transition or an action names in its `emit` list, after what its statements raise.
    const declaredEvents: unknown = (isTransition ? entity.workflow.transitions : entity.actions)[opName].emit;
    if (Array.isArray(declaredEvents)) {
      for (const emitDef of declaredEvents) {
        const evtName = typeof emitDef === "string" ? emitDef : emitDef.event ?? emitDef.name;
        const rawData = typeof emitDef === "object" ? emitDef.data : {};
        const evtData = this.resolveEventData(rawData, nextRecord, { now: nowIso }) as Record<
          string,
          unknown
        >;
        const ce = this.createCloudEvent(evtName, evtData, entityName, nextRecord, actor, options.now);
        events.push(ce);
        effects.push({ type: "emit", event: ce });
      }
    }

    const projectedRecord = this.exactlyComputed(entityName, nextRecord, nowIso);
    const fieldErr = this.changedFieldError(entityName, record, projectedRecord, nowIso);
    if (fieldErr) {
      return { ok: false, error: fieldErr.message, code: fieldErr.code };
    }

    // Validate Invariants. One that cannot be evaluated has not been shown to hold (ADR-0008).
    const validation = this.validate(entityName, projectedRecord, nowIso);
    const invariantErr = validation.errors.find(
      (e) => e.code === "INVARIANT_FAILED" || e.code === "INVARIANT_EVALUATION_ERROR"
    );
    if (invariantErr) {
      return { ok: false, error: invariantErr.message, code: invariantErr.code };
    }

    // Compute diff patch
    const patch: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(projectedRecord)) {
      if (record[k] !== v) {
        patch[k] = v;
      }
    }

    effects.push({ type: "persist", entity: entityName, record: projectedRecord });

    return withoutDecimals({
      ok: true,
      patch,
      projectedRecord,
      events,
      effects,
    });
  }

  /**
   * The first value an operation would store that its field cannot hold (spec/semantics/cells.md
   * §6). A field it leaves as stored is not rechecked, so a record older than a constraint of its
   * model can still move through its workflow; an update is what validates a record whole.
   */
  private changedFieldError(
    entityName: string,
    before: Record<string, unknown>,
    after: Record<string, unknown>,
    now: string,
  ): ValidationErrorItem | undefined {
    const stored = this.decodeRecord(entityName, before);
    const next = withoutDecimals(after);
    const changed = Object.entries(this.ir.entities?.[entityName]?.fields ?? {}).filter(
      ([name]) => !sameValue(stored[name], next[name]),
    );
    const errors: ValidationErrorItem[] = [];
    this.validateFields(Object.fromEntries(changed), this.exactRecord(entityName, after), "", errors, 0, now);
    return errors[0];
  }

  /**
   * The statement vocabulary of PLAN.md §5.6, applied in declaration order to a
   * transition's `then` or an action's `do`. One executor, so a nested `if` behaves
   * exactly like the top level.
   */
  private applyStatements(
    statements: unknown,
    ctx: StatementContext,
    depth = 0,
  ): { ok: true } | { ok: false; error: string; code: string } {
    if (!Array.isArray(statements) || statements.length === 0) {
      return { ok: true };
    }
    if (depth > MAX_STATEMENT_DEPTH) {
      return { ok: false, error: "Statement nesting is too deep", code: "STATEMENT_TOO_DEEP" };
    }

    for (const raw of statements) {
      if (!isPlainRecord(raw)) {
        return { ok: false, error: `A statement must be an object, not ${JSON.stringify(raw)}`, code: "STATEMENT_UNKNOWN" };
      }
      const statement = raw as Record<string, unknown>;
      const cellScope = { input: ctx.input, actor: ctx.actor, now: ctx.nowIso };

      if (statement.if !== undefined) {
        const condition = this.resolveCell(statement.if, ctx.record, cellScope);
        if (condition === true) {
          const taken = this.applyStatements(statement.then, ctx, depth + 1);
          if (!taken.ok) return taken;
          continue;
        }
        if (condition === false || condition === null || condition === undefined) {
          const other = this.applyStatements(statement.else, ctx, depth + 1);
          if (!other.ok) return other;
          continue;
        }
        // Fail closed: an indeterminate branch is never silently taken.
        return {
          ok: false,
          error: `Branch condition did not evaluate to a boolean: ${JSON.stringify(condition)}`,
          code: "IF_INDETERMINATE",
        };
      }

      if (statement.set && typeof statement.set === "object") {
        for (const [k, v] of Object.entries(statement.set as Record<string, unknown>)) {
          ctx.record[k] = this.resolveCell(v, ctx.record, cellScope);
        }
        continue;
      }

      if (statement.append && typeof statement.append === "object") {
        for (const [listField, cell] of Object.entries(statement.append as Record<string, unknown>)) {
          const value = this.resolveCell(cell, ctx.record, cellScope);
          const current = Array.isArray(ctx.record[listField])
            ? [...(ctx.record[listField] as unknown[])]
            : [];
          ctx.record[listField] = [...current, value];
        }
        continue;
      }

      if (statement.remove && typeof statement.remove === "object") {
        for (const [listField, cell] of Object.entries(statement.remove as Record<string, unknown>)) {
          const value = this.resolveCell(cell, ctx.record, cellScope);
          const current = Array.isArray(ctx.record[listField])
            ? (ctx.record[listField] as unknown[])
            : [];
          ctx.record[listField] = current.filter((item) => !this.cellEquals(item, value));
        }
        continue;
      }

      if (statement.create && typeof statement.create === "object") {
        const created = this.applyCreate(statement.create as Record<string, unknown>, ctx);
        if (!created.ok) return created;
        continue;
      }

      if (statement.transition && typeof statement.transition === "string") {
        const stepped = this.applyTransitionStatement(statement.transition, ctx, depth + 1);
        if (!stepped.ok) return stepped;
        continue;
      }

      if (statement.emit) {
        const evtData = this.resolveEventData(statement.data, ctx.record, {
          now: ctx.nowIso,
        }) as Record<string, unknown>;
        const eventName =
          typeof statement.emit === "string"
            ? statement.emit
            : String((statement.emit as Record<string, unknown>).event ?? statement.emit);
        const ce = this.createCloudEvent(
          eventName,
          evtData,
          ctx.entityName,
          ctx.record,
          ctx.actor,
          ctx.nowIso,
        );
        ctx.events.push(ce);
        ctx.effects.push({ type: "emit", event: ce });
        continue;
      }

      if (statement.call) {
        // `with` is the spelling the spec and every example use (spec/semantics/cells.md);
        // `input` is accepted for a host that builds statements programmatically. Reading
        // only `input` dropped the declared argument of every extension call in the
        // spec's own example.
        const args = statement.with ?? statement.input ?? {};
        ctx.effects.push({
          type: "call",
          extension: String(statement.call),
          input: this.resolveCell(args, ctx.record, cellScope) as Record<string, unknown>,
        });
        continue;
      }

      if (statement.fail) {
        // A declared failure aborts the whole action: no patch, no event, no effect.
        const declared = (statement.fail ?? {}) as { code?: string; message?: string };
        return {
          ok: false,
          error: declared.message ?? declared.code ?? "Action failed",
          code: declared.code ?? "ACTION_FAILED",
        };
      }

      if (statement.timer || statement.after) {
        const act = (statement.action as string) ?? `${ctx.entityName}.${ctx.opName}`;
        const at = timerAt(statement.after ? { after: statement.after } : statement.timer, ctx.record, ctx.nowIso, ctx.opName);
        if (at) {
          ctx.effects.push({
            type: "timer",
            at,
            action: act,
            target: String(ctx.record.id ?? ""),
            payload: (statement.payload as Record<string, unknown> | undefined) ?? {
              entity: ctx.entityName,
              id: ctx.record.id,
            },
          });
        }
        continue;
      }

      return {
        ok: false,
        error: `Unknown statement: ${Object.keys(statement).join(", ")}`,
        code: "STATEMENT_UNKNOWN",
      };
    }

    return { ok: true };
  }

  /**
   * `{"create": {"entity": "X", "values": {…}}}`. The new aggregate gets the tenant of the run
   * and its defaults, is computed and validated before it is handed to the host as a `persist`
   * effect, so a created record is never invalid.
   */
  private applyCreate(
    declared: { entity?: string; values?: Record<string, unknown> },
    ctx: StatementContext,
  ): { ok: true } | { ok: false; error: string; code: string } {
    const entityName = declared.entity;
    if (!entityName) {
      return { ok: false, error: "create requires an entity", code: "CREATE_INVALID" };
    }
    if (!this.ir.entities?.[entityName]) {
      return {
        ok: false,
        error: `create refers to unknown entity '${entityName}'`,
        code: "CREATE_UNKNOWN_ENTITY",
      };
    }

    const values: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(declared.values ?? {})) {
      values[k] = this.resolveCell(v, ctx.record, { input: ctx.input, actor: ctx.actor, now: ctx.nowIso });
    }
    if (ctx.actor?.tenantId && this.isTenantScoped(entityName)) {
      const field = this.tenantField(entityName);
      if (values[field] === undefined || values[field] === null || values[field] === "") values[field] = ctx.actor.tenantId;
    }

    const projected = this.compute(entityName, this.applyDefaults(entityName, values, ctx.actor, ctx.nowIso), ctx.nowIso);
    const validation = this.validate(entityName, projected, ctx.nowIso);
    const first = validation.errors[0];
    if (first) {
      return { ok: false, error: first.message, code: first.code };
    }

    ctx.effects.push({ type: "persist", entity: entityName, record: projected });
    return { ok: true };
  }

  /**
   * `{"transition": "<name>"}` moves the same record through another declared
   * transition of its entity, running that transition's own statements.
   */
  private applyTransitionStatement(
    name: string,
    ctx: StatementContext,
    depth: number,
  ): { ok: true } | { ok: false; error: string; code: string } {
    const entity = this.ir.entities?.[ctx.entityName];
    const target = entity?.workflow?.transitions?.[name];
    if (!target) {
      return {
        ok: false,
        error: `Unknown transition '${name}' on entity '${ctx.entityName}'`,
        code: "TRANSITION_UNKNOWN",
      };
    }

    if (target.to) {
      ctx.record[entity.workflow.field ?? "status"] = target.to;
    }
    return this.applyStatements(target.then, ctx, depth);
  }

  private cellEquals(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (a === null || b === null || a === undefined || b === undefined) return false;
    if (typeof a === "object" && typeof b === "object") {
      return JSON.stringify(a) === JSON.stringify(b);
    }
    return String(a) === String(b);
  }

  /** Runs an operation: `run("Invoice.send", record, input, actor, options)`. Its arguments are those of `can`. */
  run(...args: unknown[]): ExecutionResult {
    const startTime = Date.now();
    const startedAt = new Date(startTime).toISOString();
    const { entityName, opName, record, input, actor, options } = this.normalizeArgs(args);

    const traceSteps: TraceStep[] = [];
    const captureTrace = Boolean(options.trace);

    // Step 1: Pre-check & can
    const stepStart = Date.now();
    const canRes = this.can(entityName, opName, record, input, actor, options);
    if (captureTrace) {
      traceSteps.push({
        step: "role_check",
        passed: canRes.code !== "PERMISSION_DENIED",
        details: canRes.code === "PERMISSION_DENIED" ? canRes.reason : "Role authorization passed",
        durationMs: Date.now() - stepStart,
      });
      if (canRes.code === "INVALID_STATE_TRANSITION") {
        traceSteps.push({
          step: "state_check",
          passed: false,
          details: canRes.reason,
          durationMs: 0,
        });
      }
      if (canRes.code === "GUARD_FAILED" || canRes.code === "GUARD_UNSUPPORTED") {
        traceSteps.push({
          step: "guard",
          passed: false,
          details: canRes.reason,
          durationMs: 0,
        });
      }
    }

    if (!canRes.allowed) {
      const endTime = Date.now();
      return {
        ok: false,
        error: canRes.code ?? "OPERATION_FAILED",
        code: canRes.code,
        message: canRes.reason,
        trace: captureTrace
          ? {
              operation: `${entityName}.${opName}`,
              entity: entityName,
              startedAt,
              endedAt: new Date(endTime).toISOString(),
              durationMs: endTime - startTime,
              actor,
              steps: traceSteps,
            }
          : undefined,
      };
    }

    // Step 2: Simulation / Plan
    const planStart = Date.now();
    const planResult = this.plan(entityName, opName, record, input, actor, options);
    if (captureTrace) {
      traceSteps.push({
        step: "mutation",
        passed: planResult.ok,
        details: planResult.ok ? `Generated patch with ${Object.keys(planResult.patch ?? {}).length} fields` : planResult.error,
        durationMs: Date.now() - planStart,
        metadata: { patch: planResult.patch },
      });
      traceSteps.push({
        step: "invariants",
        passed: planResult.ok,
        details: planResult.ok ? "Invariants passed" : planResult.error,
        durationMs: 0,
      });
      traceSteps.push({
        step: "effects",
        passed: true,
        details: `Produced ${planResult.events?.length ?? 0} events and ${planResult.effects?.length ?? 0} effects`,
        durationMs: 0,
        metadata: { eventCount: planResult.events?.length ?? 0 },
      });
    }

    const endTime = Date.now();
    const trace: ExecutionTrace | undefined = captureTrace
      ? {
          operation: `${entityName}.${opName}`,
          entity: entityName,
          startedAt,
          endedAt: new Date(endTime).toISOString(),
          durationMs: endTime - startTime,
          actor,
          steps: traceSteps,
        }
      : undefined;

    if (!planResult.ok) {
      return {
        ok: false,
        error: planResult.code ?? "EXECUTION_FAILED",
        code: planResult.code,
        message: planResult.error,
        trace,
      };
    }

    return {
      ok: true,
      record: planResult.projectedRecord,
      events: planResult.events,
      effects: planResult.effects,
      trace,
    };
  }

  // ---------------------------------------------------------------------------
  // Dashboard KPIs
  // ---------------------------------------------------------------------------

  /**
   * What a KPI aggregates, or nothing when it names no aggregate, more than one, an entity the
   * model lacks, or a field that is not a number. `count` names an entity; `sum` and `avg` name
   * `Entity.field`.
   */
  kpiSource(kpi: KpiDefinition): KpiSource | undefined {
    const named = (["count", "sum", "avg"] as const).filter((aggregate) => typeof kpi[aggregate] === "string");
    if (named.length !== 1) return undefined;
    const aggregate = named[0]!;
    const [entity, field, ...rest] = kpi[aggregate]!.split(".");
    if (!entity || rest.length > 0 || !this.ir.entities?.[entity]) return undefined;
    if (aggregate === "count") return field === undefined ? { aggregate, entity } : undefined;
    const type = field ? fieldTypeName(this.ir.entities[entity].fields?.[field]) : undefined;
    if (!type || !["decimal", "int", "integer", "float"].includes(type)) return undefined;
    return { aggregate, entity, field };
  }

  /**
   * A KPI's value over `records`, which the caller has already narrowed to what the actor may
   * read. Each record is decoded, its `where` decides whether it counts, and K1's own `count`,
   * `sum`, and `avg` aggregate the rest, so a KPI means what the same expression means anywhere
   * else in the model. A KPI that cannot be evaluated is refused, never shown as a partial number.
   */
  kpiValue(kpi: KpiDefinition, records: Record<string, unknown>[], actor?: ActorContext): KpiOutcome {
    const source = this.kpiSource(kpi);
    const label = kpi.kpi ?? "KPI";
    if (!source) {
      return { ok: false, code: "KPI_INVALID", reason: `KPI '${label}' names no count, sum, or avg of a numeric field in the model` };
    }
    try {
      const where = typeof kpi.where === "string" && kpi.where.trim() !== "" ? compileExpression(kpi.where) : undefined;
      const rows: Record<string, unknown>[] = [];
      for (const record of records) {
        const decoded = this.exactRecord(source.entity, record);
        if (!where || evaluate(where, this.evalContext({ record: decoded, data: decoded, actor })) === true) rows.push(decoded);
      }
      const args: ExprNode[] = [{ $bind: "rows" }, ...(source.field ? [{ literal: source.field }] : [])];
      const value = evaluate({ $expr: source.aggregate, args }, { rows });
      const shown = isNumeric(value) ? Number(value) : Number.NaN;
      if (!Number.isFinite(shown)) {
        return { ok: false, code: "KPI_INVALID", reason: `KPI '${label}' did not evaluate to a number` };
      }
      return { ok: true, value: shown };
    } catch (error) {
      return { ok: false, code: "KPI_INVALID", reason: `KPI '${label}' cannot be evaluated: ${(error as Error).message}` };
    }
  }

  // ---------------------------------------------------------------------------
  // Data Scoping & Query Compilation: readFilter and queryPlan
  // ---------------------------------------------------------------------------

  /**
   * Is this entity tenant-scoped? (ADR-0031)
   *
   * A `tenantId` field is taken as the declaration, which is what the rule has always been, and
   * which is why `Scoped` in the access-control tests needs no trait to be scoped.
   */
  isTenantScoped(entityName: string): boolean {
    const entity = this.ir.entities?.[entityName];
    if (!entity) return false;
    return Boolean(
      entity.traits?.includes("std:tenantScoped") ||
        entity.fields?.tenantId !== undefined ||
        this.ir.multitenancy !== undefined
    );
  }

  /**
   * The property that holds the tenant of an entity's records. A `tenantId` the entity declares is
   * the tenant (ADR-0031); otherwise the model's `multitenancy.field` names it.
   */
  tenantField(entityName: string): string {
    if (this.ir.entities?.[entityName]?.fields?.tenantId !== undefined) return "tenantId";
    return this.ir.multitenancy?.field ?? "tenantId";
  }

  /** Whether an entity's records have this property, so a query may filter or sort by it. */
  hasProperty(entityName: string, name: string): boolean {
    const entity = this.ir.entities?.[entityName];
    return Boolean(entity) && hasProperty(entity, this.tenantField(entityName), name);
  }

  /**
   * What of `input` the caller may write to a record, or why it may not (ADR-0056).
   *
   * Ask before `validate`: an update validates `{ ...existing, ...values }`, a create validates
   * `values` with their defaults. The answer never holds the tenant, the state of a stored record,
   * or anything the store keeps itself. A field with `permissions` is refused to an actor whom they
   * do not name, and to a write without an actor (ADR-0076).
   */
  acceptWrite(entityName: string, input: Record<string, unknown>, context: WriteContext = {}): WriteDecision {
    const entity = this.ir.entities?.[entityName];
    if (!entity) {
      const reason = `Unknown entity '${entityName}'`;
      return { ok: false, code: "INPUT_INVALID", reason, errors: [{ message: reason, code: "UNKNOWN_ENTITY" }] };
    }
    const { actor, tenantId } = context;
    const existing = context.existing && this.exactRecord(entityName, context.existing);
    const tenantField = this.tenantField(entityName);
    const decided = decideWrite(entity, tenantField, this.exactRecord(entityName, input), {
      tenantId,
      existing,
      hidden: existing && this.hiddenFields(entityName, actor, existing),
    });
    if (!decided.ok) return decided;

    // As for the record as a whole: the one to be stored in a create, and the stored one in an update.
    const record = existing ?? { ...decided.values, ...(tenantId ? { [tenantField]: tenantId } : {}) };
    const errors = Object.keys(decided.values).flatMap((field) => {
      const { allowed, reason = "" } = this.canUseField(entityName, field, existing ? "update" : "create", actor, record);
      return allowed ? [] : [{ field, code: "PERMISSION_DENIED", message: reason }];
    });
    if (errors.length > 0) {
      return { ok: false, code: "PERMISSION_DENIED", reason: errors.map(({ message }) => message).join("; "), errors };
    }
    return withoutDecimals(decided);
  }

  /**
   * Whether the `update` or `delete` that the model declares as an action holds for a stored record
   * now: its roles, and its guard with `input` (ADR-0064). An entity that declares none allows it.
   * Ask it next to `canOperate`, which has no input to give a guard.
   */
  canChange(
    entityName: string,
    operation: "update" | "delete",
    record: Record<string, unknown>,
    input: Record<string, unknown>,
    actor?: ActorContext,
  ): CanResult {
    if (this.ir.entities?.[entityName]?.actions?.[operation] === undefined) return { allowed: true };
    return this.can(entityName, operation, record, input, actor);
  }

  /**
   * Whether a host deletes the record after a run of this action, and stores no change of it.
   *
   * An action called `delete` is the delete of its entity (ADR-0064): `can` and `run` hold it to
   * `permissions.delete`. One that changes the record itself is the model's own way to retire a record, such as
   * a mark on it, and leaves it where it is.
   */
  deletesRecord(entityName: string, actionName: string): boolean {
    if (actionName !== "delete") return false;
    const { actions, workflow } = this.ir.entities?.[entityName] ?? {};
    const action = actions?.delete;
    if (action === undefined || workflow?.transitions?.delete !== undefined) return false;
    return Object.keys(action.run ?? {}).length === 0 && !changesOwnRecord(action.do ?? action.then);
  }

  /**
   * The record to store for a create, or why there is none (ADR-0064).
   *
   * The one decision for every way in: who may create, what the caller may write (ADR-0056), the
   * defaults, the `create` action where the model declares one, and the rules. What that action
   * emits and asks for comes along, for the host to deliver as after any other run.
   */
  newRecord(entityName: string, input: Record<string, unknown>, context: NewRecordContext = {}): NewRecordDecision {
    const { actor, tenantId, newKey, now = new Date() } = context;
    const { key = "id", actions } = this.ir.entities?.[entityName] ?? {};
    const declared = actions?.create;

    // What the action asks for and the entity does not have is for its statements to read.
    const ofAction = (name: string) => Object.hasOwn(declared?.input ?? {}, name) && !this.hasProperty(entityName, name);
    const own = Object.fromEntries(Object.entries(input).filter(([name]) => !ofAction(name)));
    const accepted = this.acceptWrite(entityName, own, { tenantId, actor });
    // A grant may depend on the record, which is what will be stored, not all that was sent.
    const values = accepted.ok
      ? { ...accepted.values, ...(tenantId ? { [this.tenantField(entityName)]: tenantId } : {}) }
      : own;
    const permitted = this.canOperate(entityName, "create", actor, values);
    if (!permitted.allowed) {
      return { ok: false, code: permitted.code ?? "PERMISSION_DENIED", reason: permitted.reason ?? "Permission denied.", errors: [] };
    }
    if (!accepted.ok) return accepted;

    const named = values[key] !== undefined && values[key] !== null && values[key] !== "";
    let record = this.applyDefaults(entityName, values, actor, now);
    const events: CloudEvent[] = [];
    const effects: Effect[] = [];
    if (!named && newKey !== undefined) record[key] = newKey;
    if (declared) {
      const result = this.run(entityName, "create", record, input, actor, { now });
      if (!result.ok) {
        const code = result.code ?? "ACTION_FAILED";
        return { ok: false, code, reason: result.message ?? code, errors: [] };
      }
      record = result.record ?? record;
      events.push(...(result.events ?? []));
      effects.push(...(result.effects ?? []));
    }

    if (tenantId && record[this.tenantField(entityName)] !== tenantId) {
      return { ok: false, code: "PERMISSION_DENIED", reason: "A record belongs to the tenant of the request that creates it.", errors: [] };
    }

    // A key the model requires is the caller's to name: the host's does not stand in for it.
    const checked = this.checked(entityName, record, { now, ...(named ? {} : { unnamed: key }) });
    if (checked.errors.length > 0) {
      const reason = "Record fails validation against entity rules and constraints";
      return { ok: false, code: "INPUT_INVALID", reason, errors: checked.errors };
    }
    return { ok: true, record: checked.record, events, effects };
  }

  /**
   * A key for a new record that came without one, of the type the model gives the key.
   *
   * @param unique What no other record has: a random UUID, or a hash that a job which is tried again
   *   arrives at again.
   * @returns Nothing where the key is a number, which only a store can count.
   */
  madeKey(entityName: string, unique: string): string | undefined {
    const { key = "id", fields } = this.ir.entities?.[entityName] ?? {};
    const type = fields?.[key]?.type;
    if (type && NUMBER_TYPES.has(type)) return undefined;
    if (type !== "uuid") return `${entityName.toLowerCase()}_${unique}`;
    return UUID_SHAPE.test(unique) ? unique : uuidOf(unique);
  }

  /**
   * What a run makes besides its own record: the new aggregates its `create` statements ask for, in
   * the tenant of the run, or why they cannot be stored there. A host stores them with the change of
   * the run, as one commit. A run persists its own record last.
   */
  createdRecords(effects: readonly Effect[] | undefined, tenantId?: string): CreatedRecordsDecision {
    const persisted = (effects ?? []).filter((effect) => effect.type === "persist");
    const records: CreatedRecord[] = [];
    for (const { entity, record } of persisted.slice(0, -1)) {
      if (!this.isTenantScoped(entity)) {
        records.push({ entity, record });
        continue;
      }
      if (!tenantId) {
        return { ok: false, code: "TENANT_REQUIRED", reason: `'${entity}' is tenant-scoped and the run that creates one names no tenant.` };
      }
      const field = this.tenantField(entity);
      const named = record[field];
      if (named !== undefined && named !== null && named !== "" && named !== tenantId) {
        return { ok: false, code: "PERMISSION_DENIED", reason: "A record belongs to the tenant of the request that creates it." };
      }
      records.push({ entity, record: { ...record, [field]: tenantId } });
    }
    return { ok: true, records };
  }

  /**
   * The read predicate for an entity, or a refusal.
   *
   * One call, one decision. Splitting this into "is it allowed" and "what is the predicate" is
   * how the two drifted apart: `readFilter` returned a predicate and nothing ever asked whether
   * the caller was entitled to one, so a tenant-scoped read with no actor produced *no* constraint
   * and every tenant's rows came back with a 200. An absent caller is now a refusal, which is
   * ADR-0008 applied to scoping rather than to expressions.
   *
   * The distinction this preserves: an entity that declares neither tenant scope nor a read filter
   * is public, and is allowed. That is not a fallback, it is what "unrestricted" means, and
   * failing it closed would make the framework unusable for the models that do not need a filter.
   */
  authorizeRead(entityName: string, actor?: ActorContext): ReadScope {
    const entity = this.ir.entities?.[entityName];
    if (!entity) {
      return {
        allowed: false,
        code: "UNKNOWN_ENTITY",
        reason: `Entity '${entityName}' is not in the model, so nothing is known about who may read it`,
      };
    }

    const conditions: ExprNode[] = [];

    // 1. Tenant scope. The engine's own tenant, which the adapter also narrows by, AND the
    //    declared filter below, which the author wrote in terms of the caller.
    if (this.isTenantScoped(entityName)) {
      if (actor?.tenantId === undefined) {
        return {
          allowed: false,
          code: "PERMISSION_DENIED",
          reason:
            `'${entityName}' is tenant-scoped and the request established no tenant. ` +
            `A tenant-scoped read with no caller is refused, not answered with every tenant's rows.`,
        };
      }
      conditions.push(["==", ["get", this.tenantField(entityName)], actor.tenantId] as unknown as ExprNode);
    }

    // 2. Soft delete. A deleted row is not readable, whoever is asking.
    const isSoftDelete =
      entity.traits?.includes("std:softDelete") ||
      entity.fields?.deleted !== undefined ||
      entity.fields?.deletedAt !== undefined;

    if (isSoftDelete) {
      if (entity.fields?.deleted !== undefined) {
        conditions.push(["==", ["get", "deleted"], false] as unknown as ExprNode);
      } else if (entity.fields?.deletedAt !== undefined) {
        conditions.push(["is_null", ["get", "deletedAt"]] as unknown as ExprNode);
      }
    }

    // 3. The entity's declared readFilter.
    //
    //    A predicate in the IR, since 4c7bd0c. It used to arrive as the author's string, so this
    //    `typeof === "object"` guard never passed and a declared filter did nothing at all — see
    //    ADR-0040. A *string* reaching here now means something bypassed the compiler, and is
    //    refused rather than skipped: silently ignoring a security predicate is the failure mode
    //    this whole path exists to remove.
    const declared = entity.readFilter;
    if (typeof declared === "string") {
      return {
        allowed: false,
        code: "READ_FILTER_NOT_COMPILED",
        reason:
          `The readFilter on '${entityName}' is still a string, so it was never lowered and would ` +
          `be ignored. This is a compiler bypass, not a model error.`,
      };
    }
    if (declared !== undefined && declared !== null && !Array.isArray(declared)) {
      return {
        allowed: false,
        code: "READ_FILTER_NOT_COMPILED",
        reason: `The readFilter on '${entityName}' is not a compiled predicate, so it would be ignored.`,
      };
    }
    if (declared) {
      const filter = filterForRoles(declared, Array.isArray(actor?.roles) ? actor.roles : []);
      if (filter !== true) conditions.push(filter as ExprNode);
    }

    if (conditions.length === 0) return { allowed: true, where: null };
    if (conditions.length === 1) return { allowed: true, where: conditions[0]! };
    return { allowed: true, where: ["and", ...conditions] as unknown as ExprNode };
  }

  /**
   * The read predicate for an entity, or null when the entity is unrestricted.
   *
   * Retained for callers that already gate separately. A **refusal is reported as null**, so a
   * caller using this instead of `authorizeRead` reopens exactly the hole ADR-0040 closes. New
   * code should use `authorizeRead`.
   */
  readFilter(entityName: string, actor?: ActorContext): ExprNode | null {
    const scope = this.authorizeRead(entityName, actor);
    return scope.allowed ? scope.where : null;
  }

  /**
   * May this actor perform this operation on this entity? (ADR-0008)
   *
   * `permissions` on the entity, checked against the actor's roles, failing closed: an unknown
   * entity, a denied role, and an absent actor are all refusals. An operation the entity does not
   * list is *not* refused, because an author who names `delete` and omits `update` has said that
   * update is unrestricted, and treating silence as denial would make every partial
   * `permissions` map unusable.
   *
   * Distinct from `can`, which decides an action or a workflow transition from the *current state
   * of a record*. This decides the entity-level gate in front of it. Both exist because they answer
   * different questions, and an endpoint that calls one has not called the other.
   */
  /**
   * Whether the actor may perform a CRUD operation on an entity.
   *
   * Permissions name roles as a list (`"read": ["admin"]`) or as a map from role to grant
   * (`"update": { "admin": true, "billing": "status == 'draft'" }`, PLAN.md §5.1). A conditional
   * grant to read is a part of the read filter, which `authorizeRead` returns (ADR-0072). An operation
   * the model does not mention is open; an empty list or a map that grants none of the actor's
   * roles is closed. A conditional grant is decided against `record`; without one the answer is
   * `PERMISSION_NEEDS_RECORD`, so a caller loads the record and asks again rather than guessing.
   * A condition that cannot be evaluated grants nothing (ADR-0008).
   */
  canOperate(
    entityName: string,
    operation: string,
    actor?: ActorContext,
    record?: Record<string, unknown>
  ): CanResult {
    const entity = this.ir.entities?.[entityName];
    if (!entity) {
      return {
        allowed: false,
        code: "UNKNOWN_ENTITY",
        reason: `Entity '${entityName}' is not in the model`,
      };
    }

    // No actor, or an actor with no roles, satisfies nothing. Written out, because the whole
    // point of ADR-0008 is that this branch is never accidentally permissive.
    const roles = actor && Array.isArray(actor.roles) ? actor.roles : [];

    // A model that declares `create`, `update` or `delete` as an action says who may do that, by
    // whichever way it is asked for (ADR-0064).
    const required: unknown = BUILT_IN_WRITES.has(operation) ? entity.actions?.[operation]?.roles : undefined;
    if (!holdsRole(required, roles)) {
      return {
        allowed: false,
        code: "PERMISSION_DENIED",
        reason: `The action '${operation}' of '${entityName}' requires one of [${[required].flat().join(", ")}]`,
      };
    }

    const permissions = entity.permissions as Record<string, unknown> | undefined;
    if (!permissions || !Object.prototype.hasOwnProperty.call(permissions, operation)) {
      return { allowed: true };
    }
    return this.decideGrant(entityName, permissions[operation], `'${operation}' on '${entityName}'`, actor, record);
  }

  /**
   * Whether the actor may read a field, or set it in a create or an update (ADR-0076).
   *
   * This narrows what `canOperate` answers for the record, so ask that first. A field that says
   * nothing is up to the entity. A condition is about the record, as it is for the entity, and
   * without a record the answer is `PERMISSION_NEEDS_RECORD`.
   */
  canUseField(
    entityName: string,
    fieldName: string,
    operation: FieldOperation,
    actor?: ActorContext,
    record?: Record<string, unknown>
  ): CanResult {
    const fields = this.ir.entities?.[entityName]?.fields as Record<string, { permissions?: Record<string, unknown> }> | undefined;
    // What a store keeps is also asked for by the name that a database gives it.
    const name = fields && !Object.hasOwn(fields, fieldName) ? Object.keys(fields).find((field) => snakeCase(field) === fieldName) : fieldName;
    const permissions = name === undefined ? undefined : fields?.[name]?.permissions;
    if (!permissions || !Object.hasOwn(permissions, operation)) return { allowed: true };
    return this.decideGrant(entityName, permissions[operation], `'${operation}' of '${entityName}.${name}'`, actor, record);
  }

  /**
   * The fields that the actor may not read of a record, of those it may read. Without a record, the
   * ones that it may not read of every record: those that a list cannot be filtered or sorted by.
   */
  hiddenFields(entityName: string, actor?: ActorContext, record?: Record<string, unknown>): string[] {
    const fields = (this.ir.entities?.[entityName]?.fields ?? {}) as Record<string, { permissions?: Record<string, unknown> }>;
    return Object.keys(fields).filter(
      (name) => fields[name]?.permissions?.read !== undefined && !this.canUseField(entityName, name, "read", actor, record).allowed
    );
  }

  /** The record as the actor may read it: without the fields that `hiddenFields` names. */
  visibleRecord(entityName: string, record: Record<string, unknown>, actor?: ActorContext): Record<string, unknown> {
    const hidden = this.hiddenFields(entityName, actor, record);
    if (hidden.length === 0) return record;
    return Object.fromEntries(Object.entries(record).filter(([name]) => !hidden.includes(name)));
  }

  /** What a grant of `permissions` answers the actor. `what` names what is asked for. */
  private decideGrant(
    entityName: string,
    declared: unknown,
    what: string,
    actor: ActorContext | undefined,
    record: Record<string, unknown> | undefined
  ): CanResult {
    const roles = actor && Array.isArray(actor.roles) ? actor.roles : [];
    if (Array.isArray(declared)) {
      if (declared.length > 0 && declared.some((role) => roles.includes(role))) return { allowed: true };
      return {
        allowed: false,
        code: "PERMISSION_DENIED",
        reason:
          declared.length === 0
            ? `${what} is granted to no role`
            : `${what} requires one of [${declared.join(", ")}]`,
      };
    }

    if (isPlainRecord(declared)) {
      const grants = roles
        .filter((role) => Object.prototype.hasOwnProperty.call(declared, role))
        .map((role) => declared[role]);
      if (grants.some((grant) => grant === true)) return { allowed: true };

      const conditions = grants.filter((grant): grant is string => typeof grant === "string");
      if (conditions.length > 0) {
        if (!record) {
          return {
            allowed: false,
            code: "PERMISSION_NEEDS_RECORD",
            reason: `${what} is granted to this actor only under a condition on the record`,
          };
        }
        const decoded = this.exactRecord(entityName, record);
        for (const condition of conditions) {
          try {
            // A condition is a predicate, not a cell: compiled as written, never read as a word.
            const expression = compileExpression(condition);
            if (evaluate(expression, this.evalContext({ record: decoded, data: decoded, actor })) === true) {
              return { allowed: true };
            }
          } catch {
            // A condition that cannot be parsed or evaluated grants nothing.
          }
        }
      }
      const granted = Object.entries(declared)
        .filter(([, grant]) => grant !== false)
        .map(([role]) => role);
      return {
        allowed: false,
        code: "PERMISSION_DENIED",
        reason: `${what} requires one of [${granted.join(", ")}]${conditions.length > 0 ? " under its condition" : ""}`,
      };
    }

    // A permission in a shape the language does not define grants nothing.
    return {
      allowed: false,
      code: "PERMISSION_DENIED",
      reason: `${what} has a permission this engine cannot read`,
    };
  }

  queryPlan(
    queryName: string,
    params: Record<string, unknown> = {},
    actor?: ActorContext
  ): QueryPlan {
    let queryDef = this.ir.queries?.[queryName];
    let targetEntity = queryDef?.from ?? queryDef?.entity;

    if (!queryDef) {
      for (const [eName, ent] of Object.entries(this.ir.entities ?? {})) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const q = (ent as any).queries?.[queryName];
        if (q) {
          queryDef = q;
          targetEntity = eName;
          break;
        }
      }
    }

    if (!queryDef) {
      if (this.ir.entities?.[queryName]) {
        queryDef = { from: queryName, limit: 20 };
        targetEntity = queryName;
      } else {
        throw new Error(`Query '${queryName}' not defined in model`);
      }
    }

    targetEntity = targetEntity ?? queryDef.from ?? Object.keys(this.ir.entities ?? {})[0] ?? "";

    // A plan is a security decision as much as a query, so a refused read throws here rather than
    // producing a plan with no constraint in it. Returning `readFilter()`'s null on refusal is
    // precisely the hole ADR-0040 closes: a plan built with no predicate is a plan that returns
    // every row, and the named-query path is where that would have been hardest to notice.
    const scope = this.authorizeRead(targetEntity, actor);
    if (!scope.allowed) {
      const error = new Error(`${scope.reason} (${scope.code})`);
      error.name = "ReadScopeError";
      throw error;
    }

    const rf = scope.where;
    let combinedWhere: ExprNode | undefined;

    if (queryDef.where && rf) {
      combinedWhere = ["and", queryDef.where, rf] as unknown as ExprNode;
    } else if (queryDef.where) {
      combinedWhere = queryDef.where;
    } else if (rf) {
      combinedWhere = rf;
    }

    const pageSize = (queryDef as { pageSize?: number }).pageSize ?? queryDef.limit;
    // Without a `maxLimit`, a page the model itself asks for is not cut down to the default of 100.
    const maxLimit = (queryDef as { maxLimit?: number }).maxLimit ?? Math.max(100, Number(pageSize ?? 0));
    const limit = Math.min(Number(params.limit ?? pageSize ?? 20), maxLimit);
    const page = Number(params.page ?? 1);
    const offset = Number(params.offset ?? (page > 1 ? (page - 1) * limit : 0));

    let orderBy: Array<{ field: string; direction: "asc" | "desc" }> | undefined;
    if (queryDef.orderBy) {
      if (Array.isArray(queryDef.orderBy)) {
        orderBy = queryDef.orderBy;
      } else if (typeof queryDef.orderBy === "string") {
        const [f, dir] = queryDef.orderBy.split(" ");
        orderBy = [{ field: f, direction: dir?.toLowerCase() === "desc" ? "desc" : "asc" }];
      }
    }

    return {
      query: queryName,
      entity: targetEntity,
      select: queryDef.select,
      where: combinedWhere,
      orderBy,
      limit,
      offset,
      params,
    };
  }

  // ---------------------------------------------------------------------------
  // Reactive Policies, Decision Tables, and Schedules
  // ---------------------------------------------------------------------------

  react(
    event: CloudEvent | { name?: string; type?: string; data?: unknown },
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    _contextState?: Record<string, unknown>
  ): ReactionResult {
    const eventName = event.type ?? (event as { name?: string }).name ?? "";
    const eventData = event.data ?? {};
    const invocations: PolicyInvocation[] = [];

    // A policy writes `event.orderId` or `event.data.orderId`; both resolve. The context
    // carries the envelope, with the payload spread in for the shorter form.
    const eventContext = (extra: Record<string, unknown> = {}): Record<string, unknown> =>
      this.evalContext({
        ...extra,
        event: { ...eventData, ...(event as object), type: eventName, data: eventData },
      });

    const policies = this.ir.policies ?? {};

    for (const [policyName, policyDef] of Object.entries(policies)) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const p = policyDef as any;
      if (!p.on) continue;

      const pattern = p.on;
      // A policy may name its event bare (`OrderPlaced`) or qualified by the owning
      // context (`orders.OrderPlaced`). The emitted CloudEvent carries the bare type.
      const barePattern = pattern.includes(".") ? pattern.slice(pattern.lastIndexOf(".") + 1) : pattern;
      const matches =
        pattern === "*" ||
        pattern === eventName ||
        barePattern === eventName ||
        (pattern.endsWith("*") && eventName.startsWith(pattern.slice(0, -1)));

      if (!matches) continue;

      if (p.when !== undefined && p.when !== null) {
        try {
          const condition = typeof p.when === "string" ? compileExpression(p.when) : (p.when as ExprNode);
          const passed = Boolean(evaluate(condition, eventContext({ eventMetadata: event })));
          if (!passed) continue;
        } catch {
          continue;
        }
      }

      let targetId: string | undefined;
      if (p.target !== undefined && p.target !== null) {
        const asString =
          typeof p.target === "string"
            ? (() => {
                const node = this.asExpression(p.target as string);
                if (!node) return p.target as string;
                try {
                  const value = evaluate(node, eventContext());
                  return value === null || value === undefined ? "" : String(value);
                } catch {
                  return p.target as string;
                }
              })()
            : String(p.target);
        targetId = String(asString ?? "");
      }

      // `with` is the documented, schema-checked key; `input` stays accepted for a host
      // that builds a policy programmatically.
      const bindings = (p.with ?? p.input) as Record<string, unknown> | undefined;
      const input: Record<string, unknown> = {};
      if (bindings && typeof bindings === "object") {
        for (const [k, v] of Object.entries(bindings)) {
          // A cell is a literal (`issued`), a bind (`event.data.orderId`), or a K1
          // operation (`concat(...)`, `now()`). Anything that is not one of those stays
          // exactly as written.
          const node = v && typeof v === "object" ? (v as ExprNode) : typeof v === "string" ? this.asExpression(v) : null;
          if (node) {
            try {
              input[k] = evaluate(node, eventContext());
              continue;
            } catch {
              input[k] = v;
              continue;
            }
          }
          input[k] = v;
        }
      }

      invocations.push({
        policy: policyName,
        action: p.run,
        targetId,
        input: withoutDecimals(input),
        // Idempotent policy execution keyed by event id and policy name (PLAN.md §7.7).
        idempotencyKey: `${(event as { id?: string }).id ?? eventName}:${policyName}`,
      });
    }

    return {
      handled: invocations.length > 0,
      invocations,
    };
  }

  decide(
    tableOrName: DecisionTableDef | string,
    input: Record<string, unknown>,
    now?: string | Date
  ): DecisionResult {
    const declared: DecisionTableDef | undefined =
      typeof tableOrName === "string" ? this.ir.decisions?.[tableOrName] : tableOrName;

    if (!declared) {
      return {
        matched: false,
        hitCount: 0,
        error: `Decision table '${String(tableOrName)}' not found`,
        code: "TABLE_NOT_FOUND",
      };
    }

    let table: DecisionTableDef = declared;

    // A versioned table (PLAN.md §5.12) decides with the rows of the period that
    // contains the effective date, so a fee change applies from its own day.
    if (Array.isArray(table.versions) && table.versions.length > 0) {
      const tableName = table.name || String(tableOrName);
      const chosen = this.applicableVersion(
        table.versions,
        this.effectiveDateOf(table.effectiveDate, input, now)
      );
      if (chosen.error !== undefined) {
        return { matched: false, hitCount: 0, error: chosen.error, code: chosen.code };
      }
      table = {
        ...table,
        rows: chosen.version.rows,
        rules: chosen.version.rules,
      };
    }

    const hitPolicy: DecisionHitPolicy = table.hitPolicy ?? "first";
    const matchingOutputs: Record<string, unknown>[] = [];

    for (const rule of this.decisionRules(table)) {
      let ruleMatched = true;

      for (let i = 0; i < table.inputs.length; i++) {
        const col = table.inputs[i]!;
        const cell = rule.inputs[i];
        const val = input[col.name];

        if (cell === "-" || cell === undefined || cell === null) {
          continue;
        }

        if (typeof cell === "string") {
          const trimmed = cell.trim();
          if (trimmed === "-" || trimmed === "") continue;

          // A cell that is no range is a text, and a value that is no number is inside no range:
          // both go on to the comparison as text, so neither matches a row it does not name.
          const range = isNumeric(val) ? DECISION_RANGE.exec(trimmed) : null;
          const against = (bound: string) => compareNumeric(val as Numeric, exactDecimal(bound.trim()) ?? Number(bound));
          if (trimmed.startsWith(">=") && isNumeric(val)) {
            if (!(against(trimmed.slice(2)) >= 0)) { ruleMatched = false; break; }
          } else if (trimmed.startsWith(">") && isNumeric(val)) {
            if (!(against(trimmed.slice(1)) > 0)) { ruleMatched = false; break; }
          } else if (trimmed.startsWith("<=") && isNumeric(val)) {
            if (!(against(trimmed.slice(2)) <= 0)) { ruleMatched = false; break; }
          } else if (trimmed.startsWith("<") && isNumeric(val)) {
            if (!(against(trimmed.slice(1)) < 0)) { ruleMatched = false; break; }
          } else if (range) {
            const [, leftBracket, minStr, maxStr, rightBracket] = range;
            const minOk = leftBracket === "[" ? against(minStr!) >= 0 : against(minStr!) > 0;
            const maxOk = rightBracket === "]" ? against(maxStr!) <= 0 : against(maxStr!) < 0;
            if (!minOk || !maxOk) { ruleMatched = false; break; }
          } else if (trimmed.includes(",")) {
            const allowed = trimmed.split(",").map((s) => s.trim().replace(/^['"]|['"]$/g, ""));
            if (!allowed.includes(String(val))) {
              ruleMatched = false;
              break;
            }
          } else {
            const cleanStr = trimmed.replace(/^['"]|['"]$/g, "");
            if (String(val) !== cleanStr) {
              ruleMatched = false;
              break;
            }
          }
        } else if (typeof cell === "number" || typeof cell === "boolean") {
          if (!sameScalar(val, cell)) {
            ruleMatched = false;
            break;
          }
        } else if (typeof cell === "object") {
          try {
            const passed = Boolean(evaluate(cell as ExprNode, { cell: val, input, value: val }));
            if (!passed) { ruleMatched = false; break; }
          } catch {
            ruleMatched = false;
            break;
          }
        }
      }

      if (ruleMatched) {
        try {
          matchingOutputs.push(this.resolveDecisionOutputs(rule.outputs, table.outputs ?? [], input, now));
        } catch (err) {
          // A cell that asks another table, which does not decide.
          if (!(err instanceof DecisionError)) throw err;
          return { matched: false, hitCount: 0, error: err.message, code: err.code };
        }
        if (hitPolicy === "first") {
          break;
        }
      }
    }

    if (matchingOutputs.length === 0) {
      const tableName = table.name || String(tableOrName);
      return {
        matched: false,
        hitCount: 0,
        error: `Decision table '${tableName}' matched no row`,
        code: "DECISION_NO_MATCH",
      };
    }

    if (hitPolicy === "unique") {
      if (matchingOutputs.length > 1) {
        const tableName = table.name || String(tableOrName);
        return {
          matched: false,
          hitCount: matchingOutputs.length,
          error: `Unique hit policy violated: ${matchingOutputs.length} rules matched in '${tableName}'`,
          code: "UNIQUE_VIOLATION",
        };
      }
      return {
        matched: true,
        hitCount: 1,
        outputs: matchingOutputs[0],
      };
    }

    if (hitPolicy === "collect") {
      return {
        matched: true,
        hitCount: matchingOutputs.length,
        outputs: matchingOutputs,
      };
    }

    return {
      matched: true,
      hitCount: matchingOutputs.length,
      outputs: matchingOutputs[0],
    };
  }

  schedules(
    entityName: string,
    record: Record<string, unknown>,
    now?: string | Date
  ): ScheduledTrigger[] {
    const entity = this.ir.entities?.[entityName];
    if (!entity) return [];

    const triggers: ScheduledTrigger[] = [];
    const nowIso = now
      ? (typeof now === "string" ? now : now.toISOString())
      : new Date().toISOString();
    const recordId = record.id !== undefined ? String(record.id) : (record._id !== undefined ? String(record._id) : undefined);
    const statusField = entity.workflow?.field ?? "status";
    const currentStatus = record[statusField];

    // 1. Workflow transitions with timer or after
    if (entity.workflow?.transitions) {
      for (const [transName, transDef] of Object.entries(entity.workflow.transitions)) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const t = transDef as any;
        if (!t.timer && !t.after) continue;

        // If transition has 'from', it only triggers if current record matches 'from'
        if (t.from && currentStatus !== undefined) {
          const matches = t.from === currentStatus || (Array.isArray(t.from) && t.from.includes(currentStatus));
          if (!matches) continue;
        }

        let triggerAtIso: string | undefined;
        const durStr = t.after ?? (typeof t.timer === "string" ? t.timer : t.timer?.after);

        if (durStr) {
          try {
            triggerAtIso = addDuration(nowIso, String(durStr));
          } catch {
            // Fallback to legacy numeric parsing if needed
            const match = String(durStr).match(/^(\d+)([smhd])$/i);
            if (match) {
              const qty = Number(match[1]);
              const unit = match[2]!.toLowerCase();
              const multipliers: Record<string, number> = {
                s: 1000,
                m: 60 * 1000,
                h: 60 * 60 * 1000,
                d: 24 * 60 * 60 * 1000,
              };
              const ms = new Date(nowIso).getTime() + qty * (multipliers[unit] ?? 1000);
              triggerAtIso = new Date(ms).toISOString();
            }
          }
        } else if (t.timer?.at) {
          const at = record[t.timer.at] ? parseInstant(String(record[t.timer.at])) : undefined;
          if (at) triggerAtIso = at.toISOString();
        }

        if (triggerAtIso) {
          triggers.push({
            id: `trig_${entityName}_${transName}_${recordId ?? "0"}`,
            entity: entityName,
            recordId,
            type: "timer",
            target: `${entityName}.${transName}`,
            triggerAt: triggerAtIso,
            payload: { transition: transName },
          });
        }
      }
    }

    // 2. Workflow tasks with SLA due and onOverdue
    if (entity.workflow?.tasks) {
      for (const [taskName, taskDef] of Object.entries(entity.workflow.tasks)) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const task = taskDef as any;
        if (task.due && task.onOverdue) {
          if (task.state && currentStatus !== undefined && task.state !== currentStatus) {
            continue;
          }
          try {
            const triggerAtIso = addDuration(nowIso, String(task.due));
            triggers.push({
              id: `trig_task_${entityName}_${taskName}_${recordId ?? "0"}`,
              entity: entityName,
              recordId,
              type: "timer",
              target: `${entityName}.${task.onOverdue}`,
              triggerAt: triggerAtIso,
              payload: { task: taskName, transition: task.onOverdue },
            });
          } catch {
            // Ignore
          }
        }
      }
    }

    // 3. Document or entity-level recurring schedules (PLAN.md §5.9)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const allSchedules: Record<string, any> = {
      ...(entity as any).schedules,
      ...(this.ir as any).schedules,
    };

    for (const [sName, sDef] of Object.entries(allSchedules)) {
      if (sDef && sDef.cron) {
        try {
          const nextRun = getNextCronRun(sDef.cron, nowIso, this.ir.meta?.timezone);
          triggers.push({
            id: `sched_${entityName}_${sName}`,
            entity: entityName,
            type: "cron",
            target: sDef.run ?? sDef.action ?? `${entityName}.${sName}`,
            triggerAt: nextRun.toISOString(),
            expression: sDef.cron,
            payload: { for: sDef.for, schedule: sName, ...(sDef.input === undefined ? {} : { input: sDef.input }) },
          });
        } catch {
          // Ignore
        }
      }
    }

    return triggers;
  }

  // ---------------------------------------------------------------------------
  // Backward Compatible Aliases
  // ---------------------------------------------------------------------------

  transition(
    entityName: string,
    record: Record<string, unknown>,
    transitionName: string,
    actor?: ActorContext,
    now?: string | Date
  ): ExecutionResult {
    const res = this.run(entityName, transitionName, record, {}, actor, { now });
    if (!res.ok && res.error === "UNKNOWN_OPERATION") {
      return { ...res, error: "UNKNOWN_TRANSITION" };
    }
    return res;
  }

  executeAction(
    entityName: string,
    record: Record<string, unknown>,
    actionName: string,
    input?: Record<string, unknown>,
    actor?: ActorContext,
    now?: string | Date
  ): ExecutionResult {
    return this.run(entityName, actionName, record, input ?? {}, actor, { now });
  }

  runExample(example: DeclarativeExample): { passed: boolean; error?: string; actual: ExecutionResult } {
    const [entityName, opName] = example.run.split(".");
    if (!entityName || !opName) {
      return {
        passed: false,
        error: `Invalid run target: ${example.run}`,
        actual: { ok: false, error: "INVALID_TARGET" },
      };
    }

    const actual = this.run(entityName, opName, example.record, example.input ?? {}, example.actor);

    if (actual.ok !== example.expect.ok) {
      return {
        passed: false,
        error: `Expected ok=${example.expect.ok} but got ok=${actual.ok}`,
        actual,
      };
    }

    if (example.expect.error && actual.error !== example.expect.error) {
      return {
        passed: false,
        error: `Expected error='${example.expect.error}' but got '${actual.error}'`,
        actual,
      };
    }

    if (example.expect.record && actual.record) {
      for (const [k, expectedVal] of Object.entries(example.expect.record)) {
        if (actual.record[k] !== expectedVal) {
          return {
            passed: false,
            error: `Expected record.${k}=${expectedVal} but got ${actual.record[k]}`,
            actual,
          };
        }
      }
    }

    return { passed: true, actual };
  }
}

/** A timer that asks for no moment there is. It refuses the operation, as a table that does not decide does. */
class TimerError extends Error {
  readonly code = "TIMER_INVALID";
}

/**
 * When a timer goes off: a duration from now, or the moment a field of the record holds, as `at` names
 * it. An empty field asks for no timer.
 */
function timerAt(timer: unknown, record: Record<string, unknown>, nowIso: string, name: string): string | undefined {
  const { after, at } = isPlainRecord(timer) ? timer : { after: timer, at: undefined };
  if (after) {
    try {
      return addDuration(nowIso, String(after));
    } catch {
      throw new TimerError(`'${String(after)}' of '${name}' is not a duration`);
    }
  }
  if (typeof at !== "string") throw new TimerError(`The timer of '${name}' has neither 'after' nor 'at'`);
  const moment = record[at];
  if (!moment) return undefined;
  const instant = parseInstant(moment instanceof Date ? moment : String(moment));
  if (!instant) throw new TimerError(`'${at}' of '${name}' holds no date`);
  return instant.toISOString();
}

/** One period as the engine reads it: a rule's check, or a table's rows. */
interface EffectiveVersion {
  validFrom?: string;
  validTo?: string;
  check?: unknown;
  message?: string;
  rows?: DecisionRow[];
  rules?: DecisionRule[];
}

/** The day that a date or a moment is written with, or `null` when it starts with none. Periods are days. */
function dayOf(value: unknown): number | null {
  const text = value instanceof Date ? (parseInstant(value)?.toISOString() ?? "") : String(value ?? "");
  return parseInstant(text.trim().slice(0, 10))?.getTime() ?? null;
}

function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}
