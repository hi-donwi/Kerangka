/**
 * Kerangka navigation entries (ADR-0052).
 *
 * `navigation` lists the views a person moves between, in order. An entry is a view id, shown
 * to every role, or an object that names a view and, optionally, the roles that see it:
 *
 *   "navigation": ["home", { "view": "approvals", "roles": ["manager"] }]
 *
 * The role filter is presentation, not authorization: a screen is still authorized by its
 * entity's permissions when it is requested. A role's landing page is the first entry it sees.
 */

/** One navigation entry, normalized. `roles` is absent when every role sees the entry. */
export interface NavigationEntry {
  view: string;
  roles?: string[];
}

/** The roles a navigation filter is applied for: an actor's roles. */
export interface NavigationViewer {
  roles: readonly string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The entries a model declares, in order. An entry the compiler would refuse (no view id) is
 * left out. A `roles` value that is not a list keeps only its strings, so a malformed filter
 * shows the entry to fewer roles, never to more.
 */
export function navigationEntries(navigation: unknown): NavigationEntry[] {
  if (!Array.isArray(navigation)) return [];
  const entries: NavigationEntry[] = [];
  for (const entry of navigation) {
    if (typeof entry === "string") {
      entries.push({ view: entry });
      continue;
    }
    if (!isRecord(entry) || typeof entry.view !== "string") continue;
    if (entry.roles === undefined) {
      entries.push({ view: entry.view });
      continue;
    }
    const roles = Array.isArray(entry.roles)
      ? entry.roles.filter((role): role is string => typeof role === "string")
      : [];
    entries.push({ view: entry.view, roles });
  }
  return entries;
}

/** Whether a viewer sees an entry. An entry without `roles` is shown to every viewer. */
export function isNavigationEntryVisible(entry: NavigationEntry, viewer: NavigationViewer): boolean {
  return entry.roles === undefined || entry.roles.some((role) => viewer.roles.includes(role));
}

/**
 * The entries a viewer sees, in order. Without a viewer (an author's preview, a build that
 * writes static documents) every entry is returned, because there is no role to filter for.
 */
export function visibleNavigation(navigation: unknown, viewer?: NavigationViewer): NavigationEntry[] {
  const entries = navigationEntries(navigation);
  return viewer ? entries.filter((entry) => isNavigationEntryVisible(entry, viewer)) : entries;
}

/** The view a viewer lands on: the first entry it sees, or none when it sees no entry. */
export function landingView(navigation: unknown, viewer: NavigationViewer): string | undefined {
  return visibleNavigation(navigation, viewer)[0]?.view;
}

/**
 * What a role needs to open a view's screen, as the hosts decide it when the screen is
 * requested (ADR-0045): a list needs `read` granted without a condition, because a list
 * cannot apply a per-record read condition; a form view's create form needs `create`, which
 * may be conditional because it is decided when the form is submitted. A dashboard needs
 * neither: each KPI over an entity the role may not read is withheld on its own.
 */
export interface ScreenRequirement {
  entity: string;
  operation: "read" | "create";
  conditional: boolean;
}

/** The permission a declared view's screen requires, or none for a dashboard or an unknown view. */
export function screenRequirement(view: unknown): ScreenRequirement | undefined {
  if (!isRecord(view)) return undefined;
  if (typeof view.list === "string") return { entity: view.list, operation: "read", conditional: false };
  if (typeof view.form === "string") return { entity: view.form, operation: "create", conditional: true };
  return undefined;
}

/**
 * Whether one role is granted an entity operation, read as the engine reads it: an operation
 * the permissions do not mention is open, a list grants the roles it names, and a map grants
 * a role mapped to `true`, or to a condition when `conditionalAllowed` says the condition is
 * decided later. With the `actions` of the entity, the roles of one that is declared as `create`,
 * `update` or `delete` must include the role too (ADR-0064).
 */
export function roleGranted(
  permissions: unknown,
  operation: string,
  role: string,
  conditionalAllowed: boolean,
  actions?: unknown
): boolean {
  const action = ["create", "update", "delete"].includes(operation) && isRecord(actions) ? actions[operation] : undefined;
  const required = isRecord(action) ? action.roles : undefined;
  if (Array.isArray(required) && required.length > 0 && !required.includes(role)) return false;
  if (!isRecord(permissions) || !Object.prototype.hasOwnProperty.call(permissions, operation)) return true;
  const declared = permissions[operation];
  if (Array.isArray(declared)) return declared.includes(role);
  if (isRecord(declared)) {
    const grant = declared[role];
    return grant === true || (conditionalAllowed && typeof grant === "string");
  }
  return false;
}
