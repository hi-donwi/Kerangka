/**
 * What a caller may see of a record, shared by the Hono adapter and the Node server (ADR-0073,
 * ADR-0076).
 * License: Apache-2.0
 */

import type { KIRDocument } from "@kerangka/compiler";
import type { ActorContext, CloudEvent, Engine } from "@kerangka/engine-ts";
import { evaluateWhereInMemory, fieldTypeLookup } from "./query-eval.js";

type RecordData = Record<string, unknown>;

export type ReadDecision = { allowed: true } | { allowed: false; code: string; reason: string };

export class RecordAccess {
  constructor(
    private readonly kir: KIRDocument,
    private readonly engine: Engine
  ) {}

  /** Whether the actor may read this record: its read permission, and then its read filter. */
  mayRead(entityName: string, actor: ActorContext | undefined, record: RecordData): ReadDecision {
    const permitted = this.engine.canOperate(entityName, "read", actor, record);
    if (!permitted.allowed) return denied(permitted, "Permission denied.");
    const scope = this.engine.authorizeRead(entityName, actor);
    if (!scope.allowed) return denied(scope, "Read denied.");
    const kept = evaluateWhereInMemory([record], scope.where, actor, fieldTypeLookup(this.kir, entityName));
    if (kept.length > 0) return { allowed: true };
    return { allowed: false, code: "PERMISSION_DENIED", reason: `Access to '${entityName}' is denied by its read filter.` };
  }

  /** A record that the actor may read, as an answer holds it: the fields it may read, in wire form. */
  shown(entityName: string, actor: ActorContext | undefined, record: RecordData): RecordData {
    return this.engine.encodeRecord(entityName, this.engine.visibleRecord(entityName, record, actor));
  }

  /**
   * What a list screen leaves out, because the actor may read it of no record, and what it is not
   * sorted by, because the actor may not read it of every record.
   */
  listFields(entityName: string, actor: ActorContext | undefined): { hidden: string[]; unsorted: string[] } {
    const unsorted = this.engine.hiddenFields(entityName, actor);
    const conditional = (name: string) =>
      this.engine.canUseField(entityName, name, "read", actor).code === "PERMISSION_NEEDS_RECORD";
    return { hidden: unsorted.filter((name) => !conditional(name)), unsorted };
  }

  /**
   * What a form leaves out and what it shows and does not let change. The form of a new record has
   * the fields that the actor may set in one. A condition on it is decided when the form is sent.
   */
  formFields(
    entityName: string,
    actor: ActorContext | undefined,
    record?: RecordData
  ): { hidden: string[]; locked: string[] } {
    const closed = Object.keys(this.kir.entities[entityName]!.fields).filter((name) => {
      const decision = this.engine.canUseField(entityName, name, record ? "update" : "create", actor, record);
      return !decision.allowed && (record !== undefined || decision.code !== "PERMISSION_NEEDS_RECORD");
    });
    return record
      ? { hidden: this.engine.hiddenFields(entityName, actor, record), locked: closed }
      : { hidden: closed, locked: [] };
  }

  /**
   * The record as an answer to a change holds it. A caller may change what it may not read, and then
   * learns the key of the record and nothing else.
   */
  changed(entityName: string, actor: ActorContext | undefined, record: RecordData): RecordData {
    if (this.mayRead(entityName, actor, record).allowed) return this.shown(entityName, actor, record);
    const { key = "id" } = this.kir.entities[entityName]!;
    return { [key]: record[key] ?? record.id };
  }

  /**
   * What a change emitted, as its answer holds it. What an event carries is made of the record, so
   * only a caller who may read all of it is shown that.
   */
  emitted(
    entityName: string,
    actor: ActorContext | undefined,
    record: RecordData,
    events: readonly CloudEvent[] | undefined
  ): Partial<CloudEvent>[] | undefined {
    const whole = () =>
      this.mayRead(entityName, actor, record).allowed && this.engine.hiddenFields(entityName, actor, record).length === 0;
    if (!events || whole()) return events as CloudEvent[] | undefined;
    return events.map(({ data: _data, ...event }) => event);
  }
}

function denied({ code, reason }: { code?: string; reason?: string }, unsaid: string): ReadDecision {
  return { allowed: false, code: code ?? "PERMISSION_DENIED", reason: reason ?? unsaid };
}
