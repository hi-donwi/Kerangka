/**
 * Shared ActorContext contract (Contract 2) for multi-surface Kerangka hosts.
 * Provides fail-closed validation, surface boundary enforcement, and mapping
 * into the existing engine/adapter host actor shape.
 * License: Apache-2.0
 */

export const ACTOR_KINDS = ["workforce", "portal_user", "service", "agent", "anonymous"] as const;
export type ActorKind = (typeof ACTOR_KINDS)[number];

export const ACTOR_SURFACES = ["workforce", "portal"] as const;
export type ActorSurface = (typeof ACTOR_SURFACES)[number];

export interface ActorContext {
  readonly actorKind: ActorKind;
  readonly principalId: string;
  readonly orgId: string;
  readonly workspaceId: string;
  readonly portalTenantId: string | null;
  readonly portalAppId: string | null;
  readonly linkedPartyId: string | null;
  readonly roles: readonly string[];
  readonly unitIds: readonly string[];
  readonly policyVersion: string;
  readonly permissions: readonly string[];
}

export interface HostActor {
  id: string;
  roles: string[];
  tenantId: string;
  actorKind: ActorKind;
  principalId: string;
  orgId: string;
  workspaceId: string;
  portalTenantId: string | null;
  portalAppId: string | null;
  linkedPartyId: string | null;
  unitIds: string[];
  policyVersion: string;
  permissions: string[];
  [key: string]: unknown;
}

export type ActorValidationCode = "TENANT_REQUIRED" | "PERMISSION_DENIED" | "VALIDATION_FAILED";

export class ActorContextError extends Error {
  readonly code: ActorValidationCode;
  readonly field?: string;

  constructor(code: ActorValidationCode, message: string, field?: string) {
    super(message);
    this.name = "ActorContextError";
    this.code = code;
    this.field = field;
  }
}

const SURFACE_ALLOWED_KINDS: Readonly<Record<ActorSurface, ReadonlySet<ActorKind>>> = {
  workforce: new Set<ActorKind>(["workforce", "service", "agent"]),
  portal: new Set<ActorKind>(["portal_user", "anonymous"]),
};

const ACTOR_KIND_SET: ReadonlySet<string> = new Set<string>(ACTOR_KINDS);
const ACTOR_SURFACE_SET: ReadonlySet<string> = new Set<string>(ACTOR_SURFACES);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function readRequiredString(record: Record<string, unknown>, field: string, code: ActorValidationCode): string {
  const value = record[field];
  if (!isNonEmptyString(value)) {
    throw new ActorContextError(code, `ActorContext field '${field}' must be a non-empty string.`, field);
  }
  return value.trim();
}

function readNullableString(record: Record<string, unknown>, field: string): string | null {
  const value = record[field];
  if (value === null) return null;
  if (isNonEmptyString(value)) return value.trim();
  throw new ActorContextError(
    "VALIDATION_FAILED",
    `ActorContext field '${field}' must be a non-empty string or null.`,
    field
  );
}

function readStringArray(record: Record<string, unknown>, field: string): readonly string[] {
  const value = record[field];
  if (!Array.isArray(value)) {
    throw new ActorContextError(
      "VALIDATION_FAILED",
      `ActorContext field '${field}' must be an array of strings.`,
      field
    );
  }
  const items: string[] = [];
  for (const item of value) {
    if (!isNonEmptyString(item)) {
      throw new ActorContextError(
        "VALIDATION_FAILED",
        `ActorContext field '${field}' must contain only non-empty strings.`,
        field
      );
    }
    items.push(item.trim());
  }
  return Object.freeze(items);
}

/**
 * Validates an untrusted value against the shared ActorContext contract.
 * Fails closed on missing/empty scope fields, unknown actorKind, or malformed arrays.
 */
export function validateActorContext(input: unknown): ActorContext {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new ActorContextError("TENANT_REQUIRED", "ActorContext must be a non-null object.");
  }
  const record = input as Record<string, unknown>;
  const rawKind = record.actorKind;
  if (typeof rawKind !== "string" || !ACTOR_KIND_SET.has(rawKind)) {
    throw new ActorContextError(
      "VALIDATION_FAILED",
      `ActorContext field 'actorKind' must be one of: ${ACTOR_KINDS.join(", ")}.`,
      "actorKind"
    );
  }
  return Object.freeze({
    actorKind: rawKind as ActorKind,
    principalId: readRequiredString(record, "principalId", "PERMISSION_DENIED"),
    orgId: readRequiredString(record, "orgId", "TENANT_REQUIRED"),
    workspaceId: readRequiredString(record, "workspaceId", "TENANT_REQUIRED"),
    portalTenantId: readNullableString(record, "portalTenantId"),
    portalAppId: readNullableString(record, "portalAppId"),
    linkedPartyId: readNullableString(record, "linkedPartyId"),
    roles: readStringArray(record, "roles"),
    unitIds: readStringArray(record, "unitIds"),
    policyVersion: readRequiredString(record, "policyVersion", "VALIDATION_FAILED"),
    permissions: readStringArray(record, "permissions"),
  });
}

/**
 * Enforces the two-layer session boundary between workforce and portal surfaces.
 * Rejects unknown surfaces and cross-surface actor kinds fail-closed.
 */
export function assertActorSurface(actor: ActorContext, surface: ActorSurface): ActorContext {
  const validated = validateActorContext(actor);
  if (!ACTOR_SURFACE_SET.has(surface)) {
    throw new ActorContextError("PERMISSION_DENIED", `Unknown actor surface '${String(surface)}'.`, "surface");
  }
  if (!SURFACE_ALLOWED_KINDS[surface].has(validated.actorKind)) {
    throw new ActorContextError(
      "PERMISSION_DENIED",
      `Actor kind '${validated.actorKind}' is not permitted on the '${surface}' surface.`,
      "actorKind"
    );
  }
  return validated;
}

/**
 * Maps a validated shared ActorContext into Kerangka's host actor shape
 * (`{ id, roles, tenantId, ... }`), keeping workspaceId as tenantId so
 * portalTenantId, portalAppId, and linkedPartyId remain distinct scope fields.
 */
export function mapActorContextToHostActor(actor: ActorContext, surface?: ActorSurface): HostActor {
  const validated = surface !== undefined ? assertActorSurface(actor, surface) : validateActorContext(actor);
  return {
    id: validated.principalId,
    roles: [...validated.roles],
    tenantId: validated.workspaceId,
    actorKind: validated.actorKind,
    principalId: validated.principalId,
    orgId: validated.orgId,
    workspaceId: validated.workspaceId,
    portalTenantId: validated.portalTenantId,
    portalAppId: validated.portalAppId,
    linkedPartyId: validated.linkedPartyId,
    unitIds: [...validated.unitIds],
    policyVersion: validated.policyVersion,
    permissions: [...validated.permissions],
  };
}
