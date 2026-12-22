import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startStudio, type StudioHost } from "../../../packages/studio-server/dist/index.js";

// The canvas on a writable host: a save writes the draft, and a change on disk is never
// overwritten without the author choosing to.
let root: string;
let host: StudioHost;
let model: string;

test.beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "kerangka-studio-save-"));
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

const onDisk = async () => JSON.parse(await readFile(join(root, "app.kerangka.json"), "utf8"));

async function draftColumn(page: Page, name: string) {
  await page.goto(host.url);
  await expect(page.getByText("WRITABLE", { exact: true })).toBeVisible();
  await page.getByRole("navigation", { name: "Canvases" }).getByRole("button", { name: "Data" }).click();
  await page.getByRole("list", { name: "Tables" }).getByRole("button", { name: "Table Request" }).click();
  await page.getByRole("complementary", { name: "Data details" }).getByRole("button", { name: "Add column" }).first().click();
  const form = page.getByRole("form", { name: "Add a column to Request" });
  await form.getByLabel("Column name").fill(name);
  await form.getByRole("button", { name: "Add column" }).click();
  await expect(page.getByText("1 unsaved change", { exact: true })).toBeVisible();
}

test("saves a drafted column to disk and starts a new history", async ({ page }) => {
  await draftColumn(page, "note");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("status")).toContainText("Saved app.kerangka.json to disk.");
  expect((await onDisk()).entities.Request.fields.note).toBe("string");
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Undo" })).toBeDisabled();
});

test("adds a table that the compiler accepts and saves it", async ({ page }) => {
  await page.goto(host.url);
  await page.getByRole("navigation", { name: "Canvases" }).getByRole("button", { name: "Data" }).click();
  await page.getByRole("button", { name: "Add table" }).click();
  const form = page.getByRole("form", { name: "Add a table" });
  await form.getByLabel("Table name").fill("Customer");
  await form.getByRole("button", { name: "Add table" }).click();
  await expect(page.locator(".canvas-stats")).toContainText("2 tables");
  await expect(page.getByRole("button", { name: "No problems" })).toBeVisible();
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("status")).toContainText("to disk");
  expect((await onDisk()).entities.Customer).toEqual({ fields: { id: "uuid!" } });
  await page.getByRole("navigation", { name: "Canvases" }).getByRole("button", { name: "Map" }).click();
  await expect(page.locator(".canvas-stats")).toContainText("2 tables");
});

test("keeps the file on disk when a save loses to an outside change", async ({ page }) => {
  await draftColumn(page, "note");
  const external = JSON.parse(model);
  external.entities.Request.fields.external = "string";
  await writeFile(join(root, "app.kerangka.json"), JSON.stringify(external, null, 2));
  await page.getByRole("button", { name: "Save" }).click();
  const panel = page.getByRole("alertdialog", { name: "Revision conflict" });
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("Your draft");
  await expect(panel).toContainText("File on disk");
  // Wait for the reload: the host coalesces project reads, so one still in flight when the
  // next test rewrites the file would hand that test the previous revision.
  const reloaded = page.waitForResponse((response) => response.url().endsWith("/api/project"));
  await panel.getByRole("button", { name: "Keep the file on disk" }).click();
  await reloaded;
  await expect(page.getByRole("status")).toContainText("The file on disk was kept");
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  const kept = await onDisk();
  expect(kept.entities.Request.fields.external).toBe("string");
  expect(kept.entities.Request.fields.note).toBeUndefined();
});

test("replaces the file on disk only after the author keeps the draft", async ({ page }) => {
  await draftColumn(page, "note");
  const external = JSON.parse(model);
  external.entities.Request.fields.external = "string";
  await writeFile(join(root, "app.kerangka.json"), JSON.stringify(external, null, 2));
  await page.getByRole("button", { name: "Save" }).click();
  const panel = page.getByRole("alertdialog", { name: "Revision conflict" });
  await panel.getByRole("button", { name: "Keep my draft" }).click();
  expect((await onDisk()).entities.Request.fields.external).toBe("string");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("status")).toContainText("to disk");
  const saved = await onDisk();
  expect(saved.entities.Request.fields.note).toBe("string");
  expect(saved.entities.Request.fields.external).toBeUndefined();
});

test("asks before a reload discards the draft, and stops asking once it is saved", async ({ page }) => {
  const asked: string[] = [];
  let leave = false;
  page.on("dialog", (dialog) => {
    asked.push(dialog.type());
    void (leave ? dialog.accept() : dialog.dismiss());
  });
  // Resolves once the browser has asked, or once the reloaded page has read the project.
  const reload = async () => {
    const settled = Promise.race([
      page.waitForEvent("dialog"),
      page.waitForResponse((response) => response.url().endsWith("/api/project")),
    ]);
    await page.evaluate(() => void setTimeout(() => location.reload()));
    await settled;
  };

  await draftColumn(page, "note");
  await reload();
  expect(asked).toEqual(["beforeunload"]);
  await expect(page.getByText("1 unsaved change", { exact: true })).toBeVisible();

  // An undone draft has nothing left to lose; a redone one does.
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Redo" }).click();
  await reload();
  expect(asked).toEqual(["beforeunload", "beforeunload"]);
  await expect(page.getByText("1 unsaved change", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("status")).toContainText("Saved app.kerangka.json to disk.");
  await reload();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  expect(asked).toHaveLength(2);

  // Choosing to leave still works, and discards the draft.
  await draftColumn(page, "other");
  leave = true;
  await reload();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  expect(asked).toHaveLength(3);
  expect((await onDisk()).entities.Request.fields).not.toHaveProperty("other");
});
