export interface SourceText {
  format: "json" | "yaml";
  text: string;
}
export interface SourceSnapshot {
  entry: string;
  revision: string;
  sources: Record<string, SourceText>;
  excluded: number;
}

export interface StudioDiagnostic {
  severity: "error" | "warning" | "info";
  code: string;
  message: string;
  source: string;
  path?: string;
  line?: number;
  column?: number;
  hint?: string;
}
export interface ScreenInfo {
  id: string;
  label: string;
  kind: "list" | "form" | "dashboard" | "authored";
  route: string;
  source: string;
  pointer: string;
  document: unknown;
  /** Recipe-owned form layout. Absent for lists, dashboards, and authored UIDL. */
  entity?: string;
  sections?: string[][];
  sectionTitles?: string[];
  /**
   * The screen as each group of roles sees it, when the model filters navigation by role
   * (ADR-0052). Roles that see the same navigation entries share one document; a role that
   * sees every entry is left out, because `document` is already what it sees.
   */
  roleDocuments?: RoleDocument[];
}
export interface RoleDocument {
  roles: string[];
  document: unknown;
}
/**
 * What makes the model act without a person (ADR-0053): events, the operations that emit
 * them or call a connector, the policies that react, schedules, and timed transitions. It is
 * read from the authored document and never run by Studio.
 */
export interface AutomationInfo {
  events: AutomationEvent[];
  operations: AutomationOperation[];
  policies: AutomationPolicy[];
  schedules: AutomationSchedule[];
  connectors: AutomationConnector[];
}
export interface AutomationEvent {
  name: string;
  pointer: string;
  fields: string[];
}
export interface AutomationOperation {
  /** `Entity.operation`, as a policy or a schedule names it. */
  id: string;
  entity: string;
  operation: string;
  /** `crud` for create, update, or delete; `missing` when the model declares no such operation. */
  kind: "transition" | "action" | "crud" | "missing";
  pointer: string;
  /** Events it emits, in source order. */
  emits: string[];
  /** Connectors (extensions) it calls, in source order. */
  calls: string[];
  /** A timed transition: it fires a delay after the record enters a `from` state, or at a moment the record holds. */
  timer?: { from: string[]; after?: string; at?: string };
}
export interface AutomationPolicy {
  name: string;
  pointer: string;
  on: string;
  run: string;
  when?: string;
  target?: string;
  /** The input keys it binds from the event. */
  with: string[];
}
export interface AutomationSchedule {
  name: string;
  pointer: string;
  cron: string;
  run: string;
  /** The entity that declares it, for an entity-level schedule. */
  entity?: string;
  for?: string;
}
export interface AutomationConnector {
  name: string;
  pointer: string;
  mode?: string;
  input: string[];
}
export interface EntityInfo {
  name: string;
  pointer: string;
  fields: Array<{ name: string; type: string; required: boolean; computed: boolean }>;
  operations: Array<{
    name: string;
    kind: "transition" | "action";
    /** Absent where everyone may run it. An empty list means nobody may. */
    roles?: string[];
    from?: string[];
    to?: string;
    guarded: boolean;
  }>;
  /**
   * The states the model declares, and which of them it calls initial and terminal.
   *
   * A state machine may lead back to an earlier state, so the initial state cannot be
   * guessed from the transitions: the model says which one it is.
   */
  workflow?: { states: string[]; initial?: string; terminal: string[] };
  /** Who may do what, with the roles that include others and the closed model written out. */
  permissions?: Record<string, unknown>;
  /** The operations that the model opens to every caller (ADR-0069). */
  everyone?: string[];
  /** The condition of each role that `permissions.read` lets read some of the records (ADR-0072). */
  readConditions?: Record<string, string>;
}
/** The answer of one cell: `0` may not, `1` may, and text is the condition under which it may. */
export type AccessCellInfo = 0 | 1 | string;

/** Where the document says who may do what a row is about. */
export interface AccessDeclaration {
  /** `elsewhere` is a template or a package, which Studio does not edit. */
  origin: "entity" | "trait" | "elsewhere";
  trait?: string;
  /** The entities that use the trait. */
  sharedBy?: string[];
  /** `permissions` of an entity, a trait or a field, or `roles` of an action or a transition. */
  of: "permissions" | "roles";
  /** As the document writes it. */
  grant?: unknown;
}

export interface AccessRowInfo {
  kind: "operation" | "field" | "action" | "transition";
  /** A field row is named after the field and the operation, such as `salary.read`. */
  name: string;
  source: "roles" | "nobody" | "everyone" | "unsaid";
  notes: Array<"guard" | "read-filter" | "deleted-hidden" | "conditions-cannot-list">;
  /** One for each caller. */
  cells: AccessCellInfo[];
  declared: AccessDeclaration[];
}

export interface AccessRoleInfo {
  name: string;
  description?: string;
  includes: string[];
}

/** The access matrix of the compiler (ADR-0079). */
export interface AccessInfo {
  /** `null` is a caller with no role. Roles that are named and not declared come last. */
  callers: Array<string | null>;
  roles: AccessRoleInfo[];
  entities: Array<{ name: string; tenantScoped: boolean; rows: AccessRowInfo[] }>;
}

export interface JourneyInfo {
  id: string;
  name: string;
  /** The source file the journey came from. */
  source: string;
  entry: string;
  steps: Array<{ id: string; kind: "page" | "operation"; page?: string; operation?: string; label?: string }>;
  links: Array<{ id: string; from: string; to: string; kind: string; pointer?: string; label?: string }>;
  /** What is wrong with the journey, if anything. The console shows it as it is. */
  diagnostics: Array<{ code: string; message: string; path?: string }>;
}

/**
 * One `navigation` entry as the Frontend canvas edits it (ADR-0052): a view id shown to every
 * role, or a view with the roles that see it.
 */
export type NavigationEntryInput = string | { view: string; roles?: string[] };

export interface Inspection {
  app: string;
  title: string;
  roles: string[];
  /** The model is closed: nobody may do what it says nothing about (ADR-0069). */
  closed?: boolean;
  /** The compiled navigation, normalized: `roles` is absent when every role sees the entry. */
  navigation?: Array<{ view: string; roles?: string[] }>;
  access?: AccessInfo;
  entities: EntityInfo[];
  screens: ScreenInfo[];
  /**
   * Whether screens carry their per-role documents: `projected` when they do, `over-budget`
   * when the model has too many roles and screens to project each one. Absent when no
   * navigation entry is filtered by role, so every role sees the same screens.
   */
  rolePreview?: "projected" | "over-budget";
  automations: AutomationInfo;
  journeys: JourneyInfo[];
  synthetic: Record<string, Array<Record<string, unknown>>>;
  outputs: { openapi: string; postgres: string; sqlite: string };
  sandbox: { filesystemWrites: boolean; childProcesses: boolean };
}
export interface InspectionResult {
  inspection: Inspection | null;
  diagnostics: StudioDiagnostic[];
}
export interface StudioBundle {
  kind: "kerangka.studio.source";
  version: "0.1";
  revision: string;
  entry: string;
  sources: Record<string, SourceText>;
  application: {
    pages: Record<string, { mode: "recipe"; view: string } | { mode: "authored"; source: string }>;
    routes: Array<{ id: string; path: string; page: string; access: "session" }>;
    preview: { profile: "read"; data: "synthetic" };
  };
}
export interface StudioResponse extends InspectionResult {
  bundle: StudioBundle;
  excluded: number;
  /** True when this host accepts saves. Absent means the session is read-only. */
  writable?: boolean;
}

/**
 * Editor-only canvas layout.
 *
 * It is not a source and it is not part of the bundle revision: moving a card must never
 * look like a model change. The revision here is a compare-and-swap token for layout
 * updates only, kept separate from `StudioBundle.revision`.
 */
export interface EditorState {
  revision: string;
  positions: Record<string, { x: number; y: number }>;
}

export interface EditorSaveRequest {
  expectedRevision: string;
  positions: Record<string, { x: number; y: number }>;
}

/** A raw field definition: the Kerangka shorthand string or its object form. */
export type FieldDefinitionInput = string | Record<string, unknown>;

/**
 * Authoring operations Studio can apply to raw JSON source. The union grows as later
 * slices add constructs; an operation outside it is rejected with a diagnostic.
 */
/** The property groups of a UIDL node that are written as a whole. */
export type UidlNodeGroup = "visibility" | "bindings" | "events" | "repeat";

export type UidlDraftOperation =
  | {
      op: "uidlAddNode";
      /** The UIDL file the node is added to. */
      source: string;
      /** The node the new child goes under. */
      parent: string;
      node: { id: string; type: string };
    }
  | { op: "uidlRemoveNode"; source: string; node: string }
  | {
      op: "uidlSetNodeProp";
      source: string;
      node: string;
      prop: { key: string; value: unknown };
    }
  | { op: "uidlMoveNode"; source: string; node: string; parent: string; index: number; slot?: string }
  | { op: "uidlSetTheme"; source: string; theme: string }
  | { op: "uidlSetNodeThemeRef"; source: string; node: string; themeRef: string }
  | { op: "uidlAddDefinition"; source: string; name: string; node: { id: string; type: string } }
  | { op: "uidlUseDefinition"; source: string; node: string; definition: string }
  /** A `null` value takes the style value away. */
  | { op: "uidlSetNodeStyle"; source: string; node: string; field: string; value: unknown }
  | {
      op: "uidlSetNodeResponsive";
      source: string;
      node: string;
      field: string;
      breakpoint: string;
      value: unknown;
    }
  /** Write one whole property group of a node, or take it away with `null`. */
  | { op: "uidlSetNodeGroup"; source: string; node: string; group: UidlNodeGroup; value: Record<string, unknown> | null }
  | { op: "uidlCopyNode"; source: string; node: string; parent: string; index: number };

export type JourneyDraftOperation =
  | {
      op: "journeyAddStep";
      journey: string;
      step: { id: string; kind: "page" | "operation"; page?: string; operation?: string; label?: string };
    }
  | { op: "journeyRemoveStep"; journey: string; step: string }
  | {
      op: "journeyAddLink";
      journey: string;
      link: { id: string; from: string; to: string; kind: string; pointer?: string; label?: string };
    }
  | { op: "journeyRemoveLink"; journey: string; link: string };

/** A validation rule as the canvas edits it: the plain-expression form only. */
export interface RuleInput {
  id: string;
  field?: string;
  check: string;
  message: string;
}

/** The CRUD operations an entity's access block grants. */
export type PermissionOperation = "create" | "read" | "update" | "delete";

/**
 * Who may run one operation: a list of roles, a condition per role, or every caller. An empty
 * list means nobody may. A condition of `true` or `false` is a plain grant or a denial.
 */
export type PermissionGrant = string[] | Record<string, string> | "everyone";

/** Table, column, rule, and access edits the data and API canvases propose. */
export type EntityDraftOperation =
  | { op: "addEntity"; entity: string; fields: Record<string, FieldDefinitionInput> }
  | { op: "removeEntityField"; entity: string; field: string }
  | { op: "setEntityRule"; entity: string; rule: RuleInput }
  | { op: "removeEntityRule"; entity: string; rule: string }
  | { op: "setEntityPermission"; entity: string; operation: PermissionOperation; grant: PermissionGrant };

/**
 * Roles and grants as the Access canvas edits them (ADR-0079). A grant of an entity's
 * `permissions` is `setEntityPermission`, as on the other canvases.
 */
export type AccessDraftOperation =
  | { op: "setTraitPermission"; trait: string; operation: PermissionOperation; grant: PermissionGrant }
  /** A field of an entity, or of a trait where `trait` is named. */
  | { op: "setFieldPermission"; entity?: string; trait?: string; field: string; operation: PermissionOperation; grant: PermissionGrant }
  /** Only the `roles` of an action or a transition. Nobody may run it with an empty list. */
  | { op: "setRunRoles"; entity: string; kind: "action" | "transition"; name: string; roles: string[] | "everyone" }
  | { op: "addRole"; role: string; description?: string; includes?: string[] }
  /** An empty description or list of includes removes the key. */
  | { op: "setRole"; role: string; description: string; includes: string[] }
  | { op: "renameRole"; role: string; to: string }
  /** Refused while the model names the role, unless `remove` takes those places with it. */
  | { op: "deleteRole"; role: string; remove?: boolean }
  | { op: "setAccessMode"; closed: boolean };

export type DraftOperation =
  | EntityDraftOperation
  | AccessDraftOperation
  | { op: "addEntityField"; entity: string; field: string; definition: FieldDefinitionInput }
  | { op: "setEntityField"; entity: string; field: string; definition: FieldDefinitionInput }
  /** Empty sections and titles remove both keys, so the form shows every field in model order. */
  | { op: "setFormSections"; view: string; sections: string[][]; sectionTitles: string[] }
  /** An empty list removes `columns`, so the list shows its first five fields. */
  | { op: "setListColumns"; view: string; columns: string[] }
  /** A null `open` removes the key, so a row opens the entity's first form. */
  | { op: "setListOpen"; view: string; open: string | null }
  /** Without `roles` the model says nothing of who may run it. With an empty list nobody may. */
  | { op: "setTransition"; entity: string; transition: string; from: string[]; to: string; roles?: string[] | "everyone"; when?: string }
  | { op: "setNavigation"; entries: NavigationEntryInput[] }
  | JourneyDraftOperation
  | UidlDraftOperation;

export interface DraftRequest {
  expectedRevision: string;
  operations: readonly DraftOperation[];
  /**
   * Optional unsaved snapshot. Operations apply to these sources instead of the file
   * on disk. The expected revision is still the disk revision, so a stale file conflicts.
   */
  sources?: Record<string, SourceText>;
}

/** A draft preview: the same shape as a project read, plus what was applied. */
export interface DraftResponse extends StudioResponse {
  applied: string[];
}

/**
 * A save request carries the whole source set the operator wants on disk at an expected
 * revision. Only sources that already exist and whose text changed are written.
 */
export interface SaveRequest {
  expectedRevision: string;
  sources: Record<string, SourceText>;
}

/** A save result: the same shape as a project read, plus the paths that were written. */
export interface SaveResponse extends StudioResponse {
  revision: string;
  saved: string[];
}

export const SOURCE_BYTES = 512 * 1024;
export const PROJECT_BYTES = 4 * 1024 * 1024;
export const SOURCE_COUNT = 128;

const messages = {
  STUDIO_PROJECT_UNAVAILABLE: "The selected project cannot be read. Check the local source and try again.",
  STUDIO_ENTRY_REQUIRED: "Select an explicit model file when a directory has no unique entry.",
  STUDIO_SYMLINK_DENIED: "Symbolic links are not accepted as project sources.",
  STUDIO_SOURCE_UNSAFE: "A source is not a confined, unlinked regular file.",
  STUDIO_SOURCE_CHANGED: "A source changed during reading. Refresh to read a new snapshot.",
  STUDIO_SOURCE_LIMIT: "The project exceeds the read-only source or response budget.",
  STUDIO_SOURCE_PATH: "A source name is outside the portable source-bundle contract.",
  STUDIO_SOURCE_ENCODING: "A source is not valid UTF-8 and was not normalized.",
  STUDIO_FORBIDDEN: "Studio request denied.",
  STUDIO_NOT_FOUND: "No read-only Studio resource matches this request.",
  STUDIO_READ_ONLY: "Studio accepts read-only requests only.",
  STUDIO_DRAFT_REQUEST: "The Studio draft request is not a supported operation.",
  STUDIO_IMPORT_LIMIT: `The imported bundle exceeds the ${PROJECT_BYTES / 1024 / 1024} MiB project budget.`,
  STUDIO_REVISION_CONFLICT: "The draft changed since it was opened. Refresh and retry.",
  STUDIO_SAVE_UNAVAILABLE: "Saving is not enabled for this Studio session.",
  STUDIO_SAVE_REQUEST: "The Studio save request is not a supported write.",
  STUDIO_SAVE_INVALID: "The edited model does not compile; nothing was written.",
  STUDIO_SAVE_UNSUPPORTED: "This source format or path is not supported for saving.",
  STUDIO_SAVE_PAGE_PATH: "A new page source must use the .uidl.json extension.",
  STUDIO_SAVE_EXISTS: "The file is already there. Creating over it would replace work the console never saw.",
  STUDIO_SAVE_NOT_DOCUMENT: "A page source must be a UIDL document the runtime can render.",
  STUDIO_SAVE_NO_DIRECTORY: "The directory for a new page has to exist already.",
  STUDIO_WRITE_UNSUPPORTED: "Only existing JSON sources can be edited in this version. YAML stays source-only.",
  STUDIO_EDITOR_REQUEST: "The Studio editor-layout request is not a supported write.",
  STUDIO_EDITOR_INVALID: "The editor-layout file is not a valid Studio layout document.",
} as const;

export class StudioError extends Error {
  /** The message reaches the browser, so a specific one may name a project path, never a host path. */
  constructor(readonly code: keyof typeof messages, message: string = messages[code]) {
    super(message);
    this.name = "StudioError";
  }
}

export function sourcePath(path: string): boolean {
  return (
    path.length <= 240 &&
    /^(?:(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.(?:json|yaml|yml)|kerangka\.lock)$/.test(
      path,
    ) &&
    !/(?:^|\/)(?:node_modules|dist|build|vendor)(?:\/|$)/.test(path)
  );
}
