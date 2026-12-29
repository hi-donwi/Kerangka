/**
 * A statement a store plans, and what its result means when the batch refuses it.
 * License: Apache-2.0
 */

import type { ReferenceConstraintKind } from "@kerangka/ports";

export interface Statement {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export function statement(sql: string, ...params: unknown[]): Statement {
  return { sql, params };
}

/** A field the write sets, with the value that must stay unique. */
export interface UniqueCheck {
  readonly field: string;
  readonly value: unknown;
}

export interface WriteContext {
  readonly entityName: string;
  readonly recordId?: string | number;
  readonly expectedVersion?: number;
  readonly unique?: readonly UniqueCheck[];
  readonly referenceKind?: ReferenceConstraintKind;
}

export interface WritePlan {
  readonly statements: readonly Statement[];
  /** The record as the caller receives it, or null when the record is gone. */
  readonly record?: Record<string, unknown> | null;
  /** True for a hard delete, so a transaction hides the row before its batch runs. */
  readonly removed?: boolean;
  readonly context: WriteContext;
}

export interface ErrorResolver {
  /** The property a column of a unique violation belongs to, when the message names it. */
  propertyOf(column: string, entityName?: string): string | undefined;
  /** The field taken by another record, asked of the store when the message does not say. */
  conflictField(context: WriteContext): Promise<string | undefined>;
}
