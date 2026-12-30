/**
 * Versioned HumanTask contract and F01 migration helper (M2-K07).
 * Enforces workforce-only ActorContext, exact tenant scope, and optimistic
 * generation + version CAS checks. Zero Node imports.
 * License: Apache-2.0
 */

import { ActorContextError, assertActorSurface, type ActorContext } from "./actor-context.js";

export const HUMAN_TASK_STATUSES = ["open", "claimed", "escalated", "decided", "cancelled"] as const;
export type HumanTaskStatus = (typeof HUMAN_TASK_STATUSES)[number];
export const HUMAN_TASK_READ_PERMISSION = "tasks:read";
export const HUMAN_TASK_WRITE_PERMISSION = "tasks:write";
export const HUMAN_TASK_ADMIN_PERMISSION = "tasks:admin";
export const CLAIMABLE_STATUSES: readonly HumanTaskStatus[] = ["open", "escalated"];
export const ESCALATABLE_STATUSES: readonly HumanTaskStatus[] = ["open", "claimed", "escalated"];
export const DECIDABLE_STATUSES: readonly HumanTaskStatus[] = ["claimed", "escalated"];

export interface HumanTaskScope { readonly orgId: string; readonly workspaceId: string; }

export interface HumanTask {
  readonly id: string;
  readonly orgId: string;
  readonly workspaceId: string;
  readonly formKind: string;
  readonly subjectRef: string;
  readonly generation: number;
  readonly version: number;
  readonly status: HumanTaskStatus;
  readonly assigneeId: string | null;
  readonly dueAt: string | null;
  readonly escalatedTo: string | null;
  readonly decision: string | null;
  readonly reason: string | null;
  readonly receiptRef: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type HumanTaskCasResult =
  | { readonly status: "updated"; readonly task: HumanTask }
  | {
      readonly status: "conflict";
      readonly code: "VERSION_CONFLICT";
      readonly expectedVersion: number;
      readonly expectedGeneration: number;
      readonly currentVersion: number | null;
      readonly currentGeneration: number | null;
    };

export class HumanTaskConflictError extends Error {
  readonly code = "VERSION_CONFLICT" as const;
  constructor(message: string) {
    super(message);
    this.name = "HumanTaskConflictError";
  }
}

export interface HumanTaskCreateInput {
  readonly actor: ActorContext;
  readonly scope: HumanTaskScope;
  readonly id: string;
  readonly formKind: string;
  readonly subjectRef: string;
  readonly generation?: number;
  readonly dueAt?: string | null;
  readonly receiptRef?: string | null;
  readonly reason?: string | null;
}

export interface HumanTaskGetInput { readonly actor: ActorContext; readonly scope: HumanTaskScope; readonly taskId: string; }
export interface HumanTaskListInput {
  readonly actor: ActorContext;
  readonly scope: HumanTaskScope;
  readonly status?: HumanTaskStatus;
  readonly formKind?: string;
  readonly assigneeId?: string;
  readonly limit?: number;
}

interface HumanTaskCasBase {
  readonly actor: ActorContext;
  readonly scope: HumanTaskScope;
  readonly taskId: string;
  readonly expectedGeneration: number;
  readonly expectedVersion: number;
}

export type HumanTaskClaimInput = HumanTaskCasBase;
export type HumanTaskReleaseInput = HumanTaskCasBase;
export interface HumanTaskEscalateInput extends HumanTaskCasBase { readonly escalatedTo: string; readonly reason?: string | null; }
export interface HumanTaskDecideInput extends HumanTaskCasBase { readonly decision: string; readonly reason?: string | null; readonly receiptRef?: string | null; }

export interface HumanTaskPort {
  create(input: HumanTaskCreateInput): Promise<HumanTask>;
  get(input: HumanTaskGetInput): Promise<HumanTask | null>;
  list(input: HumanTaskListInput): Promise<HumanTask[]>;
  claim(input: HumanTaskClaimInput): Promise<HumanTaskCasResult>;
  release(input: HumanTaskReleaseInput): Promise<HumanTaskCasResult>;
  escalate(input: HumanTaskEscalateInput): Promise<HumanTaskCasResult>;
  decide(input: HumanTaskDecideInput): Promise<HumanTaskCasResult>;
}

export interface F01OpenSubmissionInput {
  readonly submissionId: string;
  readonly orgId: string;
  readonly workspaceId: string;
  readonly dueAt: string | null;
  readonly receiptRef: string | null;
  readonly createdAt: string;
  readonly updatedAt?: string;
  readonly generation?: number;
  readonly assigneeId?: string | null;
  readonly reason?: string | null;
  readonly formKind?: string;
  readonly taskId?: string;
}

export function assertTaskText(value: unknown, field: string, code: "VALIDATION_FAILED" | "TENANT_REQUIRED" = "VALIDATION_FAILED"): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ActorContextError(code, `HumanTask field '${field}' must be a non-empty string.`, field);
  }
  return value.trim();
}

export function assertPositiveInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new ActorContextError("VALIDATION_FAILED", `HumanTask field '${field}' must be a positive integer.`, field);
  }
  return value;
}

export function assertOptionalIso(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  const text = assertTaskText(value, field);
  if (Number.isNaN(Date.parse(text))) throw new ActorContextError("VALIDATION_FAILED", `HumanTask field '${field}' must be a valid ISO timestamp.`, field);
  return text;
}

/** Validates workforce surface and exact tenant scope fail-closed. */
export function assertHumanTaskAccess(actor: ActorContext, scope: HumanTaskScope): { actor: ActorContext; scope: HumanTaskScope } {
  if (!scope || typeof scope !== "object") throw new ActorContextError("TENANT_REQUIRED", "HumanTask scope must be provided.");
  const validScope: HumanTaskScope = {
    orgId: assertTaskText(scope.orgId, "orgId", "TENANT_REQUIRED"),
    workspaceId: assertTaskText(scope.workspaceId, "workspaceId", "TENANT_REQUIRED"),
  };
  const validActor = assertActorSurface(actor, "workforce");
  if (validActor.orgId !== validScope.orgId || validActor.workspaceId !== validScope.workspaceId) {
    throw new ActorContextError("TENANT_REQUIRED", "Actor scope does not match HumanTask tenant scope.");
  }
  return { actor: validActor, scope: validScope };
}

export function isTaskAdmin(actor: ActorContext): boolean {
  return actor.permissions.includes(HUMAN_TASK_ADMIN_PERMISSION);
}

/** Throws if a non-admin actor tries to release or decide another actor's claimed task. */
export function assertTaskAssigneeOrAdmin(task: Pick<HumanTask, "status" | "assigneeId">, actor: ActorContext, action: string): void {
  if (task.status === "claimed" && task.assigneeId !== actor.principalId && !isTaskAdmin(actor)) {
    throw new ActorContextError("PERMISSION_DENIED", `Only the assignee or '${HUMAN_TASK_ADMIN_PERMISSION}' may ${action} a claimed task.`, "assigneeId");
  }
}

export function taskConflict(expectedGeneration: number, expectedVersion: number, current: Pick<HumanTask, "generation" | "version"> | null): HumanTaskCasResult {
  return { status: "conflict", code: "VERSION_CONFLICT", expectedGeneration, expectedVersion, currentGeneration: current?.generation ?? null, currentVersion: current?.version ?? null };
}

/** Maps an open F01 submission into a HumanTask while preserving receipt, history note, and due date. */
export function mapF01OpenSubmissionToTask(input: F01OpenSubmissionInput): HumanTask {
  const submissionId = assertTaskText(input.submissionId, "submissionId");
  const orgId = assertTaskText(input.orgId, "orgId", "TENANT_REQUIRED");
  const workspaceId = assertTaskText(input.workspaceId, "workspaceId", "TENANT_REQUIRED");
  const createdAt = assertOptionalIso(input.createdAt, "createdAt");
  if (createdAt === null) throw new ActorContextError("VALIDATION_FAILED", "HumanTask field 'createdAt' is required.", "createdAt");
  const assigneeId = input.assigneeId ? assertTaskText(input.assigneeId, "assigneeId") : null;
  return Object.freeze({
    id: input.taskId ? assertTaskText(input.taskId, "taskId") : `task:f01:${submissionId}`,
    orgId,
    workspaceId,
    formKind: input.formKind ? assertTaskText(input.formKind, "formKind") : "F01",
    subjectRef: submissionId,
    generation: input.generation !== undefined ? assertPositiveInt(input.generation, "generation") : 1,
    version: 1,
    status: assigneeId ? "claimed" : "open",
    assigneeId,
    dueAt: assertOptionalIso(input.dueAt, "dueAt"),
    escalatedTo: null,
    decision: null,
    reason: input.reason ? assertTaskText(input.reason, "reason") : null,
    receiptRef: input.receiptRef ? assertTaskText(input.receiptRef, "receiptRef") : null,
    createdAt,
    updatedAt: assertOptionalIso(input.updatedAt ?? createdAt, "updatedAt") ?? createdAt,
  });
}
