/**
 * The policies of a model: what an event sets off, and the job that does it.
 * Specification: PLAN.md section 7.7, ADR-0063
 * License: Apache-2.0
 */

import type { KIRDocument } from "@kerangka/compiler";
import type { CloudEvent, Engine } from "@kerangka/engine-ts";
import type { ScheduledJob, SchedulerPort } from "@kerangka/ports";
import { idOf } from "./model-schedules.js";

/** One policy that answers one event. */
export interface Reaction {
  policy: string;
  event: string;
  /** `Entity.operation`. */
  action: string;
  /** The key of the record it runs on, or of the one it creates. */
  target: string;
  input: Record<string, unknown>;
  /** How many reactions led to this one, itself included. */
  depth: number;
}

/** A reaction, and the id and the tenant of its job. */
export interface PlannedReaction {
  id: string;
  tenantId?: string;
  reaction: Reaction;
}

const JOB = "policy";
/** Policies that set each other off would go on for ever. */
const MAX_DEPTH = 16;

export class ModelPolicies {
  constructor(
    private readonly kir: KIRDocument,
    private readonly engine: Engine,
    private readonly scheduler: SchedulerPort,
    private readonly warn: (message: string) => void
  ) {}

  /**
   * What the events of a run set off.
   *
   * @param depth How many reactions led to the run.
   */
  reactionsTo(events: CloudEvent[], tenantId: string | undefined, depth: number): PlannedReaction[] {
    return events.flatMap((event) =>
      this.engine.react(event).invocations.flatMap(({ policy, action, targetId, input = {} }) => {
        const id = idOf(event.id, policy);
        const refuse = (why: string) => {
          this.warn(`The policy '${policy}' does not react to '${event.type}': ${why}`);
          return [];
        };
        const [entityName = "", operation] = action.split(".");
        const entity = this.kir.entities[entityName];
        if (!entity || !operation) return refuse(`the model has no '${action}'.`);
        if (depth >= MAX_DEPTH) return refuse(`${depth} reactions led to it, so the policies of the model may go round in a circle.`);

        // The key follows from the event, so a job that is tried again does not make a second record.
        const target =
          operation === "create"
            ? (input[entity.key ?? "id"] ?? (targetId || this.engine.madeKey(entityName, id)))
            : targetId;
        if (operation === "create" && target === undefined) {
          return refuse(`the key of ${entityName} is a number, and its \`with\` gives none.`);
        }
        if (!target) return refuse(`its \`target\` names no ${entityName} to run '${action}' on.`);

        return [{ id: `${JOB}:${id}`, tenantId, reaction: { policy, event: event.type, action, target: String(target), input, depth: depth + 1 } }];
      })
    );
  }

  /** Hands a reaction to the scheduler. One that is there already is not added again. */
  async plan({ id, tenantId, reaction }: PlannedReaction): Promise<void> {
    await this.scheduler.scheduleAt(JOB, new Date(), reaction, { id, tenantId });
  }

  /** The reaction a job is, if it is one. */
  reactionOf(job: ScheduledJob): Reaction | undefined {
    return job.name === JOB ? (job.payload as Reaction) : undefined;
  }
}
