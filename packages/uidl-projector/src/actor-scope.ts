/**
 * Verified ActorContext integration for @kerangka/uidl-projector (M1-K04).
 * Fails closed when actor context is missing, invalid, on the wrong surface,
 * or lacks read/execute permission for the requested model view or action.
 *
 * License: Apache-2.0
 */

import type { KIRDocument } from "@kerangka/compiler";
import {
  ActorContextError,
  assertActorSurface,
  validateActorContext,
  type ActorContext,
  type ActorSurface,
} from "@kerangka/ports";
import type { Viewer } from "./project.js";

export interface VerifiedProjectionOptions {
  readonly actor: ActorContext;
  /** Optional session surface boundary ("workforce" or "portal"). */
  readonly surface?: ActorSurface;
  /** Fields excluded from the projected screen. */
  readonly hidden?: readonly string[];
  /** Fields rendered read-only in a projected form. */
  readonly locked?: readonly string[];
  /** Fields excluded from list sort options. */
  readonly unsorted?: readonly string[];
}

export interface ActionAccessTarget {
  readonly roles?: readonly string[];
  readonly everyone?: true;
}

const UNSAFE_MARKUP_PATTERN = /<\s*script\b|javascript\s*:|\bon[a-z]+\s*=/i;

/**
 * Validates the caller ActorContext and optional session surface boundary.
 * Throws ActorContextError fail-closed if missing, malformed, or wrong surface.
 */
export function verifyProjectionActor(
  actor: ActorContext | undefined,
  surface?: ActorSurface,
): ActorContext {
  if (actor === undefined || actor === null) {
    throw new ActorContextError(
      "TENANT_REQUIRED",
      "A verified ActorContext is required to project this screen.",
      "actor",
    );
  }
  const validated = validateActorContext(actor);
  if (surface !== undefined) {
    return assertActorSurface(validated, surface);
  }
  return validated;
}

/**
 * Builds a projector Viewer solely from a verified ActorContext and explicit
 * field visibility constraints supplied by the host.
 */
export function viewerFromActor(
  actor: ActorContext,
  constraints: Pick<VerifiedProjectionOptions, "hidden" | "locked" | "unsorted"> = {},
): Viewer {
  return {
    roles: [...actor.roles],
    ...(constraints.hidden ? { hidden: [...constraints.hidden] } : {}),
    ...(constraints.locked ? { locked: [...constraints.locked] } : {}),
    ...(constraints.unsorted ? { unsorted: [...constraints.unsorted] } : {}),
  };
}

/** Checks whether a verified actor may read an entity screen (fail-closed for closed models). */
export function canActorReadEntity(
  actor: ActorContext,
  entity: KIRDocument["entities"][string],
  access: KIRDocument["access"],
): boolean {
  if (entity.everyone?.includes("read")) return true;
  const readRule = entity.permissions?.read;
  if (readRule === undefined) return access !== "closed";
  if (readRule === true) return true;
  if (Array.isArray(readRule)) {
    return readRule.some((role) => typeof role === "string" && actor.roles.includes(role));
  }
  if (typeof readRule === "object" && readRule !== null) {
    return Object.keys(readRule).some((role) => role === "everyone" || actor.roles.includes(role));
  }
  return false;
}

/** Throws ActorContextError(PERMISSION_DENIED) if the actor cannot read the entity. */
export function assertActorCanReadEntity(
  actor: ActorContext,
  entityName: string,
  entity: KIRDocument["entities"][string],
  access: KIRDocument["access"],
): void {
  if (!canActorReadEntity(actor, entity, access)) {
    throw new ActorContextError(
      "PERMISSION_DENIED",
      `Actor is not permitted to read entity '${entityName}'.`,
      "roles",
    );
  }
}

/** Checks whether a verified actor may run a declared entity action (fail-closed). */
export function canActorExecuteAction(
  actor: ActorContext,
  action: ActionAccessTarget,
): boolean {
  if (action.everyone === true) return true;
  if (Array.isArray(action.roles)) {
    return action.roles.some((role) => actor.roles.includes(role));
  }
  return false;
}

/** Rejects raw script/HTML-handler payloads inside projected screen data. */
export function assertNoUnsafeMarkup(value: unknown, path = "screen"): void {
  if (typeof value === "string") {
    if (UNSAFE_MARKUP_PATTERN.test(value)) {
      throw new ActorContextError(
        "VALIDATION_FAILED",
        `Projected UIDL contains unsafe markup at '${path}'.`,
        path,
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoUnsafeMarkup(item, `${path}[${index}]`));
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      assertNoUnsafeMarkup(entry, `${path}.${key}`);
    }
  }
}
