/**
 * When a cron job runs next.
 * Specification: spec/semantics/temporal.md section 5
 * License: Apache-2.0
 */

import { getNextCronRun } from "@kerangka/k1";
import type { ScheduledJob } from "./scheduler.js";

/** The first time from now on, and after the run at `lastRun`, at which a cron job is due. */
export function nextCronRun({ cronExpr, timezone }: Pick<ScheduledJob, "cronExpr" | "timezone">, lastRun?: string): Date {
  const last = lastRun === undefined ? 0 : Date.parse(lastRun);
  return getNextCronRun(cronExpr ?? "", new Date(Math.max(Date.now(), last)), timezone);
}
