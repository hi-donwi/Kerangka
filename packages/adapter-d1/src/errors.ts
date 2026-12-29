/**
 * Turns the SQLite errors of a D1 batch into the store port errors a caller answers to.
 * License: Apache-2.0
 */

import { ReferenceConstraintError, UniqueConstraintError, VersionConflictError } from "@kerangka/ports";
import type { ErrorResolver, WriteContext } from "./statements.js";

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A column named in `UNIQUE constraint failed: table.column, ...`. */
export function uniqueColumnOf(message: string): string | undefined {
  const named = /constraint failed: (.+)$/.exec(message)?.[1]?.split(", ") ?? [];
  const last = named.at(-1);
  return last?.includes(".") ? last.split(".").at(-1) : undefined;
}

/** The context of a guard that failed, or undefined when another error failed the batch. */
export function guardKindOf(message: string): "guard_version" | "guard_exists" | "guard_reference" | undefined {
  if (/guard_version/.test(message)) return "guard_version";
  if (/guard_exists/.test(message)) return "guard_exists";
  if (/guard_reference/.test(message)) return "guard_reference";
  return undefined;
}

function conflictError(context: WriteContext, field: string | undefined): UniqueConstraintError {
  return new UniqueConstraintError(context.entityName, field);
}

/**
 * Rethrows a failed write as the port error it is. Every other error goes through unchanged so a
 * caller still sees the driver's own wording, as `adapter-sqlite` does.
 */
export async function translateWriteError(
  err: unknown,
  context: WriteContext,
  resolver: ErrorResolver
): Promise<never> {
  const message = errorMessage(err);
  const guard = guardKindOf(message);
  if (guard === "guard_version") {
    throw new VersionConflictError(
      context.entityName,
      context.recordId === undefined ? undefined : String(context.recordId),
      context.expectedVersion
    );
  }
  if (guard === "guard_reference" || /FOREIGN KEY constraint failed/i.test(message)) {
    throw new ReferenceConstraintError(
      context.referenceKind ?? "missing-target",
      context.entityName,
      context.recordId === undefined ? undefined : String(context.recordId)
    );
  }
  if (guard === "guard_exists") {
    throw new Error(`Record ${context.entityName} with id ${context.recordId} not found`);
  }
  if (/UNIQUE constraint failed/i.test(message)) {
    const column = uniqueColumnOf(message);
    const fromColumn = column === undefined ? undefined : resolver.propertyOf(column, context.entityName);
    throw conflictError(context, fromColumn ?? (await resolver.conflictField(context)) ?? context.unique?.[0]?.field);
  }
  throw err;
}

/** Picks the write a failed transaction batch belongs to, from the error or the last write. */
export function contextForError(err: unknown, contexts: readonly WriteContext[]): WriteContext {
  const message = errorMessage(err);
  const guard = guardKindOf(message);
  const last = contexts.at(-1);
  if (guard === "guard_version") return contexts.find((context) => context.expectedVersion !== undefined) ?? last ?? { entityName: "?" };
  if (guard === "guard_exists") return contexts.find((context) => context.recordId !== undefined) ?? last ?? { entityName: "?" };
  if (guard === "guard_reference" || /FOREIGN KEY constraint failed/i.test(message)) {
    return contexts.find((context) => context.referenceKind === "in-use") ?? contexts.find((context) => context.referenceKind) ?? last ?? { entityName: "?" };
  }
  if (/UNIQUE constraint failed/i.test(message)) return contexts.find((context) => context.unique?.length) ?? last ?? { entityName: "?" };
  return last ?? { entityName: "?" };
}
