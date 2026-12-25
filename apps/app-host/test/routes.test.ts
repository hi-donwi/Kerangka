import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { compile } from "@kerangka/compiler";
import { RecipeProjector } from "@kerangka/uidl-projector";
import {
  homeTarget,
  listedScreens,
  pathFromHash,
  resolveRoute,
  rootOf,
  routeOf,
  rowFormId,
  screenLabel,
  showsWelcome,
} from "../src/routes.js";

const example = (name: string) =>
  compile(fs.readFileSync(fileURLToPath(new URL(`../../../examples/${name}.kerangka.json`, import.meta.url)), "utf8"));

const invoicing = new RecipeProjector(example("invoicing"));
const todo = new RecipeProjector(example("todo"));

describe("resolveRoute", () => {
  const screens = invoicing.views();
  const resolve = (path: string) => resolveRoute(path, screens, null);

  it("opens a list, a create form and one record's form", () => {
    expect(resolve("/invoices")).toEqual({ viewId: "invoices" });
    expect(resolve("/invoice/new")).toEqual({ viewId: "invoice" });
    expect(resolve("/invoice/INV%2F1")).toEqual({ viewId: "invoice", recordId: "INV/1" });
  });

  it("answers nothing for a path no screen serves", () => {
    expect(resolve("/nowhere")).toBeUndefined();
    expect(resolve("/invoices/INV-1")).toBeUndefined();
    expect(resolve("/invoice/INV-1/extra")).toBeUndefined();
  });

  it("opens the view at / for the root path", () => {
    expect(resolve("/")).toEqual({ viewId: "home" });
  });
});

describe("homeTarget", () => {
  it("prefers the actor's landing, then the first screen that is not a form", () => {
    const screens = todo.views();
    expect(homeTarget(screens, null)).toEqual({ viewId: "todos" });
    expect(homeTarget(screens, { view: "todo-form", route: "/todo-form" })).toEqual({ viewId: "todo-form" });
    expect(homeTarget([], null)).toBeUndefined();
  });
});

describe("showsWelcome", () => {
  const withHome = invoicing.views();
  const withoutHome = todo.views();
  const landing = { view: "todo-form", route: "/todo-form" };

  it("opens on the root path of a model that has no home of its own", () => {
    expect(showsWelcome("/", withoutHome, null)).toBe(true);
    expect(showsWelcome("", withoutHome, null)).toBe(true);
    expect(showsWelcome("/", [], null)).toBe(true);
  });

  it("leaves a model's own home alone", () => {
    expect(withHome.some((screen) => screen.route === "/")).toBe(true);
    expect(showsWelcome("/", withHome, null)).toBe(false);
  });

  it("leaves a landing page from the navigation alone", () => {
    expect(showsWelcome("/", withoutHome, landing)).toBe(false);
  });

  it("is only the root path, so a screen and an unknown path keep their answer", () => {
    expect(showsWelcome("/todos", withoutHome, null)).toBe(false);
    expect(showsWelcome("/nowhere", withoutHome, null)).toBe(false);
  });
});

describe("what the page links", () => {
  it("lists every screen that is not a form, and names a list by its entity", () => {
    const screens = todo.views();
    expect(listedScreens(screens).every((screen) => screen.kind !== "form")).toBe(true);
    const list = screens.find((screen) => screen.kind === "list");
    expect(list && screenLabel(list)).toBe(list?.entity);
  });

  it("writes the id of any other screen as a label", () => {
    const label = (id: string) => screenLabel({ id, kind: "dashboard", route: `/${id}` });
    expect(label("home")).toBe("Home");
    expect(label("my-tasks")).toBe("My tasks");
    expect(label("month_end")).toBe("Month end");
    expect(label("Reports")).toBe("Reports");
  });
});

// These read what the projector really emits, so a change in the documents fails here.
describe("rowFormId", () => {
  it("is the form the list document creates records with", () => {
    expect(rowFormId(invoicing.list("invoices"), invoicing.views(), "Invoice")).toBe("invoice");
    expect(rowFormId(todo.list("todos"), todo.views(), "Todo")).toBe("todo-form");
  });

  it("follows the document over the order of the forms", () => {
    const screens = [
      { id: "quick", kind: "form" as const, entity: "Invoice", route: "/quick/:id" },
      ...invoicing.views(),
    ];
    expect(rowFormId(invoicing.list("invoices"), screens, "Invoice")).toBe("invoice");
  });

  it("falls back to the entity's first form", () => {
    expect(rowFormId({}, invoicing.views(), "Invoice")).toBe("invoice");
    expect(rowFormId({}, invoicing.views(), "Nothing")).toBeUndefined();
  });
});

describe("navigation values", () => {
  it("reads the path out of what a navigate action passes", () => {
    expect(routeOf("/todos")).toBe("/todos");
    expect(routeOf({ route: "/todos" })).toBe("/todos");
    expect(routeOf({ path: "/todos" })).toBe("/todos");
    expect(routeOf(undefined)).toBeUndefined();
  });

  it("reads the path out of the fragment", () => {
    expect(pathFromHash("#/todos")).toBe("/todos");
    expect(pathFromHash("")).toBe("/");
    expect(pathFromHash("#todos")).toBe("/todos");
  });
});

describe("rootOf", () => {
  it("is what stands before /app in the page's address", () => {
    expect([rootOf("/app"), rootOf("/app/"), rootOf("/v1/app"), rootOf("/billing/v2/app/")]).toEqual(["", "", "/v1", "/billing/v2"]);
  });
});
