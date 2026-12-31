/**
 * Kerangka views as UIDL screens, compiled through uidl-runtime's page recipes (ADR-0045).
 *
 * A screen is compiled when it is asked for, not once at build time: the form recipe takes the
 * record it edits (its data and its optimistic-concurrency version) and is either a create or an
 * edit document, so a form for `INV-1` is compiled with `INV-1` in it. Lists compile the same way,
 * for symmetry and so the shell can mark the current route.
 *
 * Kerangka decides; UIDL renders (PLAN.md §4). Everything this emits that writes goes through
 * `mutate` (create, update, transition) on the model's own entities and operations, which the
 * `@kerangka/uidl` bridge already sends to the server, where permissions and rules are enforced.
 *
 * A dashboard is compiled with the values its host computed for the caller (ADR-0045): a KPI is
 * an aggregate over every record the caller may read, which neither a page of rows nor a filter
 * the bridge can express is enough to compute, so the server evaluates it and this prints it.
 */

import {
  visibleNavigation,
  type FieldDefinition,
  type KIRDocument,
  type NavigationViewer,
  type PresentationPresetReference,
  isFileRefField,
  withoutFileRefValues,
} from "@kerangka/compiler";
import {
  compileDashboardPage,
  compileFormPage,
  compileListPage,
  wrapInShell,
  type DashboardKpi,
  type FieldMeta,
  type FieldWidget,
  type FormPageMeta,
  type HostCapabilities,
  type ListPageMeta,
  type LocalizedText,
  type RoutePolicy,
  type ShellMeta,
  type StateTransition,
} from "uidl-runtime/recipes";
import { buildActionFormScreen, type ActionFormRequest } from "./action-form.js";
import {
  assertActorCanReadEntity,
  assertNoUnsafeMarkup,
  verifyProjectionActor,
  viewerFromActor,
  type VerifiedProjectionOptions,
} from "./actor-scope.js";

/** The document type the recipes return, without importing the React-bearing entry. */
export type Screen = ReturnType<typeof compileListPage> & { presentationPreset?: PresentationPresetReference };

export interface ProjectorOptions {
  /** Labels and chrome language. Default "en". */
  lang?: "id" | "en";
}

export type ScreenKind = "list" | "form" | "dashboard";

/**
 * A reference a list shows by the target's own fields. The table reads each row's flat key
 * `<field>.<name>`, which the host fills from the target records (`withReferenceLabels` in
 * `@kerangka/uidl`); the model's rows hold only the target's id.
 */
/** One column of the rows an `EmbeddedRows` node edits. */
export interface EmbeddedRowColumn {
  key: string;
  label: string;
  kind: "text" | "number" | "decimal" | "date" | "datetime" | "boolean" | "select";
  required?: boolean;
  min?: number;
  max?: number;
  options?: Array<{ value: string; label: string }>;
}

export interface ScreenReference {
  field: string;
  entity: string;
  fields: string[];
}

/**
 * Whom a screen is projected for. The viewer's roles filter the shell's navigation entries
 * (ADR-0052) and authorize nothing: the host has already decided whether this viewer may open
 * the screen. A screen projected without a viewer shows every entry.
 *
 * The host also decides what `permissions` of the fields say to this viewer (ADR-0076).
 */
export interface Viewer extends NavigationViewer {
  /** Fields that the screen leaves out. */
  hidden?: readonly string[];
  /** Fields that a form shows and does not let change. */
  locked?: readonly string[];
  /** Fields that a list is not sorted by, because the viewer may not read them of every record. */
  unsorted?: readonly string[];
}

/** One item of the shell's navigation: the view it opens and the route the shell links. */
export interface NavigationItem {
  view: string;
  route: string;
}

export type ScreenView =
  | {
      /** The view id: a declared view, or a scaffold such as `invoice-list`. */
      id: string;
      kind: "list" | "form";
      entity: string;
      /** The route a host serves it at: `/{id}` for a list, `/{id}/:id` for a form. */
      route: string;
      /** A list only: the references its columns show by name, not id. */
      references?: ScreenReference[];
      sections?: string[][];
      sectionTitles?: string[];
      presentationPreset?: PresentationPresetReference;
    }
  | {
      id: string;
      kind: "dashboard";
      /** `/` for `home`, `/{id}` otherwise, as the shell links it. */
      route: string;
      presentationPreset?: PresentationPresetReference;
    };

/** One entry of a dashboard view, as the model declares it (`views.<id>.dashboard[]`). */
export interface KpiEntry {
  kpi?: string;
  count?: string;
  sum?: string;
  avg?: string;
  where?: string;
}

/**
 * What the host computed for one KPI: its value, nothing the actor may see (the KPI is left
 * out), or a failure to evaluate it (the KPI shows no number; the reason stays on the server).
 */
export type KpiResult = { value: number } | { withheld: true } | { error: string };

/** A stored record to edit: its fields and the version the server issued with them. */
export interface RecordToEdit {
  id: string;
  data: Record<string, unknown>;
  version?: number;
}

type ViewDef = Record<string, unknown>;

const humanize = (name: string): string =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[-_]+/g, " ")
    .replace(/^./, (c) => c.toUpperCase());

const both = (text: string): LocalizedText => ({ id: text, en: text });

export class RecipeProjector {
  private readonly lang: "id" | "en";
  private readonly screens: ScreenView[];

  constructor(
    private readonly kir: KIRDocument,
    options: ProjectorOptions = {}
  ) {
    this.lang = options.lang ?? "en";
    this.screens = this.collectScreens();
  }

  /** Every screen this model projects, declared views first in their order, then scaffolds. */
  views(): ScreenView[] {
    return this.screens.map((s) =>
      s.kind === "list" && s.references ? { ...s, references: s.references.map((r) => ({ ...r, fields: [...r.fields] })) } : { ...s },
    );
  }

  view(id: string): ScreenView | undefined {
    return this.screens.find((s) => s.id === id);
  }

  /** The KPIs of a dashboard view, in order, for the host to compute. */
  kpis(viewId: string): KpiEntry[] {
    this.require(viewId, "dashboard");
    const declared = (this.kir.views?.[viewId] ?? {}) as ViewDef;
    return (declared.dashboard as KpiEntry[]).map((kpi) => ({ ...kpi }));
  }

  /**
   * The dashboard screen for a dashboard view, with one result per KPI in `kpis(viewId)`. The
   * values are the caller's: the host computed each over the records that caller may read.
   */
  dashboard(viewId: string, results: KpiResult[], viewer?: Viewer): Screen {
    const view = this.require(viewId, "dashboard");
    const entries = this.kpis(viewId);
    if (results.length !== entries.length) {
      throw new Error(`Dashboard '${viewId}' has ${entries.length} KPIs; ${results.length} results were given`);
    }
    const kpis: DashboardKpi[] = [];
    entries.forEach((entry, index) => {
      const result = results[index]!;
      if ("withheld" in result) return;
      kpis.push({
        label: both(entry.kpi ?? `KPI ${index + 1}`),
        value: "value" in result ? result.value : "\u2014",
        format: this.kpiFormat(entry),
      });
    });
    const document = compileDashboardPage(
      { name: viewId, label: both(humanize(viewId)), kpis },
      { hostCapabilities: this.capabilities(), uiPolicy: { lang: this.lang }, docId: viewId }
    );
    return this.inShell(this.withPresentationPreset({ ...document, route: view.route }, view.presentationPreset), view.route, viewer);
  }

  /** Projects a dashboard screen after validating ActorContext and optional surface (fail-closed). */
  projectDashboard(viewId: string, results: KpiResult[], options: VerifiedProjectionOptions): Screen {
    const actor = verifyProjectionActor(options?.actor, options?.surface);
    const screen = this.dashboard(viewId, results, viewerFromActor(actor, options));
    assertNoUnsafeMarkup(screen, viewId);
    return screen;
  }

  /** Projects a list screen after validating ActorContext, surface, and entity read access (fail-closed). */
  projectList(viewId: string, options: VerifiedProjectionOptions): Screen {
    const actor = verifyProjectionActor(options?.actor, options?.surface);
    const view = this.require(viewId, "list");
    assertActorCanReadEntity(actor, view.entity, this.kir.entities[view.entity]!, this.kir.access);
    const screen = this.list(viewId, viewerFromActor(actor, options));
    assertNoUnsafeMarkup(screen, viewId);
    return screen;
  }

  /** Projects a form screen after validating ActorContext, surface, and entity read access (fail-closed). */
  projectForm(viewId: string, options: VerifiedProjectionOptions, record?: RecordToEdit, defaults?: Record<string, unknown>): Screen {
    const actor = verifyProjectionActor(options?.actor, options?.surface);
    const view = this.require(viewId, "form");
    assertActorCanReadEntity(actor, view.entity, this.kir.entities[view.entity]!, this.kir.access);
    const screen = this.form(viewId, record, viewerFromActor(actor, options), defaults);
    assertNoUnsafeMarkup(screen, viewId);
    return screen;
  }

  /** Compiles a parameterized action form screen using uidl-runtime's official form recipe. */
  actionForm(request: ActionFormRequest): Screen {
    const listView = this.listFor(request.entity);
    const listRoute = listView ? `/${listView.id}` : "/";
    const screen = buildActionFormScreen(
      {
        kir: this.kir,
        request,
        lang: this.lang,
        capabilities: this.capabilities(),
        listRoute,
        fieldMeta,
        humanize,
        labelFieldOf,
      },
      (message) => new ScreenNotFoundError(message),
    );
    const viewer = request.actor ? viewerFromActor(verifyProjectionActor(request.actor, request.surface)) : undefined;
    return this.inShell(screen, listRoute, viewer);
  }

  /** Projects a parameterized action form screen enforcing ActorContext, surface, and action roles (fail-closed). */
  projectActionForm(request: Omit<ActionFormRequest, "actor" | "surface">, options: VerifiedProjectionOptions): Screen {
    const actor = verifyProjectionActor(options?.actor, options?.surface);
    return this.actionForm({ ...request, actor, surface: options.surface });
  }

  /** The list screen for a list view. */
  list(viewId: string, viewer?: Viewer): Screen {
    const view = this.require(viewId, "list");
    const declared = (this.kir.views?.[viewId] ?? {}) as ViewDef;
    const { hidden = [], unsorted = hidden } = viewer ?? {};
    const plan = this.columnsOf(view.entity, Array.isArray(declared.columns) ? (declared.columns as string[]) : undefined, hidden);
    // The first column the records themselves hold: a reference column cannot be sorted by.
    const stored = plan.columns.find((key) => !key.includes(".") && !unsorted.includes(key)) ?? "id";
    const meta: ListPageMeta = {
      name: view.entity,
      label: both(humanize(viewId)),
      titleField: stored,
      fields: [...this.fieldsOf(view.entity).filter((field) => !hidden.includes(field.key)), ...plan.extraFields],
      columns: plan.columns.map((field) => ({ field })),
      defaultSort: { field: stored, dir: "asc" },
    };
    const formView = this.formFor(view.entity, typeof declared.open === "string" ? declared.open : undefined);
    const document = compileListPage(meta, {
      hostCapabilities: this.capabilities(),
      uiPolicy: { lang: this.lang },
      routePolicy: this.routes(viewId, formView?.id),
      docId: viewId,
      // A row opens the form at the route the bridge decorated it with (`withRowRoutes`).
      rowOpenActions: [{ navigate: { route: { $bind: "event.route" } } }],
      createNewActions: formView ? [{ navigate: { route: `/${formView.id}/new` } }] : [],
    });
    return this.inShell(this.withPresentationPreset({ ...document, route: view.route }, view.presentationPreset), `/${viewId}`, viewer);
  }

  /**
   * The form screen for a form view: a create document without `record`, an edit document for
   * the record given. Its workflow transitions and its input-free actions become buttons that
   * `mutate` the record; each shows only in the states the transition leaves from.
   *
   * `defaults` are the values the host evaluated, for this caller, of the model's expression
   * defaults (`today()`, `actor.id`). A create form shows them; an edit form shows the record.
   */
  form(viewId: string, record?: RecordToEdit, viewer?: Viewer, defaults?: Record<string, unknown>): Screen {
    const view = this.require(viewId, "form");
    const entity = this.kir.entities[view.entity]!;
    const declared = (this.kir.views?.[viewId] ?? {}) as ViewDef;
    const sections = Array.isArray(declared.sections) ? (declared.sections as string[][]) : undefined;
    const { hidden = [], locked = [] } = viewer ?? {};
    // The audit and tenant fields are the server's. A form shows one only when its sections name it.
    const safeData = record ? withoutFileRefValues(this.kir, entity.fields, record.data) : undefined;
    const fields = this.fieldsOf(view.entity, sections, declared.sectionTitles as string[] | undefined, record ? undefined : defaults)
      .filter((field) => (sections !== undefined || !isSystem(entity.fields[field.key])) && !hidden.includes(field.key))
      .map((field) => (locked.includes(field.key) ? { ...field, readOnly: true } : field))
      .map(startingBlank);
    const states = this.statesOf(view.entity);
    const meta: FormPageMeta = {
      name: view.entity,
      label: both(humanize(view.entity)),
      titleField: fields[0]?.key ?? "id",
      fields,
      ...(states && !hidden.includes(states.field) ? { states } : {}),
    };
    const listView = this.listFor(view.entity);
    const document = compileFormPage(meta, record ? record.id : "new", {
      hostCapabilities: this.capabilities(),
      uiPolicy: { lang: this.lang },
      routePolicy: this.routes(listView?.id, viewId),
      docId: record ? `${viewId}-${record.id}` : `${viewId}-new`,
      listRoute: listView ? `/${listView.id}` : "/",
      ...(safeData ? { initialData: safeData } : {}),
      ...(record?.version !== undefined ? { initialVersion: record.version } : {}),
      extraHeaderActions: record ? this.actionButtons(view.entity, entity) : [],
    });
    const route = record ? `/${viewId}/${record.id}` : `/${viewId}/new`;
    const named = safeData ? this.nameOf(view.entity, safeData) : undefined;
    const kinds = new Map<string, "date" | "datetime">();
    for (const field of fields) {
      const type = entity.fields[field.key]?.type;
      if (type === "date") kinds.set(field.key, "date");
      else if (type === "datetime" || type === "instant") kinds.set(field.key, "datetime");
    }
    const picked = kinds.size > 0 ? withDateInputs(document, kinds) : document;
    const editors = this.rowEditorsOf(entity, sections).filter(({ field }) => !hidden.includes(field) && !locked.includes(field));
    const rowed = editors.length > 0 ? withEmbeddedRows(picked, editors, sections?.flat(), safeData) : picked;
    const titled = named ? withHeaderTitle(rowed, `${meta.label[this.lang]}: ${named}`) : rowed;
    return this.inShell(this.withPresentationPreset({ ...titled, route }, view.presentationPreset), listView ? `/${listView.id}` : route, viewer);
  }

  // ------------------------------------------------------------------ internals

  private collectScreens(): ScreenView[] {
    const screens: ScreenView[] = [];
    const views = (this.kir.views ?? {}) as Record<string, ViewDef>;
    for (const [id, def] of Object.entries(views)) {
      if (Array.isArray(def.dashboard)) {
        const presentationPreset = this.presentationPreset(def);
        screens.push({
          id,
          kind: "dashboard",
          route: id === "home" ? "/" : `/${id}`,
          ...(presentationPreset ? { presentationPreset } : {}),
        });
      } else if (typeof def.list === "string" && this.kir.entities[def.list]) {
        const presentationPreset = this.presentationPreset(def);
        const { references } = this.columnsOf(def.list, Array.isArray(def.columns) ? (def.columns as string[]) : undefined);
        screens.push({
          id,
          kind: "list",
          entity: def.list,
          route: `/${id}`,
          ...(references.length > 0 ? { references } : {}),
          ...(presentationPreset ? { presentationPreset } : {}),
        });
      } else if (typeof def.form === "string" && this.kir.entities[def.form]) {
        const formScreen: {
          id: string;
          kind: "form";
          entity: string;
          route: string;
          sections?: string[][];
          sectionTitles?: string[];
          presentationPreset?: PresentationPresetReference;
        } = {
          id,
          kind: "form",
          entity: def.form,
          route: `/${id}/:id`,
        };
        if (Array.isArray(def.sections)) formScreen.sections = def.sections as string[][];
        if (Array.isArray(def.sectionTitles)) formScreen.sectionTitles = def.sectionTitles as string[];
        const presentationPreset = this.presentationPreset(def);
        if (presentationPreset) formScreen.presentationPreset = presentationPreset;
        screens.push(formScreen);
      }
    }
    // The same scaffolds the compiler's generator makes for an entity with no view of its own.
    for (const [name, entity] of Object.entries(this.kir.entities)) {
      if (entity.embedded) continue;
      const base = name.toLowerCase();
      if (!screens.some((s) => s.kind === "list" && s.entity === name)) {
        const { references } = this.columnsOf(name);
        screens.push({ id: `${base}-list`, kind: "list", entity: name, route: `/${base}-list`, ...(references.length > 0 ? { references } : {}) });
      }
      if (!screens.some((s) => s.kind === "form" && s.entity === name)) {
        screens.push({ id: `${base}-form`, kind: "form", entity: name, route: `/${base}-form/:id` });
      }
    }
    return screens;
  }

  private require(viewId: string, kind: "dashboard"): Extract<ScreenView, { kind: "dashboard" }>;
  private require(viewId: string, kind: "list" | "form"): Exclude<ScreenView, { kind: "dashboard" }>;
  private require(viewId: string, kind: ScreenKind): ScreenView {
    const view = this.view(viewId);
    if (!view) throw new ScreenNotFoundError(`No screen '${viewId}' in this model`);
    if (view.kind !== kind) throw new ScreenNotFoundError(`Screen '${viewId}' is a ${view.kind}, not a ${kind}`);
    return view;
  }

  /** A count is a whole number; a sum of whole numbers is too; anything else is a number. */
  private kpiFormat(entry: KpiEntry): DashboardKpi["format"] {
    if (typeof entry.count === "string") return "integer";
    const source = entry.sum ?? entry.avg ?? "";
    const [entity, field] = source.split(".");
    const type = entity && field ? this.kir.entities[entity]?.fields[field]?.type : undefined;
    return typeof entry.sum === "string" && (type === "int" || type === "integer") ? "integer" : "number";
  }

  private formFor(entity: string, preferred?: string): ScreenView | undefined {
    const named = preferred ? this.view(preferred) : undefined;
    if (named?.kind === "form") return named;
    return this.screens.find((s) => s.kind === "form" && s.entity === entity);
  }

  private listFor(entity: string): ScreenView | undefined {
    return this.screens.find((s) => s.kind === "list" && s.entity === entity);
  }

  private routes(listViewId: string | undefined, formViewId: string | undefined): RoutePolicy {
    return {
      ...(listViewId ? { resolveListRoute: () => `/${listViewId}` } : {}),
      ...(formViewId ? { resolveFormRoute: (_meta, id) => `/${formViewId}/${id}` } : {}),
    };
  }

  private presentationPreset(viewDef: ViewDef): PresentationPresetReference | undefined {
    const presentation = viewDef.presentation;
    if (!presentation || typeof presentation !== "object" || Array.isArray(presentation)) return undefined;
    const reference = presentation as Record<string, unknown>;
    if (typeof reference.preset !== "string" || typeof reference.version !== "string") return undefined;
    return { id: reference.preset, version: reference.version };
  }

  private withPresentationPreset(document: Screen, reference?: PresentationPresetReference): Screen {
    return reference ? { ...document, presentationPreset: reference } : document;
  }

  /** What the screens may name: every entity, and every transition and action of the model. */
  private capabilities(): HostCapabilities {
    const collections = Object.entries(this.kir.entities)
      .filter(([, e]) => !e.embedded)
      .map(([name]) => name);
    const transitions = new Set<string>();
    for (const entity of Object.values(this.kir.entities)) {
      for (const name of Object.keys(entity.workflow?.transitions ?? {})) transitions.add(name);
      for (const name of Object.keys(entity.actions ?? {})) transitions.add(name);
    }
    return { collections, commands: [], transitions: [...transitions] };
  }

  private fieldsOf(
    entityName: string,
    sections?: string[][],
    sectionTitles?: string[],
    defaults?: Record<string, unknown>,
  ): FieldMeta[] {
    const entity = this.kir.entities[entityName]!;
    const sectionOf = new Map<string, string>();
    // Only a titled section gets a heading; without titles the fields keep the declared order.
    sections?.forEach((names, index) => {
      const title = sectionTitles?.[index]?.trim();
      if (title) names.forEach((name) => sectionOf.set(name, title));
    });
    const order = sections ? sections.flat() : Object.keys(entity.fields);
    const out: FieldMeta[] = [];
    for (const key of order) {
      const field = entity.fields[key];
      // A value of an object type has no single widget, so a form of this server does not edit it.
      if (!field || key === "id" || this.holdsValue(field)) continue;
      const target = field.type === "ref" && field.target ? this.kir.entities[field.target] : undefined;
      const meta = fieldMeta(key, field, target && labelFieldOf(target.fields));
      if (!meta) continue;
      if (isSystem(field)) meta.readOnly = true;
      // A literal default is already in the meta; an expression is the host's to evaluate.
      const evaluated = defaults?.[key];
      const filled =
        evaluated !== undefined && evaluated !== null && field.default !== undefined && !isLiteralDefault(field.default)
          ? { default: evaluated }
          : {};
      out.push({ ...meta, ...filled, ...(sectionOf.has(key) ? { section: sectionOf.get(key)! } : {}) });
    }
    return out;
  }

  /**
   * The columns a list shows, as the keys its rows are read by. A column that names a field of a
   * reference (`customer.name`) is read from the target. A plain reference column is read from the
   * target's naming field when it has one, and shows the id when it has none. Any other dotted
   * column is left out, and so is one that reads a `hidden` field.
   */
  private columnsOf(
    entityName: string,
    declared?: string[],
    hidden: readonly string[] = [],
  ): { columns: string[]; extraFields: FieldMeta[]; references: ScreenReference[] } {
    const entity = this.kir.entities[entityName]!;
    const columns: string[] = [];
    const extraFields: FieldMeta[] = [];
    const references: ScreenReference[] = [];
    const showTarget = (head: string, target: string, name: string, label: LocalizedText): boolean => {
      const targetField = this.kir.entities[target]!.fields[name];
      const meta = targetField && targetField.type !== "list" && targetField.type !== "ref" ? fieldMeta(name, targetField) : undefined;
      if (!meta) return false;
      const key = `${head}.${name}`;
      if (!columns.includes(key)) {
        columns.push(key);
        extraFields.push({ key, label, widget: meta.widget, ...(meta.format ? { format: meta.format } : {}) });
      }
      const known = references.find((reference) => reference.field === head);
      if (!known) references.push({ field: head, entity: target, fields: [name] });
      else if (!known.fields.includes(name)) known.fields.push(name);
      return true;
    };
    const shown = declared ?? this.fieldsOf(entityName).filter((f) => !isSystem(entity.fields[f.key])).map((f) => f.key);
    for (const name of shown) {
      if (!declared && columns.length >= 5) break;
      const [head = "", tail, ...deeper] = name.split(".");
      const field = entity.fields[head];
      if (!field || isFileRefField(field) || field.type === "list" || deeper.length > 0 || hidden.includes(head)) continue;
      const target = field.type === "ref" && field.target && this.kir.entities[field.target] ? field.target : undefined;
      if (tail === undefined) {
        const naming = target ? labelFieldOf(this.kir.entities[target]!.fields) : "id";
        if (!target || naming === "id" || !showTarget(head, target, naming, both(humanize(head)))) columns.push(name);
      } else if (target && tail !== "id") {
        showTarget(head, target, tail, both(`${humanize(head)} ${humanize(tail)}`));
      }
    }
    return { columns, extraFields, references };
  }

  private holdsValue(field: FieldDefinition): boolean {
    return !this.kir.entities[field.type] && this.kir.types?.[field.type] !== undefined;
  }

  /**
   * The lists of embedded rows (invoice lines) a form edits: a stored list of an embedded entity
   * that the model does not compute or leave to the server, and that a declared `sections` names.
   */
  private rowEditorsOf(entity: KIRDocument["entities"][string], sections: string[][] | undefined): RowEditor[] {
    const editors: RowEditor[] = [];
    for (const [key, field] of Object.entries(entity.fields)) {
      if (field.type !== "list" || field.compute !== undefined || isSystem(field)) continue;
      if (sections && !sections.flat().includes(key)) continue;
      const element = field.element;
      const targetName = element?.type === "ref" ? element.target : element?.type;
      const entity = targetName ? this.kir.entities[targetName] : undefined;
      const target = entity ?? (targetName ? this.kir.types?.[targetName] : undefined);
      if (!target || (entity && !entity.embedded)) continue;
      const columns: EmbeddedRowColumn[] = [];
      for (const [name, column] of Object.entries(target.fields)) {
        if (name === "id" || column.compute !== undefined || isSystem(column) || this.holdsValue(column)) continue;
        const meta = fieldMeta(name, column);
        if (!meta) continue;
        columns.push({
          key: name,
          label: meta.label[this.lang],
          kind: rowKindOf(column, meta.widget),
          ...(column.required ? { required: true } : {}),
          ...(typeof column.min === "number" ? { min: column.min } : {}),
          ...(typeof column.max === "number" ? { max: column.max } : {}),
          ...(Array.isArray(meta.options) ? { options: meta.options.map((o) => ({ value: o.value, label: o.label })) } : {}),
        });
      }
      if (columns.length === 0) continue;
      editors.push({ field: key, label: humanize(key), addLabel: `Add ${humanize(targetName!)}`, columns });
    }
    return editors;
  }

  /**
   * What a person calls this record: its naming field, else its first required text field (an
   * expense's description), when the record has a value there. A long value is cut short.
   */
  private nameOf(entityName: string, data: Record<string, unknown>): string | undefined {
    const fields = this.kir.entities[entityName]!.fields;
    const named = labelFieldOf(fields);
    const key = named !== "id"
      ? named
      : Object.keys(fields).find((k) => k !== "id" && !isSystem(fields[k]) && fields[k]!.required && ["string", "text"].includes(fields[k]!.type));
    const value = key === undefined ? undefined : data[key];
    if ((typeof value !== "string" && typeof value !== "number") || String(value).trim() === "") return undefined;
    const text = String(value).trim().replace(/\s+/g, " ");
    return text.length > 60 ? `${text.slice(0, 59)}\u2026` : text;
  }

  private statesOf(entityName: string): FormPageMeta["states"] | undefined {
    const workflow = this.kir.entities[entityName]?.workflow;
    if (!workflow) return undefined;
    const states = workflow.states ?? [];
    const transitions: StateTransition[] = Object.entries(workflow.transitions ?? {}).map(([name, t]) => ({
      name,
      label: both(humanize(name)),
      from: Array.isArray(t.from) ? t.from : [t.from],
      to: t.to,
    }));
    return {
      field: workflow.field ?? "status",
      values: states,
      initial: workflow.initial ?? states[0] ?? "",
      transitions,
    };
  }

  /** An action with no input is one click; one with input needs a form of its own, so it is left out. */
  private actionButtons(entityName: string, entity: KIRDocument["entities"][string]) {
    return Object.entries(entity.actions ?? {})
      .filter(([, action]) => !action.input || Object.keys(action.input).length === 0)
      .map(([name]) => ({
        id: `action-${name}`,
        type: "Button",
        props: { label: humanize(name), variant: "secondary" },
        events: {
          onClick: [
            {
              mutate: {
                operation: "transition",
                collection: entityName,
                id: { $expr: { path: "state.id" } },
                transition: name,
                version: { $expr: { path: "state._meta.version" } },
                statusPath: "formStatus",
                resultPath: "savedRecord",
                errorPath: "formError",
                fieldErrorsPath: "formErrors",
              },
            },
          ],
        },
      }));
  }

  /**
   * The navigation items a viewer sees, in the model's order (ADR-0052). Without a viewer every
   * item is returned. An empty list means the shell has nothing to link for this viewer.
   */
  navigation(viewer?: Viewer): NavigationItem[] {
    return visibleNavigation(this.kir.navigation, viewer).map(({ view }) => ({
      view,
      route: view === "home" ? "/" : `/${view}`,
    }));
  }

  /**
   * Where a viewer lands: the first navigation item it sees (ADR-0052), or none when the model
   * declares no navigation or the viewer sees no entry. The host still authorizes the screen
   * when it is requested.
   */
  landing(viewer: Viewer): NavigationItem | undefined {
    return this.navigation(viewer)[0];
  }

  private inShell(document: Screen, currentRoute: string, viewer?: Viewer): Screen {
    const navigation = this.kir.navigation;
    if (!Array.isArray(navigation) || navigation.length === 0) return document;
    const items = this.navigation(viewer).map(({ view, route }) => ({ id: view, label: both(humanize(view)), route }));
    const meta: ShellMeta = {
      name: this.kir.app,
      title: both(String(this.kir.meta?.title ?? humanize(this.kir.app))),
      items,
    };
    return wrapInShell(document, meta, {
      hostCapabilities: this.capabilities(),
      uiPolicy: { lang: this.lang },
      currentRoute,
    });
  }
}

export class ScreenNotFoundError extends Error {
  readonly code = "SCREEN_NOT_FOUND";
  constructor(message: string) {
    super(message);
    this.name = "ScreenNotFoundError";
  }
}

/**
 * The form recipe starts an amount without a default at `0`, so a required one left untouched was
 * saved as zero and an optional one could not be left empty. It starts blank, as other inputs do.
 */
function startingBlank(field: FieldMeta): FieldMeta {
  return field.widget === "Currency" && field.default === undefined ? { ...field, default: "" } : field;
}

/**
 * The std traits (`auditable`, `softDelete`, `tenantScoped`) mark the fields they add `system`:
 * the server keeps them. The flag is the compiler's output, not a key a model may write, so the
 * model's field type does not declare it.
 */
function isSystem(field: object | undefined): boolean {
  return (field as { system?: boolean } | undefined)?.system === true;
}

interface RowEditor {
  field: string;
  label: string;
  addLabel: string;
  columns: EmbeddedRowColumn[];
}

function rowKindOf(field: FieldDefinition, widget: FieldWidget): EmbeddedRowColumn["kind"] {
  if (field.type === "datetime" || field.type === "instant") return "datetime";
  if (widget === "Checkbox") return "boolean";
  if (widget === "Select") return "select";
  if (widget === "Date") return "date";
  if (widget === "Currency") return "decimal";
  if (field.type === "int" || field.type === "integer" || field.type === "float") return "number";
  return "text";
}

type TitledNode = { id?: string; type?: string; props?: Record<string, unknown>; children?: TitledNode[] };

type Action = { mutate?: { operation?: string; payload?: Record<string, unknown> } } & Record<string, unknown>;
type ActionNode = TitledNode & { events?: Record<string, Action[]> };

/**
 * Adds an `EmbeddedRows` node for each list of embedded rows to a form, where the model's sections
 * put it (after the last field that comes before it, else at the top), seeds its rows into the
 * state, and makes a create or update send them. The recipe's own form edits fields only.
 *
 * The node is a `custom` one: the host supplies the component named `EmbeddedRows`. A host that
 * does not shows a labelled empty slot, and the form saves as it did without the rows.
 */
function withEmbeddedRows<T extends { root: unknown; state?: unknown }>(
  document: T,
  editors: RowEditor[],
  order: string[] | undefined,
  data: Record<string, unknown> | undefined,
): T {
  const nodeFor = (editor: RowEditor): TitledNode => ({
    id: `rows-${editor.field}`,
    type: "custom",
    props: {
      component: "EmbeddedRows",
      field: editor.field,
      label: editor.label,
      addLabel: editor.addLabel,
      columns: editor.columns,
      value: { $bind: `state.${editor.field}` },
      errors: { $bind: "state.formErrors" },
    },
  });
  const sends = Object.fromEntries(editors.map((editor) => [editor.field, { $expr: { path: `state.${editor.field}` } }]));
  const send = (action: Action): Action => {
    const mutate = action.mutate;
    if (!mutate?.payload || (mutate.operation !== "create" && mutate.operation !== "update")) return action;
    return { ...action, mutate: { ...mutate, payload: { ...mutate.payload, ...sends } } };
  };
  const place = (children: TitledNode[]): TitledNode[] => {
    const out = [...children];
    for (const editor of editors) {
      const before = order ? order.slice(0, Math.max(order.indexOf(editor.field), 0)) : undefined;
      const anchor = before ? [...before].reverse().map((key) => out.findIndex((child) => child.id === `row-${key}`)).find((i) => i >= 0) : undefined;
      const header = out.findIndex((child) => child.id === "form-header");
      const actions = out.findIndex((child) => child.id === "form-actions");
      const at = anchor !== undefined ? anchor + 1 : order ? header + 1 : actions >= 0 ? actions : out.length;
      out.splice(at, 0, nodeFor(editor));
    }
    return out;
  };
  const visit = (node: ActionNode): ActionNode => {
    const children = node.children?.map(visit);
    const events = node.events
      ? Object.fromEntries(Object.entries(node.events).map(([name, actions]) => [name, actions.map(send)]))
      : undefined;
    const next: ActionNode = { ...node, ...(children ? { children } : {}), ...(events ? { events } : {}) };
    return node.id === "form-shell" && children ? { ...next, children: place(children) } : next;
  };
  const seeded = Object.fromEntries(
    editors.map((editor) => {
      const held = data?.[editor.field];
      return [editor.field, Array.isArray(held) ? structuredClone(held) : []];
    }),
  );
  return {
    ...document,
    state: { ...(document.state as Record<string, unknown> | undefined), ...seeded },
    root: visit(document.root as ActionNode),
  };
}

/**
 * The recipe draws a date as a text box. A `date` field takes the browser's own picker by saying
 * so (`type: "date"`; its value is already `YYYY-MM-DD`). A `datetime` field holds a UTC instant,
 * which no native input shows as it is stored, so the box is wrapped in a `custom` node the host
 * answers with `DateTimeInput` (local time in the picker, the UTC instant in the record). The text
 * box stays inside as the child: a host without that component shows it and types the instant.
 */
function withDateInputs<T extends { root: unknown }>(document: T, kinds: Map<string, "date" | "datetime">): T {
  const boundKey = (node: TitledNode): string | undefined => {
    const path = (node.props?.value as { $bind?: unknown } | undefined)?.$bind;
    return typeof path === "string" && path.startsWith("state.") ? path.slice("state.".length) : undefined;
  };
  const visit = (node: TitledNode): TitledNode => {
    const key = node.type === "TextField" ? boundKey(node) : undefined;
    const kind = key === undefined ? undefined : kinds.get(key);
    if (key !== undefined && kind === "date") {
      const props: Record<string, unknown> = { ...node.props, type: "date" };
      delete props.placeholder;
      return { ...node, props };
    }
    if (key !== undefined && kind === "datetime") {
      const held = node.props ?? {};
      return {
        id: `${node.id ?? key}-picker`,
        type: "custom",
        props: {
          component: "DateTimeInput",
          field: key,
          label: held["aria-label"],
          value: held.value,
          error: held.error,
          ...(held.readOnly ? { readOnly: true } : {}),
          ...(held.disabled ? { disabled: true } : {}),
        },
        children: [node],
      };
    }
    return node.children ? { ...node, children: node.children.map(visit) } : node;
  };
  return { ...document, root: visit(document.root as TitledNode) };
}

/** The form recipe titles an edit form `Label (id)`, in the page and in its header; this gives both a title a person can read. */
function withHeaderTitle<T extends { name?: unknown; root: unknown }>(document: T, title: string): T {
  const retitle = (node: TitledNode): TitledNode => {
    if (node.id === "form-header-title") return { ...node, props: { ...node.props, value: title } };
    return node.children ? { ...node, children: node.children.map(retitle) } : node;
  };
  return { ...document, name: title, root: retitle(document.root as TitledNode) };
}

/**
 * A default the form can show as it is. `today()` or `actor.id` is an expression the engine
 * evaluates when the record is created; shown in a form it would be saved as that text.
 */
function isLiteralDefault(value: unknown): boolean {
  if (typeof value === "number" || typeof value === "boolean") return true;
  return typeof value === "string" && !/[().]/.test(value);
}

/** The form of a stored datetime, which the form shows as the text to type. */
const DATETIME_PLACEHOLDER = "YYYY-MM-DDTHH:MM:SSZ";

const NAMING_FIELDS = ["name", "title", "displayName", "fullName", "label"];
const TEXT_TYPES = ["string", "text", "email"];

/**
 * The field that names a record to a person: one called like a name, else the first unique text
 * field (a number or a code). A record with neither is listed by its id.
 */
function labelFieldOf(fields: Record<string, FieldDefinition>): string {
  const isText = (key: string) => TEXT_TYPES.includes(fields[key]?.type ?? "");
  return NAMING_FIELDS.find(isText)
    ?? Object.keys(fields).find((key) => key !== "id" && fields[key]!.unique && isText(key))
    ?? "id";
}

/**
 * How one compiled Kerangka field is edited and printed. A list of embedded rows is left out.
 * `refLabel` is the field of a reference's target that names its records.
 */
export function fieldMeta(key: string, field: FieldDefinition, refLabel = "id"): FieldMeta | undefined {
  const label = both(humanize(key));
  const base = {
    key,
    label,
    ...(field.required ? { required: true } : {}),
    ...(field.compute !== undefined ? { readOnly: true } : {}),
    ...(isLiteralDefault(field.default) ? { default: field.default } : {}),
  };
  const widget = (w: FieldWidget, extra: Partial<FieldMeta> = {}): FieldMeta => ({ ...base, widget: w, ...extra });
  switch (field.type) {
    case "list":
    case "file":
      return undefined;
    case "bool":
    case "boolean":
      return widget("Checkbox");
    case "enum":
      return widget("Select", { options: (field.values ?? []).map((v) => ({ value: v, label: humanize(v) })) });
    case "decimal":
      return widget("Currency", { format: "number" });
    case "int":
    case "integer":
      return widget("TextField", { format: "integer" });
    case "float":
      return widget("TextField", { format: "number" });
    case "date":
      return widget("Date", { format: "date" });
    case "datetime":
    case "instant":
      // The Date widget is a text box that asks for `YYYY-MM-DD`; a datetime holds an instant.
      return widget("Date", { format: "date", placeholder: DATETIME_PLACEHOLDER });
    case "text":
      return widget("Textarea");
    case "ref":
      return field.target ? widget("Link", { options: { doctype: field.target, valueKey: "id", labelKey: refLabel } }) : widget("TextField");
    default:
      return widget("TextField");
  }
}
