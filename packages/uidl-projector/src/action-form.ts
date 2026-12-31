/**
 * Parameterized action form projection using uidl-runtime's official form recipe (M1-K04).
 *
 * Emits only declared action input fields and a `mutate(transition)` command. Business rules
 * (`when`, `run`, `then`), role lists, entity record secrets, and raw HTML/scripts are never
 * included in the projected UIDL document.
 *
 * License: Apache-2.0
 */

import type { FieldDefinition, KIRDocument } from "@kerangka/compiler";
import { ActorContextError, type ActorContext, type ActorSurface } from "@kerangka/ports";
import {
  compileFormPage,
  type FieldMeta,
  type FormPageMeta,
  type HostCapabilities,
  type LocalizedText,
} from "uidl-runtime/recipes";
import {
  assertActorCanReadEntity,
  assertNoUnsafeMarkup,
  canActorExecuteAction,
  verifyProjectionActor,
} from "./actor-scope.js";
import { isDestructive, stepLabel } from "./action-polish.js";
import type { RecordToEdit, Screen } from "./project.js";

export interface ActionFormRequest {
  readonly entity: string;
  readonly action: string;
  readonly record: RecordToEdit;
  readonly returnRoute?: string;
  /** Optional host-evaluated defaults for declared action input keys only. */
  readonly initialInput?: Record<string, unknown>;
  readonly actor?: ActorContext;
  readonly surface?: ActorSurface;
}

export interface ActionFormBuildParams {
  readonly kir: KIRDocument;
  readonly request: ActionFormRequest;
  readonly lang: "id" | "en";
  readonly capabilities: HostCapabilities;
  readonly listRoute: string;
  readonly fieldMeta: (key: string, field: FieldDefinition, refLabel?: string) => FieldMeta | undefined;
  readonly humanize: (name: string) => string;
  readonly labelFieldOf: (fields: Record<string, FieldDefinition>) => string;
}

type NodeShape = {
  id?: string;
  type?: string;
  props?: Record<string, unknown>;
  events?: Record<string, Array<{ mutate?: Record<string, unknown>; [key: string]: unknown }>>;
  children?: NodeShape[];
  [key: string]: unknown;
};

const both = (text: string): LocalizedText => ({ id: text, en: text });

function isSystemField(field: FieldDefinition): boolean {
  return (field as { system?: boolean }).system === true;
}

function buildInputFields(params: {
  kir: KIRDocument;
  input: Record<string, FieldDefinition> | undefined;
  fieldMeta: ActionFormBuildParams["fieldMeta"];
  labelFieldOf: ActionFormBuildParams["labelFieldOf"];
}): FieldMeta[] {
  const fields: FieldMeta[] = [];
  for (const [key, definition] of Object.entries(params.input ?? {})) {
    if (key === "id" || isSystemField(definition)) continue;
    const isValueObject =
      !params.kir.entities[definition.type] && params.kir.types?.[definition.type] !== undefined;
    if (isValueObject) continue;
    const target =
      definition.type === "ref" && definition.target ? params.kir.entities[definition.target] : undefined;
    const meta = params.fieldMeta(key, definition, target ? params.labelFieldOf(target.fields) : undefined);
    if (!meta) continue;
    fields.push(meta.widget === "Currency" && meta.default === undefined ? { ...meta, default: "" } : meta);
  }
  return fields;
}

function pickDeclaredInput(
  initialInput: Record<string, unknown> | undefined,
  fields: readonly FieldMeta[],
): Record<string, unknown> | undefined {
  if (!initialInput) return undefined;
  const picked: Record<string, unknown> = {};
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(initialInput, field.key)) {
      picked[field.key] = initialInput[field.key];
    }
  }
  return Object.keys(picked).length > 0 ? picked : undefined;
}

function rewriteActionSubmit(params: {
  node: NodeShape;
  entity: string;
  action: string;
  label: string;
  inputKeys: readonly string[];
  returnRoute: string;
}): NodeShape {
  const { node, entity, action, label, inputKeys, returnRoute } = params;
  const children = node.children?.map((child) => rewriteActionSubmit({ ...params, node: child }));
  if (node.id !== "save-btn") {
    return children ? { ...node, children } : node;
  }
  const payload = Object.fromEntries(inputKeys.map((key) => [key, { $expr: { path: `state.${key}` } }]));
  return {
    ...node,
    props: { ...node.props, label, ...(isDestructive(action) ? { variant: "danger" } : {}) },
    events: {
      onClick: [
        {
          mutate: {
            operation: "transition",
            collection: entity,
            id: { $expr: { path: "state.id" } },
            transition: action,
            ...(inputKeys.length > 0 ? { payload } : {}),
            version: { $expr: { path: "state._meta.version" } },
            statusPath: "formStatus",
            resultPath: "savedRecord",
            errorPath: "formError",
            fieldErrorsPath: "formErrors",
            onSuccess: { navigate: { route: returnRoute } },
          },
        },
      ],
    },
    ...(children ? { children } : {}),
  };
}

/**
 * Compiles a parameterized action form screen using uidl-runtime's `compileFormPage`.
 * Never copies `record.data` into initial state so private entity fields cannot leak.
 */
export function buildActionFormScreen(
  params: ActionFormBuildParams,
  notFound: (message: string) => Error,
): Screen {
  const { kir, request, lang, capabilities, listRoute, humanize } = params;
  const entity = kir.entities[request.entity];
  if (!entity) throw notFound(`No entity '${request.entity}' in this model`);
  const actionDef = entity.actions?.[request.action];
  if (!actionDef) throw notFound(`No action '${request.action}' on entity '${request.entity}'`);
  if (request.actor !== undefined) {
    const verified = verifyProjectionActor(request.actor, request.surface);
    assertActorCanReadEntity(verified, request.entity, entity, kir.access);
    if (!canActorExecuteAction(verified, actionDef)) {
      throw new ActorContextError(
        "PERMISSION_DENIED",
        `Actor is not permitted to execute action '${request.entity}.${request.action}'.`,
        "roles",
      );
    }
  }
  const fields = buildInputFields({
    kir,
    input: actionDef.input,
    fieldMeta: params.fieldMeta,
    labelFieldOf: params.labelFieldOf,
  });
  const returnRoute = request.returnRoute ?? listRoute;
  const label = stepLabel(request.action, request.entity, lang)[lang];
  const meta: FormPageMeta = {
    name: request.entity,
    label: both(`${humanize(request.entity)}: ${label}`),
    titleField: fields[0]?.key ?? "id",
    fields,
  };
  const safeInitial = pickDeclaredInput(request.initialInput, fields);
  const document = compileFormPage(meta, request.record.id, {
    hostCapabilities: capabilities,
    uiPolicy: { lang },
    docId: `${request.entity}-${request.action}-${request.record.id}`,
    listRoute: returnRoute,
    ...(safeInitial ? { initialData: safeInitial } : {}),
    ...(request.record.version !== undefined ? { initialVersion: request.record.version } : {}),
  });
  const rewritten: Screen = {
    ...document,
    route: `/${request.entity.toLowerCase()}/${request.record.id}/actions/${request.action}`,
    root: rewriteActionSubmit({
      node: document.root as unknown as NodeShape,
      entity: request.entity,
      action: request.action,
      label,
      inputKeys: fields.map((f) => f.key),
      returnRoute,
    }) as unknown as Screen["root"],
  };
  assertNoUnsafeMarkup(rewritten, `${request.entity}.${request.action}`);
  return rewritten;
}
