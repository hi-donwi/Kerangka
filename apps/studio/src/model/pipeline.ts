import type { PermissionGrant, PermissionOperation } from "../../../../packages/studio-server/src/contracts.js";
import { statusText, type Endpoint } from "./endpoints.js";
import type { ModelEntity, ModelTransition } from "./source.js";

/**
 * What one request goes through, step by step.
 *
 * Every step is read from the model or the generated contract: the access step shows
 * the grant the entity declares, the validation step shows its constraints and rules,
 * and a refusal branch is drawn only when the contract declares that response.
 */

export type StepKind = "request" | "access" | "load" | "validate" | "change" | "respond";

export interface Refusal {
  status: string;
  label: string;
}

export interface PipelineStep {
  kind: StepKind;
  title: string;
  detail: string[];
  refusal?: Refusal;
  /** The access grant this step reads, when it is an entity permission. */
  permission?: PermissionOperation;
  /** The transition this step reads, for an action endpoint. */
  transition?: string;
  /** True when the step holds something the canvas can edit. */
  editable: boolean;
}

export interface Pipeline {
  endpoint: Endpoint;
  steps: PipelineStep[];
}

const PERMISSION_FOR: Partial<Record<Endpoint["kind"], PermissionOperation>> = {
  list: "read",
  get: "read",
  stream: "read",
  create: "create",
  update: "update",
  delete: "delete",
};

/** A grant in words, for a card that has one line per role. */
export function describeGrant(grant: PermissionGrant | undefined): string[] {
  if (grant === undefined) return ["Everyone: not declared"];
  if (grant === "everyone") return ["Everyone"];
  if (Array.isArray(grant)) return grant.length ? [grant.join(", ")] : ["Nobody"];
  const roles = Object.entries(grant).filter(([, condition]) => condition !== "false");
  if (!roles.length) return ["Nobody"];
  return roles.map(([role, condition]) => (condition === "true" ? role : `${role} if ${condition}`));
}

function refusal(endpoint: Endpoint, ...statuses: string[]): Refusal | undefined {
  const status = statuses.find((item) => endpoint.responses.includes(item));
  return status ? { status, label: statusText(status) } : undefined;
}

function writableFields(entity: ModelEntity | undefined): string[] {
  return (entity?.fields ?? []).filter((field) => !field.computed).map((field) => field.name);
}

function validationDetail(entity: ModelEntity | undefined): string[] {
  if (!entity) return ["Entity not found in the model"];
  const required = entity.fields.filter((field) => field.definition.required && !field.computed).map((field) => field.name);
  const bounded = entity.fields.filter(
    (field) => field.definition.min !== undefined || field.definition.max !== undefined || field.definition.values !== undefined,
  );
  const detail: string[] = [];
  if (required.length) detail.push(`Required: ${required.join(", ")}`);
  if (bounded.length) detail.push(`Constraints on ${bounded.map((field) => field.name).join(", ")}`);
  for (const rule of entity.rules) detail.push(`Rule ${rule.id}: ${rule.message || rule.check}`);
  return detail.length ? detail : ["No constraints declared"];
}

function actionSteps(endpoint: Endpoint, entity: ModelEntity | undefined): PipelineStep[] {
  const transition: ModelTransition | undefined = entity?.workflow?.transitions.find((item) => item.name === endpoint.operation);
  if (!transition) {
    return [
      {
        kind: "change",
        title: "Run action",
        detail: [`Runs ${endpoint.operation ?? "the action"}`],
        refusal: refusal(endpoint, "400"),
        editable: false,
      },
    ];
  }
  // Everyone is still bounded by the starting states and the guard. An empty list lets nobody.
  const access = transition.runners === "everyone" ? "Everyone" : transition.runners.join(", ") || "Nobody";
  return [
    {
      kind: "access",
      title: "Access",
      detail: transition.when ? [access, `Guard: ${transition.when}`] : [access],
      refusal: refusal(endpoint, "403", "401"),
      transition: transition.name,
      editable: true,
    },
    {
      kind: "validate",
      title: "State check",
      // An empty `from` list compiles, but the engine then finds no state it may leave.
      detail: [transition.from.length ? `Must be ${transition.from.join(" or ")}` : "Never: no starting state is declared"],
      refusal: refusal(endpoint, "400"),
      transition: transition.name,
      editable: true,
    },
    {
      kind: "change",
      title: "Change state",
      detail: [`${entity?.workflow?.field ?? "state"} to ${transition.to}`],
      transition: transition.name,
      editable: true,
    },
  ];
}

export function buildPipeline(endpoint: Endpoint, entity: ModelEntity | undefined, table?: string): Pipeline {
  const steps: PipelineStep[] = [];
  const requestDetail = [`${endpoint.method} ${endpoint.path}`];
  if (endpoint.hasBody) requestDetail.push(`Body: ${writableFields(entity).join(", ") || "none"}`);
  if (endpoint.query.length) requestDetail.push(`Query: ${endpoint.query.join(", ")}`);
  steps.push({ kind: "request", title: "Request", detail: requestDetail, editable: false });

  const permission = PERMISSION_FOR[endpoint.kind];
  if (permission) {
    steps.push({
      kind: "access",
      title: "Access",
      detail: describeGrant(entity?.access[permission]),
      refusal: refusal(endpoint, "403", "401"),
      permission,
      editable: Boolean(entity),
    });
  }

  if (/\{[^/]+\}/.test(endpoint.path)) {
    steps.push({
      kind: "load",
      title: "Find record",
      detail: [`Loads ${endpoint.entity} by ${entity?.key ?? "id"}`],
      refusal: refusal(endpoint, "404"),
      editable: false,
    });
  }

  const target = table ?? endpoint.entity.toLowerCase();
  switch (endpoint.kind) {
    case "create":
    case "update":
      steps.push({ kind: "validate", title: "Validate", detail: validationDetail(entity), refusal: refusal(endpoint, "400", "422"), editable: Boolean(entity) });
      steps.push({
        kind: "change",
        title: endpoint.kind === "create" ? "Insert row" : "Update row",
        detail: [`${endpoint.kind === "create" ? "INSERT INTO" : "UPDATE"} ${target}`],
        editable: false,
      });
      break;
    case "delete":
      steps.push({ kind: "change", title: "Delete row", detail: [`DELETE FROM ${target}`], editable: false });
      break;
    case "list":
      steps.push({ kind: "change", title: "Query rows", detail: [`SELECT FROM ${target}`, "Filter, sort, and page"], editable: false });
      break;
    case "stream":
      steps.push({ kind: "change", title: "Subscribe", detail: ["Server-sent change events"], editable: false });
      break;
    case "action":
      steps.push(...actionSteps(endpoint, entity));
      break;
    default:
      break;
  }

  const success = endpoint.responses.filter((status) => status.startsWith("2"));
  steps.push({
    kind: "respond",
    title: "Respond",
    detail: success.length ? success.map((status) => `${status} ${statusText(status)}`) : ["No success response declared"],
    editable: false,
  });
  return { endpoint, steps };
}
