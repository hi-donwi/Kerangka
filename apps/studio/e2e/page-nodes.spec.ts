import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startStudio, type StudioHost } from "../../../packages/studio-server/dist/index.js";

// An authored page edited node by node, through the properties `uidl-runtime` exports for editors.
let root: string;
let host: StudioHost;
const file = () => join(root, "help.uidl.json");
const original = JSON.stringify(
  {
    version: "1.0",
    id: "help",
    name: "Synthetic Help",
    root: {
      id: "help-root",
      type: "Container",
      children: [
        { id: "help-text", type: "Text", props: { value: "Synthetic help" } },
        { id: "help-button", type: "Button", props: { label: "Send" } },
      ],
    },
  },
  null,
  2,
);

test.beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "kerangka-studio-nodes-"));
  const model = await readFile(new URL("../../../packages/cli/test/fixtures/studio/approval.kerangka.json", import.meta.url), "utf8");
  await writeFile(join(root, "app.kerangka.json"), model);
  await writeFile(file(), original);
  host = await startStudio({ target: root, port: 0, writable: true });
});

test.beforeEach(async () => writeFile(file(), original));

test.afterAll(async () => {
  await host?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

const details = (page: Page) => page.getByRole("complementary", { name: "Frontend details" });

async function openPage(page: Page) {
  await page.goto(host.url);
  await page.getByRole("navigation", { name: "Canvases" }).getByRole("button", { name: "Frontend" }).click();
  await page.getByRole("button", { name: "Screen help.uidl.json", exact: true }).click();
  await page.getByRole("group", { name: "Frontend mode" }).getByRole("button", { name: "Preview" }).click();
  await expect(page.frameLocator("iframe").getByText("Synthetic help", { exact: true })).toBeVisible();
}

test("selects a node in the preview, edits it, and keeps it selected in the next revision", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await openPage(page);
  const frame = page.frameLocator("iframe");
  await frame.getByText("Synthetic help", { exact: true }).click();
  await expect(details(page).getByLabel("Node", { exact: true })).toHaveValue("help-text");
  await expect(frame.locator('[data-node-id="help-text"]')).toHaveAttribute("data-studio-selected", "true");

  const value = details(page).getByRole("region", { name: "Properties" }).getByLabel(/^value\b/);
  await value.fill("Edited help");
  await value.press("Enter");
  await expect(page.getByText("1 unsaved change", { exact: true })).toBeVisible();
  await expect(frame.getByText("Edited help", { exact: true })).toBeVisible();
  // A new revision draws the page again; the node stays selected here and marked there.
  await expect(details(page).getByLabel("Node", { exact: true })).toHaveValue("help-text");
  await expect(frame.locator('[data-node-id="help-text"]')).toHaveAttribute("data-studio-selected", "true");
  expect(await readFile(file(), "utf8")).toBe(original);
  expect(errors).toEqual([]);
});

test("sets a style at a width and a behavior, refuses a wrong value, and saves the page", async ({ page }) => {
  await openPage(page);
  await details(page).getByLabel("Node", { exact: true }).selectOption("help-text");
  const style = details(page).getByRole("region", { name: "Style" });
  await style.getByLabel("From screen width").selectOption("md");
  await style.getByLabel("Add a style").selectOption("flexDirection");
  await style.getByLabel("Value of flexDirection").fill("sideways");
  await style.getByRole("button", { name: "Add" }).click();
  await expect(style.getByRole("alert")).toBeVisible();

  await style.getByLabel("Add a style").selectOption("padding");
  await style.getByLabel("Value of padding").fill("p-6");
  await style.getByRole("button", { name: "Add" }).click();
  await expect(page.getByText("1 unsaved change", { exact: true })).toBeVisible();
  // The width stays picked, and the new style is a field of its own.
  await expect(style.getByLabel("From screen width")).toHaveValue("md");
  await expect(style.getByLabel("padding", { exact: true })).toHaveValue("p-6");

  const behavior = details(page).getByRole("region", { name: "Behavior" });
  await behavior.getByText("Visibility", { exact: true }).click();
  await behavior.getByLabel("Visibility as JSON").fill('{"script":"x"}');
  await behavior.getByRole("button", { name: "Apply visibility" }).click();
  await expect(behavior.getByRole("alert")).toBeVisible();
  await behavior.getByLabel("Visibility as JSON").fill('{"breakpoints":["desktop"]}');
  await behavior.getByRole("button", { name: "Apply visibility" }).click();
  await expect(page.getByText("2 unsaved changes", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("status")).toContainText("to disk");
  const saved = JSON.parse(await readFile(file(), "utf8")).root.children[0];
  expect(saved.responsive).toEqual({ padding: { md: "p-6" } });
  expect(saved.visibility).toEqual({ breakpoints: ["desktop"] });
});

test("refuses to save over a page that changed on disk", async ({ page }) => {
  await openPage(page);
  await details(page).getByLabel("Node", { exact: true }).selectOption("help-button");
  const label = details(page).getByRole("region", { name: "Properties" }).getByLabel(/^label\b/);
  await label.fill("Submit");
  await label.press("Enter");
  await expect(page.getByText("1 unsaved change", { exact: true })).toBeVisible();
  const theirs = JSON.stringify({ ...JSON.parse(original), name: "Changed elsewhere" }, null, 2);
  await writeFile(file(), theirs);
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText(/changed on disk/i).first()).toBeVisible();
  expect(await readFile(file(), "utf8")).toBe(theirs);
});
