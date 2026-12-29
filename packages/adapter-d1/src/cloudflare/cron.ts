/**
 * Portable UTC cron trigger validator for Cloudflare Workers.
 * Reuses Kerangka's shared cron parser via `@kerangka/ports` (`nextCronRun`).
 * License: Apache-2.0
 */

import { nextCronRun } from "@kerangka/ports";

export interface ValidUtcCronTrigger {
  readonly valid: true;
  readonly expression: string;
  readonly timezone: "UTC";
  readonly nextRunAt: string;
}

export interface InvalidUtcCronTrigger {
  readonly valid: false;
  readonly code: "VALIDATION_FAILED";
  readonly reason: string;
}

export type CronValidationResult = ValidUtcCronTrigger | InvalidUtcCronTrigger;

export interface ValidateUtcCronOptions {
  readonly timezone?: string;
  readonly after?: string | Date;
}

/**
 * Validates a 5-field cron expression strictly in UTC and returns its next UTC instant.
 * Rejects non-UTC timezones and malformed expressions fail-closed.
 */
export function validateUtcCronTrigger(
  expression: string,
  options: ValidateUtcCronOptions = {}
): CronValidationResult {
  if (typeof expression !== "string" || expression.trim().length === 0) {
    return { valid: false, code: "VALIDATION_FAILED", reason: "Cron expression must be a non-empty string." };
  }
  const timezone = options.timezone?.trim() ?? "UTC";
  if (timezone.toUpperCase() !== "UTC") {
    return { valid: false, code: "VALIDATION_FAILED", reason: "Cron triggers must use UTC timezone." };
  }
  const normalized = expression.trim().replace(/\s+/g, " ");
  if (normalized.split(" ").length !== 5) {
    return { valid: false, code: "VALIDATION_FAILED", reason: "Cron expression must have exactly 5 fields." };
  }
  const afterIso = options.after instanceof Date ? options.after.toISOString() : options.after;
  try {
    const nextRun = nextCronRun({ cronExpr: normalized, timezone: "UTC" }, afterIso);
    return { valid: true, expression: normalized, timezone: "UTC", nextRunAt: nextRun.toISOString() };
  } catch (err) {
    return {
      valid: false,
      code: "VALIDATION_FAILED",
      reason: err instanceof Error ? err.message : "Invalid cron expression.",
    };
  }
}
