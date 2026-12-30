/** Conditional task mutations and actor-scoped retry receipts. License: Apache-2.0 */
import {
  HumanTaskConflictError, assertTaskAssigneeOrAdmin, mapActorContextToHostActor,
  type HumanTask, type HumanTaskClaimInput, type HumanTaskPort,
} from "@kerangka/ports";
import {
  beginIdempotent, computeRequestFingerprint, scopedIdempotencyKey, type IdempotencyStore,
} from "./idempotency.js";
import { TaskRequestError, taskEtag, type TaskChange } from "./human-task-request.js";

export type TaskReplayStore = IdempotencyStore & Required<Pick<IdempotencyStore, "begin" | "complete" | "fail">>;

interface TaskMutation {
  readonly input: HumanTaskClaimInput;
  readonly change: TaskChange;
  readonly task: HumanTask;
  readonly storage: HumanTaskPort;
}

function conflict(): never {
  throw new HumanTaskConflictError("The task changed.");
}

/** Never return the stored row, its private subject, evidence or free-form notes. */
export function taskSnapshot({ id, generation, version, status }: HumanTask) {
  return { task: { id, generation, version, status } };
}

async function transition({ input, change, task, storage }: TaskMutation) {
  // The authorization decision must apply to the very revision subsequently passed to CAS.
  if (task.version !== input.expectedVersion || task.generation !== input.expectedGeneration) conflict();
  if (change.action === "escalate") assertTaskAssigneeOrAdmin(task, input.actor, change.action);
  switch (change.action) {
    case "claim": return storage.claim(input);
    case "release": return storage.release(input);
    case "escalate": return storage.escalate({ ...input, escalatedTo: change.escalatedTo, reason: change.reason });
    case "decide": return storage.decide({ ...input, decision: change.decision, reason: change.reason });
  }
}

async function commit(mutation: TaskMutation) {
  const result = await transition(mutation);
  if (result.status === "conflict") conflict();
  const { task } = result;
  const { taskId, scope, expectedGeneration } = mutation.input;
  if (task.id !== taskId || task.orgId !== scope.orgId || task.workspaceId !== scope.workspaceId ||
    task.generation !== expectedGeneration) throw new Error("Unexpected task scope.");
  return { body: taskSnapshot(task), headers: { ETag: taskEtag(task) } };
}

interface RetryableMutation extends TaskMutation {
  readonly key: string | undefined;
  readonly path: string;
  readonly retries: TaskReplayStore;
}

export async function applyTaskChange(mutation: RetryableMutation): Promise<Response> {
  const { key, input, task, change, path, retries } = mutation;
  if (task.generation !== input.expectedGeneration) conflict();
  if (key === undefined) {
    const { body, headers } = await commit(mutation);
    return Response.json(body, { headers });
  }
  if (!key.trim() || key.length > 256) {
    throw new TaskRequestError(422, "VALIDATION_FAILED", "Invalid Idempotency-Key.");
  }
  const { actor, expectedGeneration, expectedVersion } = input;
  const scoped = await scopedIdempotencyKey("human-tasks", mapActorContextToHostActor(actor), key);
  const fingerprint = await computeRequestFingerprint("POST", path, { change, expectedGeneration, expectedVersion });
  const claim = await beginIdempotent(retries, scoped, fingerprint);
  if (claim.kind === "conflict") {
    throw new TaskRequestError(422, "IDEMPOTENCY_CONFLICT", "Idempotency-Key already used for a different request.");
  }
  if (claim.kind === "in-flight") {
    throw new TaskRequestError(409, "IDEMPOTENCY_IN_PROGRESS", "Request in progress.");
  }
  if (claim.kind === "replay") {
    return Response.json(claim.res.body, { headers: { ...claim.res.headers, "X-Idempotent-Replayed": "true" } });
  }
  try {
    const receipt = await commit(mutation);
    await retries.complete(scoped, { ...receipt, timestamp: Date.now(), status: 200 });
    return Response.json(receipt.body, { headers: receipt.headers });
  } catch (error) {
    await retries.fail(scoped);
    throw error;
  }
}
