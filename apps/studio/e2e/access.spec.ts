import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startStudio, type StudioHost } from "../../../packages/studio-server/dist/index.js";

// The Access canvas: the matrix of the compiler, a grant changed through a draft, and roles
// renamed and deleted. A writable host, so a save can be checked on disk.
let root: string;
let host: StudioHost;
let model: string;

test.beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "kerangka-studio-access-"));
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

const onDisk = () => readFile(join(root, "app.kerangka.json"), "utf8");
const tab = (page: Page, name: string) => page.getByRole("navigation", { name: "Canvases" }).getByRole("button", { name });
const matrix = (page: Page) => page.getByRole("region", { name: "Access matrix" });
const inspector = (page: Page) => page.getByRole("complementary", { name: "Access inspector" });
const cell = (page: Page, row: string, caller: string) => matrix(page).getByRole("button", { name: new RegExp(`^Request, ${row}, ${caller}:`) });

async function openAccess(page: Page, url = host.url) {
  await page.goto(url);
  await tab(page, "Access").click();
  await expect(matrix(page).getByRole("table")).toBeVisible();
}

test("shows who may do what, in words, and why", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await openAccess(page);
  await expect(matrix(page).getByRole("columnheader")).toHaveText(["Entity and operation", "No role", "employee", "manager"]);
  await expect(cell(page, "Read", "employee")).toContainText("Yes");
  await expect(cell(page, "Read", "No role")).toContainText("No");
  await expect(cell(page, "Create", "employee")).toContainText("If");
  await cell(page, "Create", "employee").click();
  // The answer is the compiled condition, which no actor without an id meets. What is edited is the written one.
  await expect(inspector(page)).toContainText("employeeId == actor.id && actor.id != null && status == 'draft'");
  await expect(inspector(page).getByLabel("Condition", { exact: true })).toHaveValue("employeeId == actor.id && status == 'draft'");
  await expect(inspector(page)).toContainText("Named in the permissions of Request.");
  // A long condition wraps, and a radio button stands beside its label.
  expect(await inspector(page).evaluate((panel) => panel.scrollWidth <= panel.clientWidth)).toBe(true);
  expect((await inspector(page).getByRole("radio", { name: "Allowed", exact: true }).boundingBox())!.width).toBeLessThan(30);
  await page.keyboard.press("ArrowRight");
  await expect(cell(page, "Create", "manager")).toBeFocused();
  await page.screenshot({ path: test.info().outputPath("access.png") });
  expect(errors).toEqual([]);
});

test("changes one grant as a draft that can be undone and saved", async ({ page }) => {
  await openAccess(page);
  await cell(page, "Delete", "manager").click();
  const form = inspector(page).getByRole("form", { name: "Grant in the permissions of Request" });
  await form.getByRole("radio", { name: "Allowed", exact: true }).check();
  await form.getByRole("button", { name: "Apply" }).click();
  await expect(cell(page, "Delete", "manager")).toContainText("Yes");
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(cell(page, "Delete", "manager")).toContainText("No");
  await page.getByRole("button", { name: "Redo" }).click();
  await page.getByRole("button", { name: "Save" }).click();
  await expect.poll(onDisk).toContain('"delete": ["manager"]');
});

test("renames a role everywhere as one change", async ({ page }) => {
  await openAccess(page);
  await matrix(page).getByRole("columnheader").getByRole("button", { name: "manager" }).click();
  await expect(inspector(page)).toContainText("manager is used in 3 places.");
  const form = inspector(page).getByRole("form", { name: "Rename manager" });
  await form.getByRole("textbox", { name: "New name" }).fill("lead");
  await form.getByRole("button", { name: "Rename role" }).click();
  await expect(matrix(page).getByRole("columnheader")).toHaveText(["Entity and operation", "No role", "employee", "lead"]);
  await expect(page.getByText("1 unsaved change", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Save" }).click();
  await expect.poll(onDisk).not.toContain("manager");
});

test("deletes a role in use only after it is confirmed", async ({ page }) => {
  await openAccess(page);
  await inspector(page).getByRole("button", { name: "manager", exact: true }).click();
  const remove = inspector(page).getByRole("button", { name: "Delete role" });
  await expect(remove).toBeDisabled();
  await inspector(page).getByRole("checkbox", { name: "Remove it from 3 places as well" }).check();
  await remove.click();
  await expect(matrix(page).getByRole("columnheader")).toHaveText(["Entity and operation", "No role", "employee"]);
});

test("shows what closing the model changes before it is closed", async ({ page }) => {
  await openAccess(page);
  const mode = inspector(page).getByRole("region", { name: "Access mode" });
  await mode.getByRole("button", { name: "Show what closing changes" }).click();
  await expect(mode.getByRole("status")).toContainText("change");
  await mode.getByRole("button", { name: "Close the model" }).click();
  await expect(inspector(page).getByRole("heading", { name: "Access mode: closed" })).toBeVisible();
});

test("keeps the matrix readable in a read-only session and says why nothing is edited", async ({ page }) => {
  const reader = await startStudio({ target: root, port: 0 });
  try {
    await openAccess(page, reader.url);
    await expect(inspector(page)).toContainText("This session is read-only.");
    await expect(inspector(page).getByRole("form", { name: "Add a role" })).toHaveCount(0);
    await cell(page, "Read", "employee").click();
    await expect(inspector(page).getByRole("radio")).toHaveCount(0);
  } finally {
    await reader.close();
  }
});

test("works at 1024 pixels without a page scrollbar", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await openAccess(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath("access-1024.png"), fullPage: true });
});
