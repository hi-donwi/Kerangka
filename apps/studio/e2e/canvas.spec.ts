import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startStudio, type StudioHost } from "../../../packages/studio-server/dist/index.js";

// The canvas on a read-only host: everything is drafted, nothing is written.
let root: string;
let host: StudioHost;
let model: string;

test.beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "kerangka-studio-canvas-"));
  model = await readFile(new URL("../../../packages/cli/test/fixtures/studio/approval.kerangka.json", import.meta.url), "utf8");
  await writeFile(join(root, "app.kerangka.json"), model);
  host = await startStudio({ target: root, port: 0 });
});

test.beforeEach(async () => {
  await writeFile(join(root, "app.kerangka.json"), model);
});

test.afterAll(async () => {
  await host?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

const onDisk = () => readFile(join(root, "app.kerangka.json"), "utf8");
const tab = (page: Page, name: string) => page.getByRole("navigation", { name: "Canvases" }).getByRole("button", { name });

async function open(page: Page) {
  await page.goto(host.url);
  await expect(page.getByText("Kerangka Studio", { exact: true })).toBeVisible();
  await expect(page.getByText("READ-ONLY", { exact: true })).toBeVisible();
}

test("denies the console and the API without the session token", async ({ page }) => {
  await page.goto(host.url.split("#")[0]!);
  await expect(page.getByRole("heading", { name: "Access needed" })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Canvases" })).toHaveCount(0);
  const response = await page.request.get(`${host.origin}/studio/api/project`);
  expect(response.status()).toBe(403);
});

test("names the launch flag that makes a read-only session writable", async ({ page }) => {
  await open(page);
  const cli = await readFile(new URL("../../../packages/cli/src/bin/kerangka.ts", import.meta.url), "utf8");
  const hint = await page.getByRole("button", { name: "Save" }).getAttribute("title");
  const flag = /--([a-z-]+)/.exec(hint ?? "")?.[1];
  expect(flag).toBe("studio-writable");
  expect(cli).toContain(`"${flag}": { type: "boolean" }`);
});

test("maps screens, the API, and tables from the real model", async ({ page }) => {
  await open(page);
  await expect(tab(page, "Map")).toHaveAttribute("aria-pressed", "true");
  await expect(tab(page, "Frontend")).toBeEnabled();
  await expect(tab(page, "Automations")).toBeEnabled();
  const stats = page.locator(".canvas-stats");
  await expect(stats).toContainText("2 screens");
  await expect(stats).toContainText("10 endpoints");
  await expect(stats).toContainText("1 table");
  await expect(page.getByTestId("map-canvas").locator(".react-flow__node")).toHaveCount(4);
  await expect(page.getByTestId("map-canvas").locator(".react-flow__edge")).toHaveCount(3);
  await page.getByRole("button", { name: "API Request" }).click();
  const details = page.getByRole("complementary", { name: "Map details" });
  await expect(details.getByRole("button", { name: /actions\/approve/ })).toBeVisible();
  await details.getByRole("button", { name: "Open API flow" }).click();
  await expect(tab(page, "API flow")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("heading", { name: /\/api\/request$/ })).toBeVisible();
});

test("draws a transition as steps and runs it against the engine", async ({ page }) => {
  await open(page);
  await tab(page, "API flow").click();
  await page.getByRole("button", { name: "POST /api/request/{id}/actions/approve" }).click();
  const steps = page.getByRole("list", { name: "Steps" });
  await expect(steps).toContainText("3. Access");
  await expect(steps).toContainText("4. State check");
  await expect(steps).toContainText("5. Change state");
  await expect(page.getByTestId("api-canvas").locator(".card-refusal")).toHaveCount(3);
  await steps.getByRole("button", { name: "3. Access" }).click();
  const inspector = page.getByRole("complementary", { name: "Step details" });
  await expect(inspector.getByLabel("Guard")).toHaveValue("employeeId != actor.id");

  const runner = page.getByRole("form", { name: "Test approve" });
  await runner.getByLabel("Role").selectOption("manager");
  const owner = JSON.parse(await runner.getByLabel("Record").inputValue()).employeeId as string;
  await runner.getByLabel("Actor id").fill(owner);
  await runner.getByRole("button", { name: "Run approve" }).click();
  const result = page.getByRole("status", { name: "Test result" });
  await expect(result).toContainText("FAIL");
  await expect(result).toContainText("GUARD_FAILED");
  await runner.getByLabel("Actor id").fill("synthetic-manager");
  await runner.getByRole("button", { name: "Run approve" }).click();
  await expect(result).toContainText("PASS");
  await expect(result).toContainText("status: submitted to approved");
});

test("drafts a column, shows it on the table, and never writes the file", async ({ page }) => {
  await open(page);
  await tab(page, "Data").click();
  await page.getByRole("list", { name: "Tables" }).getByRole("button", { name: "Table Request" }).click();
  await page.getByRole("complementary", { name: "Data details" }).getByRole("button", { name: "Add column" }).first().click();
  const form = page.getByRole("form", { name: "Add a column to Request" });
  await form.getByLabel("Column name").fill("note");
  await form.getByLabel("Type").selectOption("text");
  await form.getByRole("button", { name: "Add column" }).click();
  await expect(page.getByText("1 unsaved change", { exact: true })).toBeVisible();
  await expect(page.getByTestId("data-canvas").getByRole("button", { name: "Column note" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Save" })).toBeDisabled();
  expect(await onDisk()).toBe(model);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await expect(page.getByTestId("data-canvas").getByRole("button", { name: "Column note" })).toHaveCount(0);
});

test("keeps the draft when a canvas cannot be fetched, and opens it on another try", async ({ page }) => {
  await open(page);
  await tab(page, "Data").click();
  await page.getByRole("list", { name: "Tables" }).getByRole("button", { name: "Table Request" }).click();
  await page.getByRole("complementary", { name: "Data details" }).getByRole("button", { name: "Add column" }).first().click();
  const form = page.getByRole("form", { name: "Add a column to Request" });
  await form.getByLabel("Column name").fill("note");
  await form.getByRole("button", { name: "Add column" }).click();
  await expect(page.getByText("1 unsaved change", { exact: true })).toBeVisible();

  await page.route("**/assets/ApiView-*.js", (route) => route.abort());
  await tab(page, "API flow").click();
  const failure = page.getByRole("alert");
  await expect(failure).toContainText("The API flow canvas could not be loaded.");
  await expect(page.getByText("1 unsaved change", { exact: true })).toBeVisible();
  await tab(page, "Data").click();
  await expect(page.getByRole("list", { name: "Tables" })).toBeVisible();

  await tab(page, "API flow").click();
  await expect(failure).toBeVisible();
  await page.unroute("**/assets/ApiView-*.js");
  await failure.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByTestId("api-canvas")).toBeVisible();
  await expect(page.getByText("1 unsaved change", { exact: true })).toBeVisible();
});

test("edits access and adds a rule through the request flow", async ({ page }) => {
  await open(page);
  await tab(page, "API flow").click();
  await page.getByRole("button", { name: "POST /api/request", exact: true }).click();
  const steps = page.getByRole("list", { name: "Steps" });
  await steps.getByRole("button", { name: "2. Access" }).click();
  const access = page.getByRole("form", { name: "Who may create Request" });
  await expect(access.getByLabel("Condition for employee")).toHaveValue("employeeId == actor.id && status == 'draft'");
  await access.getByRole("checkbox", { name: "manager" }).check();
  await access.getByRole("button", { name: "Apply access" }).click();
  await expect(page.getByText("1 unsaved change", { exact: true })).toBeVisible();
  await expect(page.getByTestId("api-canvas")).toContainText("manager");

  await steps.getByRole("button", { name: "3. Validate" }).click();
  await page.getByRole("button", { name: "Add rule" }).first().click();
  const rule = page.getByRole("form", { name: "Add a rule" });
  await rule.getByLabel("Rule id").fill("days-cap");
  await rule.getByLabel("Shown on column").selectOption("days");
  await rule.getByLabel("Check").fill("days <= 20");
  await rule.getByLabel("Message").fill("At most 20 days");
  await rule.getByRole("button", { name: "Add rule" }).click();
  await expect(page.getByText("2 unsaved changes", { exact: true })).toBeVisible();
  await expect(page.getByTestId("api-canvas")).toContainText("Rule days-cap: At most 20 days");
  expect(await onDisk()).toBe(model);
});

test("reports a draft that breaks the model and clears it on undo", async ({ page }) => {
  await open(page);
  await tab(page, "Data").click();
  await page.getByRole("list", { name: "Tables" }).getByRole("button", { name: "Table Request" }).click();
  await page.getByTestId("data-canvas").getByRole("button", { name: "Column title" }).click();
  const form = page.getByRole("form", { name: "Edit column title" });
  await form.getByRole("button", { name: "Delete column" }).click();
  await form.getByRole("button", { name: "Confirm delete" }).click();
  await expect(page.getByRole("status")).toContainText("applied, but the model now has");
  const problems = page.getByRole("button", { name: /problem/ });
  await expect(problems).toHaveClass(/has-errors/);
  await problems.click();
  await expect(page.getByRole("complementary", { name: "Problems" }).locator(".diagnostic-error").first()).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.getByRole("button", { name: "No problems" })).toBeVisible();
});

test("keeps every canvas usable at 320px without a horizontal scrollbar", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await open(page);
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  for (const name of ["Map", "Data", "API flow", "Frontend", "Automations"]) {
    await tab(page, name).click();
    await expect(tab(page, name)).toHaveAttribute("aria-pressed", "true");
    expect(await fits(), name).toBe(true);
  }
  // The Frontend details hold the widest content: the access table and the role filter.
  await tab(page, "Frontend").click();
  await page.getByRole("button", { name: "Screen requests", exact: true }).click();
  await expect(page.getByRole("group", { name: "Shown to" })).toHaveCount(0);
  await page.getByRole("button", { name: "Screen request", exact: true }).click();
  await expect(page.getByRole("region", { name: "Who may open it" })).toBeVisible();
  expect(await fits(), "Frontend details").toBe(true);
  await page.screenshot({ path: test.info().outputPath("canvas-320.png"), fullPage: true });
});

test("opens the problems over the canvas where a third column would squeeze it", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await open(page);
  const canvas = page.getByRole("main");
  const before = (await canvas.boundingBox())!;
  await page.getByRole("button", { name: "No problems" }).click();
  const panel = page.getByRole("complementary", { name: "Problems" });
  await expect(panel).toBeInViewport();
  expect((await canvas.boundingBox())!.width).toBe(before.width);
  await panel.getByRole("button", { name: "Close problems" }).click();
  await expect(panel).toHaveCount(0);
});
