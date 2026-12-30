/** Workforce-only HumanTaskPort routes (M2-K07). License: Apache-2.0 */
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  ActorContextError, HUMAN_TASK_READ_PERMISSION, HUMAN_TASK_WRITE_PERMISSION,
  assertActorSurface, assertTaskText, type ActorContext, type HumanTask, type HumanTaskPort,
} from "@kerangka/ports";
import { MemoryIdempotencyStore } from "./idempotency.js";
import { DEFAULT_MAX_BODY_BYTES, payloadTooLarge } from "./query-params.js";
import { applyTaskChange, taskSnapshot, type TaskReplayStore } from "./human-task-command.js";
import {
  TaskRequestError, taskChange, taskEtag, taskForbidden, taskNotFound,
  taskPrecondition, taskProblem, type TaskChange,
} from "./human-task-request.js";

export interface HumanTaskAuthorization {
  readonly actor: ActorContext;
  readonly task: HumanTask;
  readonly command: TaskChange | { readonly action: "read" };
}

export interface HumanTaskAppOptions {
  readonly storage: HumanTaskPort;
  readonly resolveActor: (request: Request) => ActorContext | null | undefined | Promise<ActorContext | null | undefined>;
  /** Apply the current row filter and process mandate, including decision values and escalation recipients. */
  readonly authorize: (request: HumanTaskAuthorization) => boolean | Promise<boolean>;
  readonly idempotencyStore?: TaskReplayStore;
}

async function resolveReviewer(c: Context, options: HumanTaskAppOptions, writing: boolean) {
  let raw: ActorContext | null | undefined;
  try {
    raw = await options.resolveActor(c.req.raw);
  } catch {
    taskForbidden();
  }
  if (!raw) throw new TaskRequestError(401, "PERMISSION_DENIED", "Authentication is required.");
  const actor = assertActorSurface(raw, "workforce");
  if (actor.actorKind !== "workforce" || actor.portalAppId || actor.portalTenantId || actor.linkedPartyId) taskForbidden();
  if (!actor.permissions.includes(HUMAN_TASK_READ_PERMISSION)) taskForbidden();
  if (writing && !actor.permissions.includes(HUMAN_TASK_WRITE_PERMISSION)) taskForbidden();
  return actor;
}

async function visibleTask(c: Context, options: HumanTaskAppOptions, writing: boolean) {
  const actor = await resolveReviewer(c, options, writing);
  if (Object.keys(c.req.query()).length) {
    throw new ActorContextError("TENANT_REQUIRED", "Scope comes from the verified actor only.");
  }
  const taskId = assertTaskText(c.req.param("taskId"), "taskId");
  const scope = { orgId: actor.orgId, workspaceId: actor.workspaceId };
  const task = await options.storage.get({ actor, scope, taskId });
  if (!task || task.id !== taskId || task.orgId !== scope.orgId || task.workspaceId !== scope.workspaceId) taskNotFound();
  if (await options.authorize({ actor, task, command: { action: "read" } }) !== true) taskNotFound();
  return { actor, scope, task, taskId };
}

const transitions = {
  claims: "claim", releases: "release", escalations: "escalate", decisions: "decide",
} as const;

/** Mount at a dedicated task collection, for example /api/v1/workflow/human-tasks. */
export function createHumanTaskApp(options: HumanTaskAppOptions): Hono {
  if (!options?.storage || typeof options.resolveActor !== "function" || typeof options.authorize !== "function") {
    throw new Error("createHumanTaskApp requires storage, resolveActor and authorize.");
  }
  const retries = options.idempotencyStore ?? new MemoryIdempotencyStore();
  if (!retries.begin || !retries.complete || !retries.fail) throw new Error("Task retries require begin/complete/fail.");
  const app = new Hono();
  app.onError((error) => taskProblem(error));
  app.use("*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
  });
  app.use("*", bodyLimit({
    maxSize: DEFAULT_MAX_BODY_BYTES, onError: () => taskProblem(payloadTooLarge(DEFAULT_MAX_BODY_BYTES)),
  }));
  app.get("/:taskId", async (c) => {
    const { task } = await visibleTask(c, options, false);
    return c.json(taskSnapshot(task), 200, { ETag: taskEtag(task) });
  });
  for (const [resource, action] of Object.entries(transitions)) {
    app.post(`/:taskId/${resource}`, async (c) => {
      const { task, actor, scope, taskId } = await visibleTask(c, options, true);
      const input = { actor, scope, taskId, ...taskPrecondition(c) };
      const change = await taskChange(c, action);
      if (await options.authorize({ actor, task, command: change }) !== true) taskForbidden();
      return applyTaskChange({
        input, task, change, retries, storage: options.storage,
        key: c.req.header("Idempotency-Key"), path: c.req.path,
      });
    });
  }
  return app;
}
