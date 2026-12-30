/**
 * In-memory reference adapter implementing HumanTaskPort (M2-K07).
 * Enforces identical tenant, surface, assignee, and generation/version CAS rules as D1.
 * License: Apache-2.0
 */

import {
  CLAIMABLE_STATUSES,
  DECIDABLE_STATUSES,
  ESCALATABLE_STATUSES,
  HumanTaskConflictError,
  assertHumanTaskAccess,
  assertOptionalIso,
  assertPositiveInt,
  assertTaskAssigneeOrAdmin,
  assertTaskText,
  taskConflict,
  type HumanTask,
  type HumanTaskCasResult,
  type HumanTaskClaimInput,
  type HumanTaskCreateInput,
  type HumanTaskDecideInput,
  type HumanTaskEscalateInput,
  type HumanTaskGetInput,
  type HumanTaskListInput,
  type HumanTaskPort,
  type HumanTaskReleaseInput,
  type HumanTaskScope,
  type HumanTaskStatus,
} from "../human-task.js";

function taskKey(scope: HumanTaskScope, taskId: string): string {
  return JSON.stringify([scope.orgId, scope.workspaceId, taskId]);
}

function clone(task: HumanTask): HumanTask {
  return { ...task };
}

function compareDue(a: HumanTask, b: HumanTask): number {
  if (a.dueAt !== b.dueAt) {
    if (a.dueAt === null) return 1;
    if (b.dueAt === null) return -1;
    return a.dueAt < b.dueAt ? -1 : 1;
  }
  return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0;
}

export class MemoryHumanTaskStore implements HumanTaskPort {
  private readonly tasks = new Map<string, HumanTask>();

  async create(input: HumanTaskCreateInput): Promise<HumanTask> {
    const { scope } = assertHumanTaskAccess(input.actor, input.scope);
    const id = assertTaskText(input.id, "id");
    const key = taskKey(scope, id);
    if (this.tasks.has(key)) throw new HumanTaskConflictError(`HumanTask '${id}' already exists.`);
    const now = new Date().toISOString();
    const record: HumanTask = {
      id,
      orgId: scope.orgId,
      workspaceId: scope.workspaceId,
      formKind: assertTaskText(input.formKind, "formKind"),
      subjectRef: assertTaskText(input.subjectRef, "subjectRef"),
      generation: input.generation !== undefined ? assertPositiveInt(input.generation, "generation") : 1,
      version: 1,
      status: "open",
      assigneeId: null,
      dueAt: assertOptionalIso(input.dueAt, "dueAt"),
      escalatedTo: null,
      decision: null,
      reason: input.reason ? assertTaskText(input.reason, "reason") : null,
      receiptRef: input.receiptRef ? assertTaskText(input.receiptRef, "receiptRef") : null,
      createdAt: now,
      updatedAt: now,
    };
    this.tasks.set(key, record);
    return clone(record);
  }

  async get(input: HumanTaskGetInput): Promise<HumanTask | null> {
    const { scope } = assertHumanTaskAccess(input.actor, input.scope);
    const found = this.tasks.get(taskKey(scope, assertTaskText(input.taskId, "taskId")));
    return found ? clone(found) : null;
  }

  async list(input: HumanTaskListInput): Promise<HumanTask[]> {
    const { scope } = assertHumanTaskAccess(input.actor, input.scope);
    const limit = Math.max(0, input.limit ?? 50);
    const items = [...this.tasks.values()].filter((task) => {
      if (task.orgId !== scope.orgId || task.workspaceId !== scope.workspaceId) return false;
      if (input.status !== undefined && task.status !== input.status) return false;
      if (input.formKind !== undefined && task.formKind !== input.formKind) return false;
      if (input.assigneeId !== undefined && task.assigneeId !== input.assigneeId) return false;
      return true;
    });
    return items.sort(compareDue).slice(0, limit).map(clone);
  }

  private transition(params: {
    scope: HumanTaskScope;
    taskId: string;
    expectedGeneration: number;
    expectedVersion: number;
    allowed: readonly HumanTaskStatus[];
    guard?: (task: HumanTask) => void;
    mutate: (task: HumanTask, updatedAt: string) => HumanTask;
  }): HumanTaskCasResult {
    const id = assertTaskText(params.taskId, "taskId");
    const expectedGeneration = assertPositiveInt(params.expectedGeneration, "expectedGeneration");
    const expectedVersion = assertPositiveInt(params.expectedVersion, "expectedVersion");
    const key = taskKey(params.scope, id);
    const current = this.tasks.get(key) ?? null;
    if (!current) return taskConflict(expectedGeneration, expectedVersion, null);
    if (params.guard) params.guard(current);
    const matches =
      current.generation === expectedGeneration &&
      current.version === expectedVersion &&
      params.allowed.includes(current.status);
    if (!matches) return taskConflict(expectedGeneration, expectedVersion, current);
    const next = params.mutate(current, new Date().toISOString());
    this.tasks.set(key, next);
    return { status: "updated", task: clone(next) };
  }

  async claim(input: HumanTaskClaimInput): Promise<HumanTaskCasResult> {
    const { actor, scope } = assertHumanTaskAccess(input.actor, input.scope);
    return this.transition({
      scope,
      taskId: input.taskId,
      expectedGeneration: input.expectedGeneration,
      expectedVersion: input.expectedVersion,
      allowed: CLAIMABLE_STATUSES,
      mutate: (task, updatedAt) => ({ ...task, status: "claimed", assigneeId: actor.principalId, version: task.version + 1, updatedAt }),
    });
  }

  async release(input: HumanTaskReleaseInput): Promise<HumanTaskCasResult> {
    const { actor, scope } = assertHumanTaskAccess(input.actor, input.scope);
    return this.transition({
      scope,
      taskId: input.taskId,
      expectedGeneration: input.expectedGeneration,
      expectedVersion: input.expectedVersion,
      allowed: ["claimed"],
      guard: (task) => assertTaskAssigneeOrAdmin(task, actor, "release"),
      mutate: (task, updatedAt) => ({ ...task, status: "open", assigneeId: null, version: task.version + 1, updatedAt }),
    });
  }

  async escalate(input: HumanTaskEscalateInput): Promise<HumanTaskCasResult> {
    const { scope } = assertHumanTaskAccess(input.actor, input.scope);
    const escalatedTo = assertTaskText(input.escalatedTo, "escalatedTo");
    const reason = input.reason ? assertTaskText(input.reason, "reason") : null;
    return this.transition({
      scope,
      taskId: input.taskId,
      expectedGeneration: input.expectedGeneration,
      expectedVersion: input.expectedVersion,
      allowed: ESCALATABLE_STATUSES,
      mutate: (task, updatedAt) => ({
        ...task,
        status: "escalated",
        assigneeId: null,
        escalatedTo,
        reason: reason ?? task.reason,
        version: task.version + 1,
        updatedAt,
      }),
    });
  }

  async decide(input: HumanTaskDecideInput): Promise<HumanTaskCasResult> {
    const { actor, scope } = assertHumanTaskAccess(input.actor, input.scope);
    const decision = assertTaskText(input.decision, "decision");
    const reason = input.reason ? assertTaskText(input.reason, "reason") : null;
    const receiptRef = input.receiptRef ? assertTaskText(input.receiptRef, "receiptRef") : null;
    return this.transition({
      scope,
      taskId: input.taskId,
      expectedGeneration: input.expectedGeneration,
      expectedVersion: input.expectedVersion,
      allowed: DECIDABLE_STATUSES,
      guard: (task) => assertTaskAssigneeOrAdmin(task, actor, "decide"),
      mutate: (task, updatedAt) => ({
        ...task,
        status: "decided",
        decision,
        reason: reason ?? task.reason,
        receiptRef: receiptRef ?? task.receiptRef,
        version: task.version + 1,
        updatedAt,
      }),
    });
  }
}
