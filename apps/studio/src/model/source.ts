import { normalizeField } from "../../../../packages/compiler/src/shorthand.js";
import type { FieldDefinition } from "../../../../packages/compiler/src/types.js";
import { navigationEntries, type NavigationEntry } from "../../../../packages/compiler/src/navigation.js";
import type {
  EntityInfo,
  Inspection,
  PermissionGrant,
  PermissionOperation,
  SourceText,
} from "../../../../packages/studio-server/src/contracts.js";

/**
 * The model as the canvases read it.
 *
 * The inspection carries what the compiler derived, but not the authored detail a
 * designer edits: field constraints, rules, access grants, and transition guards. That
 * detail is read from the entry source itself. A YAML entry stays source-only, so its
 * model is built from the inspection and marked read-only.
 */

export const PERMISSION_OPERATIONS: readonly PermissionOperation[] = ["create", "read", "update", "delete"];

export interface ModelField {
  name: string;
  definition: FieldDefinition;
  /** The authored value: shorthand text or the object form. Null when read from the inspection. */
  raw: string | Record<string, unknown> | null;
  computed: boolean;
  /** True when the authored value could not be read as a field definition. */
  invalid: boolean;
}

export interface ModelRule {
  id: string;
  field?: string;
  check: string;
  message: string;
  /** False for a versioned rule or a structured check, which stay source-only. */
  editable: boolean;
}

export interface ModelTransition {
  name: string;
  from: string[];
  to: string;
  /** The roles as the source has them. Absent where it says nothing. */
  roles?: Runners;
  /** Who may run it, which is more than `roles` where a role includes others. */
  runners: Runners;
  when?: string;
}

/** Who may run an action or a transition. Nobody may with an empty list. */
export type Runners = string[] | "everyone";

export interface ModelWorkflow {
  field?: string;
  states: string[];
  initial?: string;
  terminal: string[];
  transitions: ModelTransition[];
}

export interface ModelEntity {
  name: string;
  key?: string;
  fields: ModelField[];
  rules: ModelRule[];
  /** The grants as the source has them. */
  permissions: Partial<Record<PermissionOperation, PermissionGrant>>;
  /** Who may do what, as the compiler reads the whole model. Absent where nothing says so, and everyone may. */
  access: Partial<Record<PermissionOperation, PermissionGrant>>;
  /** True where a condition for `read` is one that a list cannot evaluate, so that its role cannot list. */
  readNotListed?: true;
  workflow?: ModelWorkflow;
  actions: string[];
  /** The roles of an action declared as `create`, which every create asks for (ADR-0064). Absent where it names none. */
  createRoles?: string[];
}

export interface ModelView {
  name: string;
  kind: "list" | "form" | "dashboard" | "other";
  entity?: string;
  /** The form view a list opens its rows in, when the list names one. */
  open?: string;
  /** A list's declared columns, in order. Absent when the list shows its default columns. */
  columns?: string[];
  /** A form's declared sections and their titles. Absent when the form shows every field. */
  sections?: string[][];
  sectionTitles?: string[];
}

export interface Model {
  /** True when the canvases may propose edits to the entry source. */
  editable: boolean;
  roles: string[];
  /** Nobody may do what the model says nothing about. */
  closed: boolean;
  entities: ModelEntity[];
  views: ModelView[];
  /** The navigation entries in order (ADR-0052). Empty when the model declares none. */
  navigation: NavigationEntry[];
}

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

const strings = (value: unknown): string[] => {
  if (typeof value === "string") return [value];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
};

const text = (value: unknown): string | undefined => {
  if (value === undefined || value === null) return undefined;
  return typeof value === "string" ? value : JSON.stringify(value);
};

function readField(name: string, raw: unknown): ModelField {
  const authored = typeof raw === "string" || isRecord(raw) ? raw : null;
  try {
    if (authored === null) throw new Error("not a field");
    const definition = normalizeField(authored as string | FieldDefinition);
    if (typeof definition.type !== "string" || definition.type.length === 0) throw new Error("no type");
    return { name, definition, raw: authored, computed: definition.compute !== undefined, invalid: false };
  } catch {
    return { name, definition: { type: "unknown", required: false }, raw: authored, computed: false, invalid: true };
  }
}

function readGrant(value: unknown): PermissionGrant | undefined {
  if (value === "everyone") return value;
  if (Array.isArray(value)) return strings(value);
  if (!isRecord(value)) return undefined;
  const grant: Record<string, string> = {};
  for (const [role, condition] of Object.entries(value)) grant[role] = text(condition) ?? "true";
  return grant;
}

/** The grants that hold: those of the compiled model, or without one those of the source. */
function readAccess(permissions: unknown, everyone: unknown, closed: boolean): ModelEntity["access"] {
  const access: ModelEntity["access"] = {};
  for (const operation of PERMISSION_OPERATIONS) {
    const open = Array.isArray(everyone) && everyone.includes(operation);
    const grant = open ? "everyone" : readGrant(isRecord(permissions) ? permissions[operation] : undefined);
    if (grant) access[operation] = grant;
    else if (closed) access[operation] = [];
  }
  return access;
}

/**
 * What the compiled model lets a role read. The compiler gives a role with a condition `true` and
 * applies the condition to the records (ADR-0072); one that it left in the grant keeps a list shut.
 */
function compiledAccess(info: EntityInfo): Pick<ModelEntity, "access" | "readNotListed"> {
  const read = info.permissions?.read;
  const permissions = isRecord(read) ? { ...info.permissions, read: { ...read, ...info.readConditions } } : info.permissions;
  return {
    access: readAccess(permissions, info.everyone, false),
    ...(isRecord(read) && Object.values(read).some((grant) => typeof grant === "string") ? { readNotListed: true } : {}),
  };
}

/** The roles that an action or a transition names, if it names any. */
const readRoles = (value: unknown): Runners | undefined => (value === "everyone" ? value : stringList(value));

function readWorkflow(value: unknown, closed: boolean, info: EntityInfo | undefined): ModelWorkflow | undefined {
  if (!isRecord(value)) return undefined;
  const transitions = isRecord(value.transitions) ? value.transitions : {};
  return {
    field: typeof value.field === "string" ? value.field : undefined,
    states: strings(value.states),
    initial: typeof value.initial === "string" ? value.initial : undefined,
    terminal: strings(value.terminal ?? value.final),
    transitions: Object.entries(transitions).map(([name, item]) => {
      const transition = isRecord(item) ? item : {};
      const roles = readRoles(transition.roles);
      const compiled = info?.operations.find((operation) => operation.kind === "transition" && operation.name === name);
      return {
        name,
        from: strings(transition.from),
        to: typeof transition.to === "string" ? transition.to : "",
        roles,
        runners: compiled ? (compiled.roles ?? "everyone") : (roles ?? (closed ? [] : "everyone")),
        when: text(transition.when),
      };
    }),
  };
}

function readEntity(name: string, value: unknown, closed: boolean, info: EntityInfo | undefined): ModelEntity {
  const entity = isRecord(value) ? value : {};
  const fields = isRecord(entity.fields) ? entity.fields : {};
  const permissions: ModelEntity["permissions"] = {};
  if (isRecord(entity.permissions)) {
    for (const operation of PERMISSION_OPERATIONS) {
      const grant = readGrant(entity.permissions[operation]);
      if (grant) permissions[operation] = grant;
    }
  }
  const rules = Array.isArray(entity.rules) ? entity.rules.filter(isRecord) : [];
  return {
    name,
    key: typeof entity.key === "string" ? entity.key : undefined,
    fields: Object.entries(fields).map(([field, raw]) => readField(field, raw)),
    rules: rules.map((rule, index) => ({
      id: typeof rule.id === "string" ? rule.id : `rule-${index + 1}`,
      field: typeof rule.field === "string" ? rule.field : undefined,
      check: text(rule.check) ?? "",
      message: typeof rule.message === "string" ? rule.message : "",
      editable: typeof rule.id === "string" && typeof rule.check === "string" && rule.versions === undefined,
    })),
    permissions,
    ...(info ? compiledAccess(info) : { access: readAccess(entity.permissions, undefined, closed) }),
    workflow: readWorkflow(entity.workflow, closed, info),
    actions: isRecord(entity.actions) ? Object.keys(entity.actions) : [],
    ...createRoles(info ? createOf(info) : isRecord(entity.actions) && isRecord(entity.actions.create) ? entity.actions.create.roles : undefined),
  };
}

/** The strings of a list, or undefined when the value is not a list. */
const stringList = (value: unknown): string[] | undefined => (Array.isArray(value) ? strings(value) : undefined);

const createRoles = (value: unknown): Pick<ModelEntity, "createRoles"> => {
  const roles = stringList(value);
  return roles ? { createRoles: roles } : {};
};

const createOf = (info: EntityInfo) => info.operations.find((item) => item.kind === "action" && item.name === "create")?.roles;

function readViews(value: unknown): ModelView[] {
  if (!isRecord(value)) return [];
  return Object.entries(value).map(([name, item]) => {
    const view = isRecord(item) ? item : {};
    for (const kind of ["list", "form", "dashboard"] as const) {
      if (view[kind] === undefined) continue;
      const entity = typeof view[kind] === "string" ? (view[kind] as string) : undefined;
      const read: ModelView = { name, kind, entity };
      if (kind === "list") {
        if (typeof view.open === "string") read.open = view.open;
        const columns = stringList(view.columns);
        if (columns) read.columns = columns;
      }
      if (kind === "form" && Array.isArray(view.sections)) {
        read.sections = view.sections.map((section) => stringList(section) ?? []);
        read.sectionTitles = stringList(view.sectionTitles) ?? [];
      }
      return read;
    }
    return { name, kind: "other" as const };
  });
}

function fromInspection(inspection: Inspection | null): Model {
  if (!inspection) return { editable: false, roles: [], closed: false, entities: [], views: [], navigation: [] };
  return {
    editable: false,
    roles: inspection.roles,
    closed: inspection.closed ?? false,
    navigation: navigationEntries(inspection.navigation),
    // A generated screen is labelled with its view name; an authored page has no view.
    views: inspection.screens.map((screen) => ({
      name: screen.kind === "authored" ? screen.id : screen.label,
      kind: screen.kind === "authored" ? ("other" as const) : screen.kind,
      entity: screen.entity,
    })),
    entities: inspection.entities.map((entity) => {
      const compiled = compiledAccess(entity);
      const transitions = entity.operations.filter((item) => item.kind === "transition");
      return {
        name: entity.name,
        fields: entity.fields.map((field) => ({
          name: field.name,
          definition: { type: field.type, required: field.required },
          raw: null,
          computed: field.computed,
          invalid: false,
        })),
        rules: [],
        permissions: compiled.access,
        ...compiled,
        workflow: entity.workflow
          ? {
              states: entity.workflow.states,
              initial: entity.workflow.initial,
              terminal: entity.workflow.terminal,
              transitions: transitions.map((item) => ({ name: item.name, from: item.from ?? [], to: item.to ?? "", roles: item.roles, runners: item.roles ?? "everyone" })),
            }
          : undefined,
        actions: entity.operations.filter((item) => item.kind === "action").map((item) => item.name),
        ...createRoles(createOf(entity)),
      };
    }),
  };
}

/** Read the model from the entry source, or from the inspection when the source is not JSON. */
export function readModel(source: SourceText | undefined, inspection: Inspection | null): Model {
  if (!source || source.format !== "json") return fromInspection(inspection);
  let document: unknown;
  try {
    document = JSON.parse(source.text);
  } catch {
    return fromInspection(inspection);
  }
  if (!isRecord(document)) return fromInspection(inspection);
  const roles = Array.isArray(document.roles) ? strings(document.roles) : isRecord(document.roles) ? Object.keys(document.roles) : [];
  const entities = isRecord(document.entities) ? document.entities : {};
  const closed = document.access === "closed";
  const compiled = new Map(inspection?.entities.map((entity) => [entity.name, entity]));
  return {
    editable: true,
    roles,
    closed,
    entities: Object.entries(entities).map(([name, value]) => readEntity(name, value, closed, compiled.get(name))),
    views: readViews(document.views),
    navigation: navigationEntries(document.navigation),
  };
}

export function findEntity(model: Model, name: string | undefined): ModelEntity | undefined {
  return name === undefined ? undefined : model.entities.find((entity) => entity.name === name);
}
