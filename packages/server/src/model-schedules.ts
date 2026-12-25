/**
 * The schedules of a model: which run is next, and what a run does.
 * Specification: spec/semantics/temporal.md section 5
 * License: Apache-2.0
 */

import { createHash } from "node:crypto";
import { getNextCronRun } from "@kerangka/k1";
import type { KIRDocument } from "@kerangka/compiler";
import type { Engine } from "@kerangka/engine-ts";
import type { ScheduledJob, SchedulerPort, StorePort } from "@kerangka/ports";

/** One entry of `schedules`, as the compiler accepts it. */
interface Schedule {
  cron: string;
  run?: string;
  /** An older name of `run`. */
  action?: string;
  for?: string;
  input?: Record<string, unknown>;
}

const JOB = "schedule";
const PAGE = 500;

/** The same parts give the same id, on every server, so what it names is planned once. */
export function idOf(...parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}

export class ModelSchedules {
  private readonly schedules: [name: string, schedule: Schedule][];
  private readonly timezone: string;
  /** When the run that is planned for a schedule is due. */
  private readonly planned = new Map<string, number>();

  constructor(
    private readonly kir: KIRDocument,
    private readonly engine: Engine,
    private readonly store: StorePort,
    private readonly scheduler: SchedulerPort,
    private readonly warn: (message: string) => void
  ) {
    this.schedules = Object.entries((kir.schedules ?? {}) as unknown as Record<string, Schedule>);
    this.timezone = kir.meta?.timezone ?? "UTC";
  }

  /**
   * Plans the next run of every schedule. Every server does so, and the scheduler keeps one job of
   * them. A run that is due while no server is up waits for the first that is; those after it are
   * not made up for.
   */
  async plan(now: Date): Promise<void> {
    for (const [name, { cron }] of this.schedules) {
      if ((this.planned.get(name) ?? 0) > now.getTime()) continue;
      const next = getNextCronRun(cron, now, this.timezone);
      const rule = { schedule: name, cron, timezone: this.timezone };
      await this.scheduler.scheduleAt(JOB, next, rule, { id: `${JOB}:${idOf(rule, next.toISOString())}` });
      this.planned.set(name, next.getTime());
    }
  }

  private keyOf(entityName: string): string {
    return this.kir.entities[entityName]?.key ?? "id";
  }

  /** Whether a job is a run of a schedule, which `start` starts. */
  isRun(job: ScheduledJob): boolean {
    return job.name === JOB;
  }

  /**
   * Starts a run: one job for each record that `for` picks, so that a record that fails is tried
   * again alone and several servers share the rest. A schedule that creates has one job.
   */
  async start(job: ScheduledJob, now: Date): Promise<void> {
    const rule = job.payload as { schedule: string; cron: string; timezone: string };
    const schedule = this.schedules.find(([name]) => name === rule.schedule)?.[1];
    // The model changed since the run was planned, and what it says now is planned as well.
    if (schedule?.cron !== rule.cron || this.timezone !== rule.timezone) return;

    const action = schedule.run ?? schedule.action ?? "";
    const [entityName = "", operation] = action.split(".");
    const enqueue = async (key: string, tenantId?: string) => {
      const id = `${JOB}:${idOf(job.id, tenantId ?? null, key)}`;
      await this.scheduler.scheduleAt(action, now, { input: schedule.input ?? {} }, { id, target: key, action, tenantId });
    };
    if (operation === "create") {
      // The key follows from the run, so a run that is tried again does not make a second record.
      const key = schedule.input?.[this.keyOf(entityName)] ?? this.engine.madeKey(entityName, idOf(job.id));
      if (key !== undefined) return enqueue(String(key));
      this.warn(`The schedule '${rule.schedule}' does not run: the key of ${entityName} is a number, and its \`input\` gives none.`);
      return;
    }
    for (const [key, tenantId] of await this.picked(rule.schedule, entityName, schedule.for ?? "true", now)) {
      await enqueue(key, tenantId);
    }
  }

  /** The records a schedule runs on. They are found before the first run, which may change what is on a page. */
  private async picked(name: string, entityName: string, condition: string, now: Date): Promise<[string, string | undefined][]> {
    const keyField = this.keyOf(entityName);
    const tenantField = this.engine.isTenantScoped(entityName) ? this.engine.tenantField(entityName) : undefined;
    const found: [string, string | undefined][] = [];
    const failures: unknown[] = [];
    for (let offset = 0; ; offset += PAGE) {
      const { items } = await this.store.find<Record<string, unknown>>(entityName, {}, { limit: PAGE, offset });
      for (const record of items) {
        try {
          if (!this.engine.matches(entityName, condition, record, { now })) continue;
        } catch (err) {
          failures.push(err);
          continue;
        }
        // A store may keep the tenant under its own name for it as well.
        const tenant = tenantField === undefined ? undefined : (record[tenantField] ?? record.tenantId ?? undefined);
        found.push([String(record[keyField]), tenant === undefined ? undefined : String(tenant)]);
      }
      if (items.length < PAGE) break;
    }
    if (failures.length > 0) {
      this.warn(`The schedule '${name}' left out ${failures.length} record(s) that '${condition}' cannot be decided for: ${String(failures[0])}`);
    }
    return found;
  }
}
