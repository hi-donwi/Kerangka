import {
  isNavigationEntryVisible,
  roleGranted,
  screenRequirement,
  type NavigationEntry,
  type ScreenRequirement,
} from "../../../../packages/compiler/src/navigation.js";
import type { NavigationEntryInput, ScreenInfo } from "../../../../packages/studio-server/src/contracts.js";
import { findEntity, type Model, type ModelEntity, type ModelTransition } from "./source";
import { screenEntity } from "./system-map";

/**
 * The Frontend canvas: how a person moves through the app (ADR-0052).
 *
 * Every decision on it is a projection of an owner that already exists. "Signed in?" is the
 * host session; route by role is the `navigation` list; whether a role may open a screen is
 * the entity's permissions; whether an action is available is the transition. The canvas
 * stores none of it: changing route by role is a change to `navigation`.
 */

/** The role drawn for a model that declares none: an actor with no role. */
export const ANY_ROLE = "*";

export const GATE = "gate";
export const roleNode = (role: string): string => `role:${role}`;
export const flowScreenNode = (view: string): string => `screen:${view}`;

/** A screen's id on this canvas: its view id, or an authored page's own id. */
export const flowScreenId = (screen: Pick<ScreenInfo, "id" | "kind" | "label">): string =>
  screen.kind === "authored" ? screen.id : screen.label;

export interface FlowScreen {
  /** The view id (a declared view or a scaffold), or an authored page's id. */
  id: string;
  /** The view id, or an authored page's file. */
  label: string;
  kind: ScreenInfo["kind"];
  route: string;
  entity?: string;
  /** What a role needs to open it. None for a dashboard or an authored page. */
  requirement?: ScreenRequirement;
  /** Its index in `navigation`, or -1 when no entry names it. */
  entry: number;
  /** True for a declared list or dashboard view, which a navigation entry may name. */
  navigable: boolean;
  /** The transitions a form offers, each available only in its `from` states. */
  transitions: ModelTransition[];
  /** False when neither navigation nor another screen leads to it. */
  reachable: boolean;
}

export interface FlowRole {
  name: string;
  label: string;
  /** The view ids this role sees, in navigation order. The first is where it lands. */
  views: string[];
}

export type FlowLinkKind = "session" | "lands" | "route" | "opens";

export interface FlowLink {
  id: string;
  from: string;
  to: string;
  kind: FlowLinkKind;
  /** The 1-based position of the entry among those the role sees. */
  order?: number;
  /** Why the host will refuse the role this screen, when it will. */
  refused?: string;
}

export interface FrontendFlow {
  roles: FlowRole[];
  screens: FlowScreen[];
  links: FlowLink[];
  /** Navigation entries that name no screen of this model. */
  dangling: string[];
}

export const roleLabel = (role: string): string => (role === ANY_ROLE ? "Any signed-in user" : role);

const viewerOf = (role: string) => ({ roles: role === ANY_ROLE ? [] : [role] });

/**
 * The access block as the engine reads it. The Studio model keeps every grant as text, so a
 * grant written `true` reads back as the text "true"; it is a grant, not a condition.
 */
function rawPermissions(entity: ModelEntity | undefined): Record<string, unknown> | undefined {
  if (!entity) return undefined;
  const raw: Record<string, unknown> = {};
  for (const [operation, grant] of Object.entries(entity.access)) {
    if (grant === "everyone") continue;
    if (Array.isArray(grant)) {
      raw[operation] = grant;
      continue;
    }
    raw[operation] = Object.fromEntries(
      Object.entries(grant ?? {}).map(([role, condition]) => [
        role,
        condition === "true" ? true : condition === "false" ? false : condition,
      ]),
    );
  }
  return raw;
}

export type Access = { kind: "open" } | { kind: "allowed" } | { kind: "on-submit" } | { kind: "refused"; reason: string };

/** Whether a role may open a screen, read from the entity's permissions and its `create` as the host decides it. */
export function screenAccess(screen: Pick<FlowScreen, "requirement">, role: string, model: Model): Access {
  const need = screen.requirement;
  if (!need) return { kind: "open" };
  const entity = findEntity(model, need.entity);
  const permissions = rawPermissions(entity);
  const actions = { create: { roles: entity?.createRoles } };
  const who = role === ANY_ROLE ? "An actor with no role" : `'${role}'`;
  if (roleGranted(permissions, need.operation, role, false, actions)) return { kind: "allowed" };
  if (need.conditional && roleGranted(permissions, need.operation, role, true, actions)) return { kind: "on-submit" };
  if (need.operation === "read" && roleGranted(permissions, "read", role, true)) {
    if (!entity?.readNotListed) return { kind: "allowed" };
    return { kind: "refused", reason: `${who} may read ${need.entity} only under a condition that a list cannot evaluate.` };
  }
  return { kind: "refused", reason: `${who} is not granted ${need.operation} on ${need.entity}.` };
}

export function buildFrontendFlow(screens: readonly ScreenInfo[], model: Model): FrontendFlow {
  const declared = new Map(model.views.map((view) => [view.name, view]));
  const flowScreens: FlowScreen[] = screens.map((screen) => {
    const id = flowScreenId(screen);
    const entity = screen.kind === "authored" ? undefined : screenEntity(screen, model);
    const requirement =
      entity && (screen.kind === "list" || screen.kind === "form") ? screenRequirement({ [screen.kind]: entity }) : undefined;
    return {
      id,
      label: screen.label,
      kind: screen.kind,
      route: screen.route,
      entity,
      requirement,
      entry: model.navigation.findIndex((item) => item.view === id),
      navigable: declared.has(id) && (screen.kind === "list" || screen.kind === "dashboard"),
      transitions: screen.kind === "form" ? (findEntity(model, entity)?.workflow?.transitions ?? []) : [],
      reachable: false,
    };
  });
  const byId = new Map(flowScreens.map((screen) => [screen.id, screen]));

  const roleNames = model.roles.length ? model.roles : [ANY_ROLE];
  const roles: FlowRole[] = roleNames.map((name) => ({
    name,
    label: roleLabel(name),
    views: model.navigation
      .filter((item) => byId.has(item.view) && isNavigationEntryVisible(item, viewerOf(name)))
      .map((item) => item.view)
      .filter((view, index, all) => all.indexOf(view) === index),
  }));

  const links: FlowLink[] = [];
  for (const role of roles) {
    links.push({ id: `session:${role.name}`, from: GATE, to: roleNode(role.name), kind: "session" });
    role.views.forEach((view, index) => {
      const access = screenAccess(byId.get(view)!, role.name, model);
      links.push({
        id: `route:${role.name}:${view}`,
        from: roleNode(role.name),
        to: flowScreenNode(view),
        kind: index === 0 ? "lands" : "route",
        order: index + 1,
        ...(access.kind === "refused" ? { refused: access.reason } : {}),
      });
    });
  }
  for (const list of flowScreens) {
    if (list.kind !== "list" || !list.entity) continue;
    const named = declared.get(list.id)?.open;
    const form =
      (named ? byId.get(named) : undefined) ??
      flowScreens.find((screen) => screen.kind === "form" && screen.entity === list.entity);
    if (form && form.kind === "form") {
      links.push({ id: `opens:${list.id}:${form.id}`, from: flowScreenNode(list.id), to: flowScreenNode(form.id), kind: "opens" });
    }
  }

  const reached = new Set(links.filter((link) => link.from.startsWith("role:")).map((link) => link.to));
  for (let grew = true; grew; ) {
    grew = false;
    for (const link of links) {
      if (link.kind === "opens" && reached.has(link.from) && !reached.has(link.to)) {
        reached.add(link.to);
        grew = true;
      }
    }
  }
  for (const screen of flowScreens) screen.reachable = reached.has(flowScreenNode(screen.id));

  const dangling = model.navigation
    .map((item) => item.view)
    .filter((view, index, all) => !byId.has(view) && all.indexOf(view) === index);
  return { roles, screens: flowScreens, links, dangling };
}

/* Navigation edits. Each returns the whole new list; the host writes it as `setNavigation`. */

/** The list as the draft operation carries it: an unfiltered entry is written as its view id. */
export function navigationInput(entries: readonly NavigationEntry[]): NavigationEntryInput[] {
  return entries.map((item) => (item.roles === undefined ? item.view : { view: item.view, roles: [...item.roles] }));
}

/**
 * Show or hide one entry for one role. Hiding an entry from its last role removes it, because
 * an entry no role sees is not navigation. An entry every declared role sees is written
 * without a filter.
 */
export function setEntryRole(
  entries: readonly NavigationEntry[],
  index: number,
  role: string,
  shown: boolean,
  declared: readonly string[],
): NavigationEntry[] {
  const entry = entries[index];
  if (!entry) return [...entries];
  const current = entry.roles ?? declared;
  const next = shown ? declared.filter((name) => current.includes(name) || name === role) : current.filter((name) => name !== role);
  if (next.length === 0) return entries.filter((_, at) => at !== index);
  const everyone = declared.length > 0 && next.length === declared.length && declared.every((name) => next.includes(name));
  return entries.map((item, at) => (at !== index ? item : everyone ? { view: item.view } : { view: item.view, roles: [...next] }));
}

/** Show one entry to every role. */
export function showToEveryRole(entries: readonly NavigationEntry[], index: number): NavigationEntry[] {
  return entries.map((item, at) => (at === index ? { view: item.view } : item));
}

export function moveEntry(entries: readonly NavigationEntry[], index: number, delta: -1 | 1): NavigationEntry[] {
  const target = index + delta;
  if (!entries[index] || target < 0 || target >= entries.length) return [...entries];
  const next = [...entries];
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}

export function addEntry(entries: readonly NavigationEntry[], view: string): NavigationEntry[] {
  return [...entries, { view }];
}

export function removeEntry(entries: readonly NavigationEntry[], index: number): NavigationEntry[] {
  return entries.filter((_, at) => at !== index);
}
