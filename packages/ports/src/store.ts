/**
 * Kerangka Store Port Contract
 * Specification Version: 0.2
 * Status: Draft
 * License: Apache-2.0
 */

import type { WorkClaim, WorkFailure } from "./shared-work.js";

export interface AuditMetadata {
  createdAt?: string;
  updatedAt?: string;
  createdBy?: string;
  updatedBy?: string;
}

/**
 * A query predicate: the plan's `where` node, which is the tuple AST the engine uses.
 *
 * Typed as `unknown` on purpose. The node union — `["and", …]`, `["get", "name"]`, a literal —
 * belongs to `engine-ts`, and `ports` must not grow a dependency on it to name it. Narrowing
 * this to `readonly unknown[]` was tried and is wrong: a plan's `where` may be any node,
 * including a literal, so the narrower type rejects a perfectly good call and buys nothing. A
 * type that is `unknown` but says what a store must do with it is more use than one that is
 * precise about a shape `ports` is not in a position to know.
 *
 * The obligation is the part that matters: see `QueryOptions.where`. Anything a store does not
 * recognise carries no constraint, and a store must not treat an unrecognised node as a reason
 * to return fewer rows.
 */
export type QueryPredicate = unknown;

export interface QueryOptions {
  tenantId?: string;
  /** Free-text search across searchable string fields declared by the entity. */
  search?: string;
  /**
   * Fields that `search` does not look in, because the caller may not read them (ADR-0076). A store
   * that ignores this tells a caller who guesses what a field holds.
   */
  unsearched?: readonly string[];
  limit?: number;
  offset?: number;
  sort?: Record<string, "asc" | "desc">;
  includeSoftDeleted?: boolean;

  /**
   * The plan's full predicate, offered to the store so it can narrow the scan.
   *
   * **Advisory, and narrowing only.** A store may apply any part of this that it can prove is
   * implied by the predicate, and must otherwise ignore it. It may return a superset; it may
   * never return a subset, because a store that is stricter than the engine returns fewer rows
   * than the model promises and nothing reports the difference. The adapter re-evaluates the
   * full predicate over whatever comes back, which is what makes a partial pushdown correct.
   *
   * Equality continues to travel in `QueryFilter`, which every store honours. A store reading
   * this does not need to handle `==` here; see ADR-0039 for why the filter is not widened.
   */
  where?: QueryPredicate;

  /**
   * The page the caller will take out of what `where` leaves (ADR-0058).
   *
   * A store that can prove its database answers the whole of `where` as the engine does returns
   * just this page, counts the rest, and says so with `QueryResult.exact`. Any other store ignores
   * it and returns every candidate, so a caller must look at `exact` before it trusts `total`.
   */
  exactPage?: { limit: number; offset: number };
}

export interface QueryFilter {
  [field: string]: unknown;
}

export interface QueryResult<T = Record<string, unknown>> {
  items: T[];
  total: number;
  limit?: number;
  offset?: number;
  /** `items` is the page asked for with `exactPage`, and `total` counts what the whole `where` keeps. */
  exact?: boolean;
}

export interface OutboxMessage {
  id: string;
  eventType: string;
  payload: unknown;
  aggregateId?: string;
  aggregateType?: string;
  tenantId?: string;
  createdAt?: string;
  dispatchedAt?: string;
  /** How often delivering it failed, and what the last failure was. */
  attempts?: number;
  lastError?: string;
}

export interface TimerEntry {
  id: string;
  target: string;
  payload?: unknown;
  triggerAt: string;
  dispatchedAt?: string;
  /** How often running it failed, and what the last failure was. */
  attempts?: number;
  lastError?: string;
}

/**
 * Why a store refused a write because of a reference between two records: the record a field
 * points to does not exist (`missing-target`, on a create or an update), or the record being
 * deleted is still pointed to by another (`in-use`, on a delete).
 */
export type ReferenceConstraintKind = "missing-target" | "in-use";

/**
 * A write or delete a store refused because of a reference between two records.
 *
 * A store that enforces references with the database's own foreign keys throws this instead of
 * the driver's error, so a caller can answer with a client error ("that contact does not
 * exist", "that contact is still in use") rather than an internal one that carries the driver's
 * wording. A store that does not enforce references never throws it.
 */
export class ReferenceConstraintError extends Error {
  readonly code = "REFERENCE_CONSTRAINT";
  readonly kind: ReferenceConstraintKind;
  readonly entityName?: string;
  readonly recordId?: string;

  constructor(kind: ReferenceConstraintKind, entityName?: string, recordId?: string, message?: string) {
    const subject = entityName ? `a record of ${entityName}` : "a record";
    const defaultMsg =
      kind === "in-use"
        ? entityName && recordId
          ? `${entityName} '${recordId}' is still referenced by other records and cannot be deleted.`
          : "The record is still referenced by other records and cannot be deleted."
        : `A reference on ${subject} points to a record that does not exist.`;
    super(message ?? defaultMsg);
    this.name = "ReferenceConstraintError";
    this.kind = kind;
    this.entityName = entityName;
    this.recordId = recordId;
  }
}

/**
 * A create or an update a store refused because a value is already taken: the key of the
 * record, or a field the model declares `unique`.
 *
 * A store that enforces uniqueness, with a database constraint or with its own check, throws
 * this instead of the driver's error, so a caller can answer with a client error ("that email
 * is already used") rather than an internal one that carries the driver's wording.
 */
export class UniqueConstraintError extends Error {
  readonly code = "UNIQUE_CONSTRAINT";
  readonly entityName?: string;
  /** The property that holds the value that is already taken: a `unique` field, or the entity key. */
  readonly field?: string;

  constructor(entityName?: string, field?: string, message?: string) {
    const where = entityName && field ? `${entityName}.${field}` : (field ?? entityName ?? "The record");
    super(message ?? `${where} must be unique: another record already has this value.`);
    this.name = "UniqueConstraintError";
    this.entityName = entityName;
    this.field = field;
  }
}

/**
 * A query or a write a store refused because it names a property the entity does not have.
 *
 * Property names come from requests, so a store that turns them into column names checks each one
 * and throws this instead of building the statement. A caller answers with a client error.
 */
export class UnknownFieldError extends Error {
  readonly code = "UNKNOWN_FIELD";
  readonly entityName?: string;
  readonly field?: string;

  constructor(entityName?: string, field?: string, message?: string) {
    const subject = entityName ? `${entityName} has no field` : "There is no field";
    super(message ?? (field === undefined ? `${subject} of that name.` : `${subject} ${JSON.stringify(field)}.`));
    this.name = "UnknownFieldError";
    this.entityName = entityName;
    this.field = field;
  }
}

/**
 * A decimal a store refused because it cannot keep every digit of it.
 *
 * A decimal has up to 28 digits (spec/semantics/numbers.md section 2.1). A database whose numbers
 * are binary floats holds 15, and would hand back another amount without a word.
 */
export class DecimalPrecisionError extends Error {
  readonly code = "DECIMAL_PRECISION";
  readonly entityName: string;
  readonly field: string;

  constructor(entityName: string, field: string, digits: number) {
    super(`${entityName}.${field} has more than ${digits} significant digits, which this store cannot keep exactly.`);
    this.name = "DecimalPrecisionError";
    this.entityName = entityName;
    this.field = field;
  }
}

export class VersionConflictError extends Error {
  readonly code = "VERSION_CONFLICT";
  readonly entityName?: string;
  readonly recordId?: string;
  readonly expectedVersion?: number;
  readonly actualVersion?: number;

  constructor(
    entityName?: string,
    recordId?: string,
    expectedVersion?: number,
    actualVersion?: number,
    message?: string
  ) {
    const defaultMsg =
      entityName && recordId
        ? `Version conflict on ${entityName}:${recordId} (expected ${expectedVersion}, got ${actualVersion})`
        : "Record version conflict: expected version does not match current version";
    super(message ?? defaultMsg);
    this.name = "VersionConflictError";
    this.entityName = entityName;
    this.recordId = recordId;
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }
}

export interface StorePort {
  /**
   * Retrieves a single entity record by its unique key.
   */
  get<T = Record<string, unknown>>(
    entityName: string,
    id: string | number,
    options?: { tenantId?: string }
  ): Promise<T | null>;

  /**
   * Finds records matching an optional query filter and pagination options.
   *
   * The order is total: records that sort the same, and records of a query without a sort, come
   * in an order that stays the same between calls. Without one a record can be on two pages, and
   * another on none.
   */
  find<T = Record<string, unknown>>(
    entityName: string,
    filter?: QueryFilter,
    options?: QueryOptions
  ): Promise<QueryResult<T>>;

  /**
   * Persists a new entity record.
   */
  create<T = Record<string, unknown>>(
    entityName: string,
    record: Record<string, unknown>,
    options?: { tenantId?: string; actor?: { id?: string } }
  ): Promise<T>;

  /**
   * Updates an existing entity record by ID with optional optimistic concurrency version check.
   */
  update<T = Record<string, unknown>>(
    entityName: string,
    id: string | number,
    patch: Record<string, unknown>,
    options?: { tenantId?: string; actor?: { id?: string }; expectedVersion?: number }
  ): Promise<T>;

  /**
   * Deletes a record by ID (supports soft delete if configured in entity model).
   *
   * With `expectedVersion`, only the record that the caller decided on is deleted: one that has
   * another version by now is refused with a `VersionConflictError`, as in an update.
   */
  delete(
    entityName: string,
    id: string | number,
    options?: { tenantId?: string; soft?: boolean; actor?: { id?: string }; expectedVersion?: number }
  ): Promise<boolean>;

  /**
   * Executes a callback within an isolated ACID transaction.
   *
   * What the callback does, through the store it is handed or through this one, is stored when it
   * resolves and undone when it rejects. Nothing else is: a write made elsewhere in the process
   * while the transaction is open neither joins it nor is lost with it. A transaction inside the
   * callback is nested, and a failure of it undoes only its own work. The store that is handed
   * over is refused once the transaction is over.
   */
  transaction<R>(fn: (txStore: StorePort) => Promise<R>): Promise<R>;
  /**
   * Runs `work` once the transaction the caller is in is committed, and never when it is undone.
   * Outside of a transaction it runs at once. What it does is no part of the transaction, so it
   * handles its own errors.
   */
  afterCommit?(work: () => Promise<void>): Promise<void>;

  // Transactional Outbox (ADR-0023 / PLAN.md §8.1)
  /** Stores a message. With a claim it belongs to its owner from the start, so no other server takes it. */
  enqueueOutbox(message: OutboxMessage, claim?: WorkClaim): Promise<void>;
  /** Reads the messages that are not dispatched, the claimed ones included. It takes none of them. */
  fetchPendingOutbox(limit?: number): Promise<OutboxMessage[]>;
  markOutboxDispatched(id: string): Promise<void>;
  /**
   * Takes messages that are not dispatched and that nobody holds, oldest first (ADR-0059). Two
   * callers never get the same message while a lease lasts. A store without it hands every message
   * to every server that asks.
   */
  claimOutbox?(claim: WorkClaim, limit?: number): Promise<OutboxMessage[]>;
  /** Gives a message back, if the owner still holds it. With a failure the attempt is counted. */
  releaseOutbox?(id: string, owner: string, failure?: WorkFailure): Promise<void>;

  // Database Timer Table (ADR-0015 / PLAN.md §8.1)
  /** Stores a timer. An id that is taken keeps the timer it has, so one may be planned twice. */
  enqueueTimer(entry: TimerEntry): Promise<void>;
  /** Reads the timers that are due, the claimed ones included. It takes none of them. */
  fetchDueTimers(now?: string | Date, limit?: number): Promise<TimerEntry[]>;
  markTimerDispatched(id: string): Promise<void>;
  /** Takes timers that are due at `now` and that nobody holds, as `claimOutbox` does with messages. */
  claimDueTimers?(claim: WorkClaim, now?: string | Date, limit?: number): Promise<TimerEntry[]>;
  releaseTimer?(id: string, owner: string, failure?: WorkFailure): Promise<void>;
  /** Lets a timer go off again, at `triggerAt`, for anyone to take. One that is dispatched stays so. */
  rescheduleTimer?(id: string, triggerAt: string): Promise<void>;
}
