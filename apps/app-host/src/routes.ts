/**
 * Routing for the app page: which screen a location names, and what a list row opens.
 *
 * Screen documents navigate with paths (`/invoice-list`, `/invoice-form/new`,
 * `/invoice-form/INV-1`). The page keeps that path in the URL fragment and turns it into the
 * `GET /screens` request that compiles it. Nothing here touches React or the DOM.
 */

import type { ScreenLanding, ScreenView } from "@kerangka/uidl";

export interface ScreenTarget {
  viewId: string;
  recordId?: string;
}

/** The screen opened when the location names none: the view at `/`, the landing, or the first. */
export function homeTarget(screens: ScreenView[], landing: ScreenLanding | null): ScreenTarget | undefined {
  const home =
    screens.find((screen) => screen.route === "/") ??
    screens.find((screen) => screen.id === landing?.view) ??
    screens.find((screen) => screen.kind !== "form") ??
    screens[0];
  return home ? { viewId: home.id } : undefined;
}

/**
 * Whether the page opens on the welcome page: the location names no screen, and the model gave
 * the page no home of its own, neither a view at `/` (a view named `home`) nor a landing page
 * (from its `navigation`).
 */
export function showsWelcome(path: string, screens: ScreenView[], landing: ScreenLanding | null): boolean {
  if (landing) return false;
  if (screens.some((screen) => screen.route === "/")) return false;
  return path.split("/").filter(Boolean).length === 0;
}

/** The screens the page offers a link to: every one that is not a form. */
export function listedScreens(screens: ScreenView[]): ScreenView[] {
  return screens.filter((screen) => screen.kind !== "form");
}

/**
 * What a link to a screen says: a list by its entity, any other screen by its id written as a
 * label (`home` is "Home", `my-tasks` is "My tasks"), so it sits beside an entity name such as
 * "Greeting" instead of looking like a raw identifier.
 */
export function screenLabel(screen: ScreenView): string {
  if (screen.kind === "list" && screen.entity) return screen.entity;
  const words = screen.id.replace(/[-_]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The screen a document path names, or `undefined` when no screen answers to it. */
export function resolveRoute(
  path: string,
  screens: ScreenView[],
  landing: ScreenLanding | null,
): ScreenTarget | undefined {
  const segments = path.split("/").filter(Boolean).map(decodeSegment);
  const [viewId, recordId, ...rest] = segments;
  if (viewId === undefined) return homeTarget(screens, landing);
  const view = screens.find((screen) => screen.id === viewId);
  if (!view || rest.length > 0) return undefined;
  if (recordId === undefined) return { viewId };
  if (view.kind !== "form") return undefined;
  // `<form>/new` is how a list document asks for the create form.
  return recordId === "new" ? { viewId } : { viewId, recordId };
}

/**
 * The form a list screen's rows open. The list document says which one: its "new" button
 * navigates to `/<form>/new`, and that is the form the model's view names. A document with no
 * such button falls back to the entity's first form.
 */
export function rowFormId(document: unknown, screens: ScreenView[], entity: string): string | undefined {
  const forms = screens.filter((screen) => screen.kind === "form" && screen.entity === entity);
  const created = new Set<string>();
  visit(document, (route) => {
    const match = /^\/([^/]+)\/new$/.exec(route);
    if (match) created.add(decodeSegment(match[1]!));
  });
  return (forms.find((form) => created.has(form.id)) ?? forms[0])?.id;
}

/** The path a `navigate` action asked for: the runtime passes a string, or an object around one. */
export function routeOf(route: unknown): string | undefined {
  if (typeof route === "string") return route;
  if (typeof route !== "object" || route === null) return undefined;
  const { route: nested, path } = route as { route?: unknown; path?: unknown };
  if (typeof nested === "string") return nested;
  return typeof path === "string" ? path : undefined;
}

/**
 * The path everything is served under, read off where this page is: `""`, or a prefix such as
 * `/v1` for a page at `/v1/app`.
 */
export function rootOf(pathname: string): string {
  return pathname.replace(/\/app\/?$/, "").replace(/\/$/, "");
}

/** `#/invoice-list` and an empty fragment, as paths. */
export function pathFromHash(hash: string): string {
  const path = hash.replace(/^#/, "");
  return path.startsWith("/") ? path : `/${path}`;
}

function visit(node: unknown, found: (route: string) => void): void {
  if (Array.isArray(node)) {
    for (const item of node) visit(item, found);
    return;
  }
  if (typeof node !== "object" || node === null) return;
  for (const [key, value] of Object.entries(node)) {
    if (key === "route" && typeof value === "string") found(value);
    else visit(value, found);
  }
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}
