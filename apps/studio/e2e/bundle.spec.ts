import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startStudio, type StudioHost } from "../../../packages/studio-server/dist/index.js";

// Export downloads what is on screen, and an import is a draft: it can be undone, and only
// Save writes it.
let root: string;
let host: StudioHost;
let readOnly: StudioHost;
let model: string;
const entry = "app.kerangka.json";
const help = JSON.stringify({
  version: "1.0",
  id: "help",
  name: "Synthetic Help",
  root: { id: "help-root", type: "Container", children: [{ id: "help-text", type: "Text", props: { value: "Synthetic help" } }] },
});

test.beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "kerangka-studio-bundle-"));
  model = await readFile(new URL("../../../packages/cli/test/fixtures/studio/approval.kerangka.json", import.meta.url), "utf8");
  await writeFile(join(root, entry), model);
  host = await startStudio({ target: join(root, entry), port: 0, writable: true });
  readOnly = await startStudio({ target: join(root, entry), port: 0 });
});

test.beforeEach(async () => {
  for (const name of await readdir(root)) await rm(join(root, name));
  await writeFile(join(root, entry), model);
});

test.afterAll(async () => {
  await host?.close();
  await readOnly?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

const withColumn = (name: string) => {
  const next = JSON.parse(model);
  next.entities.Request.fields[name] = "string";
  return JSON.stringify(next, null, 2);
};
const bundle = (files: Record<string, string>, name = entry) =>
  JSON.stringify({
    kind: "kerangka.studio.bundle",
    version: "0.1",
    entry: name,
    sources: Object.fromEntries(
      Object.entries(files).map(([path, text]) => [path, { format: /\.ya?ml$/.test(path) ? "yaml" : "json", text }]),
    ),
    revision: "from-elsewhere",
  });

async function openData(page: Page, target = host) {
  await page.goto(target.url);
  await page.getByRole("navigation", { name: "Canvases" }).getByRole("button", { name: "Data" }).click();
  await page.getByRole("list", { name: "Tables" }).getByRole("button", { name: "Table Request" }).click();
}

async function addColumn(page: Page, name: string) {
  await page.getByRole("complementary", { name: "Data details" }).getByRole("button", { name: "Add column" }).first().click();
  const form = page.getByRole("form", { name: "Add a column to Request" });
  await form.getByLabel("Column name").fill(name);
  await form.getByRole("button", { name: "Add column" }).click();
  await expect(column(page, name)).toBeVisible();
}

async function importFile(page: Page, text: string, name = "app.bundle.json") {
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Import bundle" }).click();
  await (await chooser).setFiles({ name, mimeType: "application/json", buffer: Buffer.from(text) });
}

const column = (page: Page, name: string) => page.getByTestId("data-canvas").getByRole("button", { name: `Column ${name}` });
const pending = (page: Page, text: string) => page.getByText(text, { exact: true });

test("exports what is on screen, with the unsaved change, and imports it again", async ({ page }) => {
  const asked: string[] = [];
  page.on("dialog", (dialog) => {
    asked.push(dialog.type());
    void dialog.accept();
  });
  await openData(page);
  await addColumn(page, "note");
  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export bundle" }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe("app.bundle.json");
  const text = await readFile(await download.path(), "utf8");
  expect(JSON.parse(JSON.parse(text).sources[entry].text).entities.Request.fields.note).toBe("string");
  expect(asked).toEqual([]);
  await expect(pending(page, "1 unsaved change")).toBeVisible();
  expect(await readFile(join(root, entry), "utf8")).toBe(model);

  await page.getByRole("button", { name: "Undo" }).click();
  await expect(column(page, "note")).toHaveCount(0);
  await importFile(page, text);
  await expect(page.getByRole("status")).toContainText("Imported app.bundle.json as an unsaved change: 1 file changed.");
  await expect(column(page, "note")).toBeVisible();
});

test("an import is one unsaved change that Undo takes back and Save writes", async ({ page }) => {
  await openData(page);
  await addColumn(page, "mine");
  const text = bundle({ [entry]: withColumn("theirs"), "help.uidl.json": help });
  await importFile(page, text);
  await expect(page.getByRole("status")).toContainText("1 file changed, 1 file added.");
  await expect(column(page, "theirs")).toBeVisible();
  await expect(column(page, "mine")).toHaveCount(0);
  await expect(pending(page, "2 unsaved changes")).toBeVisible();
  expect(await readdir(root)).toEqual([entry]);

  // The draft under the import is not lost.
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(column(page, "mine")).toBeVisible();
  await expect(column(page, "theirs")).toHaveCount(0);

  // The same file can be chosen twice in a row.
  await importFile(page, text);
  await expect(column(page, "theirs")).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("to disk.");
  expect(JSON.parse(await readFile(join(root, entry), "utf8")).entities.Request.fields).toMatchObject({ theirs: "string" });
  expect(await readFile(join(root, "help.uidl.json"), "utf8")).toBe(help);
});

test("keeps the files that the bundle does not hold", async ({ page }) => {
  await writeFile(join(root, "help.uidl.json"), help);
  await openData(page);
  await importFile(page, bundle({ [entry]: withColumn("theirs") }));
  await expect(page.getByRole("status")).toContainText("1 file that is not in the bundle stays as it is.");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("status")).toContainText(`Saved ${entry} to disk.`);
  expect(await readFile(join(root, "help.uidl.json"), "utf8")).toBe(help);
});

test("says why a file cannot be imported, and changes nothing", async ({ page }) => {
  await writeFile(join(root, "theme.kerangka.yaml"), "app: synthetic\n");
  await openData(page);
  const refusals: Array<[string, string]> = [
    ["not json", "This file is not a bundle that Studio exported."],
    [model, "This file is not a bundle that Studio exported."],
    [bundle({ "other.kerangka.json": model }, "other.kerangka.json"), `The model file in this bundle is other.kerangka.json, and the open one is ${entry}.`],
    [bundle({ [entry]: model, "theme.kerangka.yaml": "app: other\n" }), "theme.kerangka.yaml is YAML, which Studio does not change."],
    [bundle({ [entry]: model, "start.journey.json": "{}" }), "start.journey.json is not in this project, and Studio can add page files only."],
    [bundle({ [entry]: model, "broken.uidl.json": "{}" }), "broken.uidl.json is not a UIDL document the runtime can render."],
    [" ".repeat(4 * 1024 * 1024 + 1), "The file is larger than 4 MiB, the most Studio imports."],
  ];
  for (const [text, reason] of refusals) {
    await importFile(page, text);
    const notice = page.getByRole("alert").filter({ hasText: "Nothing was imported." });
    await expect(notice).toContainText(reason);
    await notice.getByRole("button", { name: "Dismiss" }).click();
  }
  await expect(pending(page, "Saved")).toBeVisible();
  await expect(page.getByRole("button", { name: "Undo" })).toBeDisabled();

  await importFile(page, bundle({ [entry]: model }));
  await expect(page.getByRole("status")).toContainText("app.bundle.json matches what is open. Nothing was imported.");
  await expect(pending(page, "Saved")).toBeVisible();
});

test("offers Reload when the file changed on disk before the import", async ({ page }) => {
  await openData(page);
  await writeFile(join(root, entry), withColumn("external"));
  await importFile(page, bundle({ [entry]: withColumn("theirs") }));
  const notice = page.getByRole("alert").filter({ hasText: "The file changed on disk since it was opened." });
  await notice.getByRole("button", { name: "Reload", exact: true }).click();
  await expect(column(page, "external")).toBeVisible();
});

test("a read-only session imports a draft it cannot save", async ({ page }) => {
  await openData(page, readOnly);
  await importFile(page, bundle({ [entry]: withColumn("theirs") }));
  await expect(column(page, "theirs")).toBeVisible();
  await expect(pending(page, "1 unsaved change")).toBeVisible();
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  expect(await readFile(join(root, entry), "utf8")).toBe(model);
});
