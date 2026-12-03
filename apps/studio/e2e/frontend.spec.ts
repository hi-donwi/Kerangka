import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startStudio, type StudioHost } from "../../../packages/studio-server/dist/index.js";

// The Frontend canvas (ADR-0052) on a writable host: route by role is the navigation list,
// and an edit on the canvas is an edit to that list in the source.
let root: string;
let host: StudioHost;
let model: string;

test.beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "kerangka-studio-frontend-"));
  model = await readFile(new URL("../../../packages/cli/test/fixtures/studio/approval.kerangka.json", import.meta.url), "utf8");
  await writeFile(join(root, "app.kerangka.json"), model);
  host = await startStudio({ target: root, port: 0, writable: true });
});

test.beforeEach(async () => {
  await writeFile(join(root, "app.kerangka.json"), model);
});

test.afterAll(async () => {
  await host?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

const tab = (page: Page, name: string) => page.getByRole("navigation", { name: "Canvases" }).getByRole("button", { name });
const canvas = (page: Page) => page.getByTestId("frontend-canvas");
const details = (page: Page) => page.getByRole("complementary", { name: "Frontend details" });

async function openFrontend(page: Page) {
  await page.goto(host.url);
  await expect(page.getByText("WRITABLE", { exact: true })).toBeVisible();
  await tab(page, "Frontend").click();
  await expect(tab(page, "Frontend")).toHaveAttribute("aria-pressed", "true");
}

test("draws the session gate, each role, and the screens it reaches", async ({ page }) => {
  await openFrontend(page);
  const stats = page.locator(".canvas-stats");
  await expect(stats).toContainText("2 roles");
  await expect(stats).toContainText("2 screens");
  await expect(stats).toContainText("0 navigation entries");
  await expect(canvas(page).locator(".react-flow__node")).toHaveCount(5);
  // Two sessions and the list that opens its form: no navigation, so no route yet.
  await expect(canvas(page).locator(".react-flow__edge")).toHaveCount(3);

  await page.getByRole("button", { name: "Screen request", exact: true }).click();
  const access = details(page).getByRole("region", { name: "Who may open it" });
  await expect(access.getByRole("row", { name: /employee/ })).toContainText("ON SUBMIT");
  await expect(access.getByRole("row", { name: /manager/ })).toContainText("REFUSED");
  const actions = details(page).getByRole("region", { name: "Actions" });
  await expect(actions).toContainText("submit");
  await expect(actions).toContainText("approve");
  await expect(actions).toContainText("From submitted to rejected");
  await expect(details(page)).toContainText("A form opens from a list row");

  await page.getByRole("button", { name: "Decision Signed in?", exact: true }).click();
  await expect(details(page).getByRole("heading", { name: "Signed in?" })).toBeVisible();
  await expect(details(page)).toContainText("Nothing on this card is edited in Studio.");
});

test("adds a list to navigation, filters it by role, and saves the list to the source", async ({ page }) => {
  await openFrontend(page);
  await page.getByRole("button", { name: "Screen requests", exact: true }).click();
  await details(page).getByRole("button", { name: "Add to navigation" }).click();
  await expect(page.getByText("1 unsaved change", { exact: true })).toBeVisible();
  await expect(page.locator(".canvas-stats")).toContainText("1 navigation entry");
  // Both roles now land on the list.
  await expect(canvas(page).locator(".react-flow__edge.edge-lands")).toHaveCount(2);

  // The checkbox follows the draft, not the click: it changes when the host has applied the edit.
  const employee = details(page).getByRole("group", { name: "Shown to" }).getByRole("checkbox", { name: "employee", exact: true });
  await employee.click();
  await expect(employee).not.toBeChecked();
  await expect(page.getByText("2 unsaved changes", { exact: true })).toBeVisible();
  await expect(canvas(page).locator(".react-flow__edge.edge-lands")).toHaveCount(1);
  await expect(details(page)).toContainText("Entry 1 of 1, shown to manager.");
  await expect(page.getByRole("button", { name: "No problems" })).toBeVisible();

  await page.getByRole("button", { name: "Role employee", exact: true }).click();
  await expect(details(page)).toContainText("No entry, so the host names no landing page");
  await expect(details(page).getByRole("checkbox", { name: "Show requests to employee" })).not.toBeChecked();

  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("status")).toContainText("to disk");
  const text = await readFile(join(root, "app.kerangka.json"), "utf8");
  expect(JSON.parse(text).navigation).toEqual([{ view: "requests", roles: ["manager"] }]);
  expect(text).toContain('  "navigation": [\n    { "view": "requests", "roles": ["manager"] }\n  ]');
});

test("draws a route the host will refuse as a refusal", async ({ page }) => {
  const varied = JSON.parse(model);
  varied.entities.Request.permissions.read = { employee: "employeeId == actor.id", manager: true };
  varied.navigation = ["requests"];
  await writeFile(join(root, "app.kerangka.json"), JSON.stringify(varied, null, 2));
  await openFrontend(page);
  await expect(canvas(page).locator(".react-flow__edge.edge-refused")).toHaveCount(1);
  await page.getByRole("button", { name: "Role employee", exact: true }).click();
  const refused = details(page).getByRole("region", { name: "Refused routes" });
  await expect(refused).toContainText("may read Request only under a condition, which a list cannot apply.");
  await page.getByRole("button", { name: "Role manager", exact: true }).click();
  await expect(details(page).getByRole("region", { name: "Refused routes" })).toHaveCount(0);
});

test("opens a screen picked on the Map in the Frontend canvas", async ({ page }) => {
  await page.goto(host.url);
  await page.getByRole("button", { name: "Screen requests", exact: true }).click();
  await page.getByRole("complementary", { name: "Map details" }).getByRole("button", { name: "Open in Frontend" }).click();
  await expect(tab(page, "Frontend")).toHaveAttribute("aria-pressed", "true");
  await expect(details(page).getByRole("heading", { name: "requests", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Screen requests", exact: true })).toHaveAttribute("aria-pressed", "true");
});

test("edits a list's columns and the form a row opens, and saves them to the view", async ({ page }) => {
  await openFrontend(page);
  await page.getByRole("button", { name: "Screen requests", exact: true }).click();
  const columns = details(page).getByRole("region", { name: "Columns" });
  await expect(columns.locator("code")).toHaveText(["title", "employeeId", "days", "status"]);
  await columns.getByRole("button", { name: "Remove column days" }).click();
  await expect(page.getByText("1 unsaved change", { exact: true })).toBeVisible();
  await columns.getByRole("button", { name: "Move column status up" }).click();
  await expect(page.getByText("2 unsaved changes", { exact: true })).toBeVisible();
  await expect(columns.locator("code")).toHaveText(["title", "status", "employeeId"]);
  await details(page).screenshot({ path: test.info().outputPath("list-columns.png") });
  await details(page).getByLabel("Form a row opens").selectOption("");
  await expect(page.getByText("3 unsaved changes", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "No problems" })).toBeVisible();

  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("status")).toContainText("to disk");
  const saved = JSON.parse(await readFile(join(root, "app.kerangka.json"), "utf8"));
  expect(saved.views.requests).toEqual({ list: "Request", columns: ["title", "status", "employeeId"] });
});

test("arranges a form's sections, refuses a repeated title, and restores the default layout", async ({ page }) => {
  await openFrontend(page);
  await page.getByRole("button", { name: "Screen request", exact: true }).click();
  const sections = details(page).getByRole("region", { name: "Sections" });
  await expect(sections.getByLabel("Title of section 1")).toHaveValue("Identity");

  const second = sections.getByLabel("Title of section 2");
  await second.fill("Duration");
  await second.press("Enter");
  await expect(page.getByText("1 unsaved change", { exact: true })).toBeVisible();
  await expect(sections.getByLabel("Title of section 2")).toHaveValue("Duration");

  await sections.getByLabel("Section of title").selectOption("new");
  await expect(page.getByText("2 unsaved changes", { exact: true })).toBeVisible();
  await expect(sections.getByLabel("Title of section 3")).toHaveValue("Section 3");
  await details(page).screenshot({ path: test.info().outputPath("form-sections.png") });

  const first = sections.getByLabel("Title of section 1");
  await first.fill("duration");
  await first.press("Enter");
  await expect(sections.getByRole("alert")).toHaveText("Another section already has this title.");
  await first.press("Escape");
  await expect(page.getByText("2 unsaved changes", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("status")).toContainText("to disk");
  const saved = JSON.parse(await readFile(join(root, "app.kerangka.json"), "utf8"));
  expect(saved.views.request).toEqual({
    form: "Request",
    sections: [["employeeId"], ["days"], ["title"]],
    sectionTitles: ["Identity", "Duration", "Section 3"],
  });

  await sections.getByRole("button", { name: "Use default layout" }).click();
  await expect(sections).toContainText("Not arranged, so the form shows every field in model order.");
  await expect(page.getByText("1 unsaved change", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Save" }).click();
  await expect
    .poll(async () => JSON.parse(await readFile(join(root, "app.kerangka.json"), "utf8")).views.request)
    .toEqual({ form: "Request" });
});
