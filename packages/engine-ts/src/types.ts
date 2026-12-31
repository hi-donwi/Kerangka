/**
 * Kerangka TypeScript Reference Engine Types
 * Specification Version: 0.2
 * Status: Draft
 * License: Apache-2.0
 */

import { ExprNode } from "@kerangka/k1";
import type { FileRefVerifier } from "@kerangka/ports";

/** Optional request-scoped verifier for FileRef IDs; absence denies file references. */
export interface EngineOptions {
  fileRefVerifier?: FileRefVerifier;
}

export interface ActorContext {
  id?: string;
  roles?: string[];
  tenantId?: string;
  [key: string]: unknown;
}

export interface ValidationErrorItem {
  id?: string;
  field?: string;
  message: string;
  code: string;
}

export interface ValidationResult {
  valid: boolean;
  errors: ValidationErrorItem[];
}

/**
 * CloudEvents 1.0 specification compliant domain event envelope.
 * (ADR-0023: CloudEvents Envelope for Domain Events)
 */
export interface CloudEvent<T = unknown> {
  specversion: "1.0";
  id: string;
  source: string;
  type: string;
  name?: string; // Optional convenience alias for type
  time: string; // ISO 8601
  datacontenttype: "application/json";
  data: T;
  subject?: string;
  tenantid?: string;
  traceparent?: string;
  [extension: string]: unknown;
}

/**
 * Pure engine side effects produced during execution (ADR-0005).
 */
export type Effect =
  | { type: "emit"; event: CloudEvent }
  | { type: "call"; extension: string; input: Record<string, unknown> }
  | { type: "persist"; entity: string; record: Record<string, unknown>; isNew?: boolean }
  | { type: "notify"; recipient: string; template: string; params: Record<string, unknown> }
  | { type: "timer"; at: string; action: string; target: string; payload?: Record<string, unknown> }
  | { type: "cancel-timer"; target: string; action?: string };

/** For whom, and in which tenant, a new record is made. */
export interface NewRecordContext {
  actor?: ActorContext;
  /** The tenant the record belongs to. */
  tenantId?: string;
  /** The key of the record where the input names none. Without one the store makes it. */
  newKey?: string;
  now?: string | Date;
}

export type NewRecordDecision =
  | { ok: true; record: Record<string, unknown>; events: CloudEvent[]; effects: Effect[] }
  | { ok: false; code: string; reason: string; errors: ValidationErrorItem[] };

/** A record that a `create` statement made. */
export interface CreatedRecord {
  entity: string;
  record: Record<string, unknown>;
}

export type CreatedRecordsDecision =
  | { ok: true; records: CreatedRecord[] }
  | { ok: false; code: "TENANT_REQUIRED" | "PERMISSION_DENIED"; reason: string };

export interface TraceStep {
  step: "role_check" | "state_check" | "guard" | "compute" | "mutation" | "invariants" | "effects";
  passed: boolean;
  details?: string;
  durationMs?: number;
  metadata?: Record<string, unknown>;
}

export interface ExecutionTrace {
  operation: string;
  entity: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  actor?: ActorContext;
  steps: TraceStep[];
}

/**
 * The outcome of asking whether a read may proceed, and under what predicate.
 *
 * A discriminated union rather than a predicate or null, because the two answers have to travel
 * together. Returning null for "refused" is what let a tenant-scoped read with no caller proceed
 * unconstrained; see ADR-0040.
 */
export type ReadScope =
  | { allowed: true; where: ExprNode | null }
  | { allowed: false; code: string; reason: string };

/**
 * One entry of a dashboard view (`views.<id>.dashboard[]`): a label, exactly one aggregate
 * (`count: "Invoice"`, `sum: "Invoice.total"`, `avg: "Invoice.total"`), and an optional K1
 * predicate over each record.
 */
export interface KpiDefinition {
  kpi?: string;
  count?: string;
  sum?: string;
  avg?: string;
  where?: string;
}

/** What a KPI aggregates: a count of an entity's records, or a numeric field of them. */
export interface KpiSource {
  aggregate: "count" | "sum" | "avg";
  entity: string;
  field?: string;
}

export type KpiOutcome = { ok: true; value: number } | { ok: false; code: "KPI_INVALID"; reason: string };

export interface CanResult {
  allowed: boolean;
  reason?: string;
  code?: string;
}

export interface AvailableOperation {
  name: string;
  type: "action" | "transition";
  label?: string;
  targetStatus?: string;
  roles?: string[];
  inputSchema?: Record<string, unknown>;
}

export interface ExecutionPlan {
  ok: boolean;
  error?: string;
  code?: string;
  patch?: Record<string, unknown>;
  projectedRecord?: Record<string, unknown>;
  events?: CloudEvent[];
  effects?: Effect[];
}

export interface RunOptions {
  now?: string | Date;
  trace?: boolean;
  eventSource?: string;
  idempotencyKey?: string;
}

export interface ExecutionResult<T = Record<string, unknown>> {
  ok: boolean;
  record?: T;
  error?: string;
  code?: string;
  message?: string;
  events?: CloudEvent[];
  effects?: Effect[];
  sideEffects?: unknown[];
  trace?: ExecutionTrace;
}

export interface DeclarativeExample {
  name: string;
  run: string; // e.g. "Invoice.send" or "StockItem.reserve" or "Todo.toggle"
  record: Record<string, unknown>;
  input?: Record<string, unknown>;
  actor?: ActorContext;
  expect: {
    ok: boolean;
    error?: string;
    record?: Record<string, unknown>;
  };
}

export interface QueryPlan {
  query: string;
  entity: string;
  select?: string[];
  where?: ExprNode;
  orderBy?: Array<{ field: string; direction: "asc" | "desc" }>;
  limit: number;
  offset: number;
  params?: Record<string, unknown>;
}

export type DecisionHitPolicy = "first" | "unique" | "collect";

export interface DecisionRule {
  id?: string;
  inputs: Array<string | number | boolean | null | ExprNode>;
  outputs: Record<string, unknown>;
  description?: string;
}

export interface DecisionRow {
  [column: string]: unknown;
}

export interface DecisionTableDef {
  name: string;
  hitPolicy?: DecisionHitPolicy;
  inputs: Array<{ name: string; type?: string }>;
  outputs: Array<{ name: string; type?: string }>;
  /**
   * Canonical form (ADR-0002, `spec/kir.schema.json`): rows keyed by column name.
   * A compiled model always has `rows`; a host that builds a table programmatically
   * may supply `rules` instead. Exactly one of the two is used, `rules` first.
   */
  rows?: DecisionRow[];
  rules?: DecisionRule[];
  /**
   * Effective-dated periods (PLAN.md §5.12). When present, the version whose period
   * contains the effective date supplies the rows.
   */
  versions?: DecisionVersion[];
  /** The input field that selects a version. Defaults to the date of the call. */
  effectiveDate?: string;
}

export interface DecisionVersion {
  validFrom: string;
  validTo?: string;
  rows?: DecisionRow[];
  rules?: DecisionRule[];
}

/** One period of a rule (PLAN.md §5.12), as the engine sees it. */
export interface RuleVersionDef {
  validFrom: string;
  validTo?: string;
  check: unknown;
  message?: string;
}

export interface DecisionResult {
  matched: boolean;
  hitCount: number;
  outputs?: Record<string, unknown> | Array<Record<string, unknown>>;
  error?: string;
  code?: string;
}

export interface ScheduledTrigger {
  id: string;
  entity: string;
  recordId?: string;
  type: "timer" | "cron";
  target: string;
  triggerAt: string;
  expression?: string;
  payload?: Record<string, unknown>;
}

export interface PolicyInvocation {
  policy: string;
  action: string;
  targetId?: string;
  input?: Record<string, unknown>;
  /** Event id plus policy name, so a redelivered event runs a policy once. */
  idempotencyKey?: string;
}

export interface ReactionResult {
  handled: boolean;
  invocations: PolicyInvocation[];
}
