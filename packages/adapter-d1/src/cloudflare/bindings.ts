/**
 * Refuses an unsafe deployment before any service is touched: every binding and secret a Worker
 * needs is there, or the Worker does nothing. Secret values are never part of the error.
 * License: Apache-2.0
 */

export type BindingKind = "d1" | "r2" | "queue" | "workflow" | "secret";

const METHODS: Record<Exclude<BindingKind, "secret">, readonly string[]> = {
  d1: ["prepare", "batch"],
  r2: ["put", "get", "delete"],
  queue: ["send"],
  workflow: ["create", "get"],
};

export class CloudflareBindingError extends Error {
  readonly code = "VALIDATION_FAILED";

  constructor(readonly missing: readonly string[]) {
    super(`Missing or invalid Cloudflare bindings: ${missing.join(", ")}.`);
    this.name = "CloudflareBindingError";
  }
}

function isBound(value: unknown, kind: BindingKind): boolean {
  if (kind === "secret") return typeof value === "string" && value.trim().length > 0;
  if (typeof value !== "object" || value === null) return false;
  return METHODS[kind].every((method) => typeof (value as Record<string, unknown>)[method] === "function");
}

/** Throws with the names of every required binding that `env` does not have. */
export function assertCloudflareBindings(env: object, required: Readonly<Record<string, BindingKind>>): void {
  const values = env as Record<string, unknown>;
  const missing = Object.entries(required)
    .filter(([name, kind]) => !isBound(values[name], kind))
    .map(([name, kind]) => `${name} (${kind})`);
  if (missing.length > 0) throw new CloudflareBindingError(missing);
}
