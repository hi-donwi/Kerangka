import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startStudio, type StudioHost } from "../../../packages/studio-server/dist/index.js";

// The Automations canvas on a read-only host: schedules, timers, operations, events,
// policies, and connectors drawn from the model source. Nothing is run or written.
let root: string;
let host: StudioHost;
let model: string;

test.beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "kerangka-studio-automations-"));
  model = await readFile(new URL("../../../packages/cli/test/fixtures/studio/automations.kerangka.json", import.meta.url), "utf8");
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

const tab = (page: Page, name: string) => page.getByRole("navigation", { name: "Canvases" }).getByRole("button", { name });
const chip = (page: Page, name: string) => page.getByRole("list", { name: "Automation items" }).getByRole("button", { name, exact: true });

async function openAutomations(page: Page) {
  await page.goto(host.url);
  await expect(page.getByText("READ-ONLY", { exact: true })).toBeVisible();
  await tab(page, "Automations").click();
  await expect(tab(page, "Automations")).toHaveAttribute("aria-pressed", "true");
}

test("draws what starts each operation and what it leads to", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await openAutomations(page);
  const stats = page.locator(".canvas-stats");
  for (const text of ["2 events", "1 policy", "1 schedule", "1 timer", "1 connector"]) await expect(stats).toContainText(text);
  const canvas = page.getByTestId("automations-canvas");
  await expect(canvas.locator(".react-flow__node")).toHaveCount(10);
  await expect(canvas.locator(".react-flow__edge")).toHaveCount(7);
  await expect(page.locator(".canvas-warn")).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("automations.png") });

  const details = page.getByRole("complementary", { name: "Automations details" });
  await expect(details.getByRole("heading", { name: "Pick a card" })).toBeVisible();
  await chip(page, "Policy remindManager").click();
  await expect(details.getByRole("heading", { name: "remindManager" })).toBeVisible();
  await expect(details).toContainText("RequestSubmitted");
  await expect(details).toContainText("id, request, note");
  await expect(details.getByRole("region", { name: "Started by" })).toContainText("Event RequestSubmitted");

  await details.getByRole("region", { name: "Leads to" }).getByRole("button", { name: "Operation Reminder.create" }).click();
  await expect(details.getByRole("heading", { name: "Reminder.create" })).toBeVisible();
  const startedBy = details.getByRole("region", { name: "Started by" });
  await expect(startedBy).toContainText("Policy remindManager");
  await expect(startedBy).toContainText("Schedule weeklyDigest");

  await chip(page, "Timer Request.expire").click();
  await expect(details).toContainText("after P7D in submitted");

  await chip(page, "Event RequestApproved").click();
  await expect(details).toContainText("No policy in this model reacts to it.");

  await chip(page, "Operation Request.approve").click();
  await expect(details).toContainText("notifyRequester");
  await details.getByRole("button", { name: "Open in API flow" }).click();
  await expect(tab(page, "API flow")).toHaveAttribute("aria-pressed", "true");

  expect(await readFile(join(root, "app.kerangka.json"), "utf8")).toBe(model);
  expect(errors).toEqual([]);
});

test("warns when a schedule runs an operation the model does not have", async ({ page }) => {
  const changed = JSON.parse(model);
  changed.schedules.nightlySweep = { cron: "0 2 * * *", run: "Request.archive" };
  await writeFile(join(root, "app.kerangka.json"), JSON.stringify(changed, null, 2));
  await openAutomations(page);
  await expect(page.locator(".canvas-warn")).toContainText("1 card names something the model does not have.");
  await chip(page, "Operation Request.archive").click();
  const details = page.getByRole("complementary", { name: "Automations details" });
  await expect(details.locator(".callout-warn")).toContainText("Request.archive is not an operation of this model, so nothing runs.");
  await expect(details.getByRole("button", { name: "Open in API flow" })).toHaveCount(0);
});

test("explains the canvas when the model automates nothing", async ({ page }) => {
  await writeFile(
    join(root, "app.kerangka.json"),
    await readFile(new URL("../../../packages/cli/test/fixtures/studio/approval.kerangka.json", import.meta.url), "utf8"),
  );
  await openAutomations(page);
  await expect(page.getByText("Nothing runs on its own yet")).toBeVisible();
  await expect(page.getByRole("list", { name: "Automation items" })).toHaveCount(0);
});

test("keeps the Automations canvas usable at 320px without a horizontal scrollbar", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await openAutomations(page);
  await expect(page.getByTestId("automations-canvas").locator(".react-flow__node")).toHaveCount(10);
  await chip(page, "Policy remindManager").click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath("automations-320.png"), fullPage: true });
});
