import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startStudio, type StudioHost } from "../../../packages/studio-server/dist/index.js";

// The Frontend canvas preview: each screen drawn by the real renderer in a sandboxed frame
// with an opaque origin, no network, and no access to the console, as a chosen role sees it.
let root: string;
let host: StudioHost;
let model: string;
const help = () => ({
  version: "1.0",
  id: "help",
  name: "Synthetic Help",
  state: { record: { marker: "PRIVATE_RECORD_MARKER" } },
  dataSources: { records: [{ marker: "PRIVATE_RECORD_MARKER" }] },
  root: {
    id: "help-root",
    type: "Container",
    children: [
      { id: "help-text", type: "Text", props: { value: "Synthetic help" } },
      {
        id: "no-call",
        type: "Button",
        props: { label: "Do not call" },
        events: { onClick: [{ api: { url: "https://forbidden.invalid" } }] },
      },
    ],
  },
});

test.beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "kerangka-studio-preview-"));
  model = await readFile(new URL("../../../packages/cli/test/fixtures/studio/approval.kerangka.json", import.meta.url), "utf8");
  await writeFile(join(root, "app.kerangka.json"), model);
  host = await startStudio({ target: root, port: 0 });
});

test.beforeEach(async () => {
  await writeFile(join(root, "app.kerangka.json"), model);
  await writeFile(join(root, "help.uidl.json"), JSON.stringify(help()));
});

test.afterAll(async () => {
  await host?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

const tab = (page: Page, name: string) => page.getByRole("navigation", { name: "Canvases" }).getByRole("button", { name });

async function openPreview(page: Page, screen?: string) {
  await page.goto(host.url);
  await expect(page.getByText("READ-ONLY", { exact: true })).toBeVisible();
  await tab(page, "Frontend").click();
  if (screen) await page.getByRole("button", { name: `Screen ${screen}`, exact: true }).click();
  await page.getByRole("group", { name: "Frontend mode" }).getByRole("button", { name: "Preview" }).click();
}

test("draws generated screens with synthetic records and every control disabled", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await openPreview(page, "requests");
  await expect(page.frameLocator("iframe").getByText("Synthetic Request 1", { exact: true })).toBeVisible();
  await page.getByLabel("Screen", { exact: true }).selectOption("request");
  const form = page.frameLocator("iframe");
  await expect(form.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await expect(form.getByRole("textbox", { name: /^Title\b/ })).toHaveValue("Synthetic Request 1");
  await expect(form.getByRole("textbox", { name: /^Title\b/ })).toBeDisabled();
  // The details follow the screen the preview shows.
  await expect(page.getByRole("complementary", { name: "Frontend details" }).getByRole("heading", { name: "request", exact: true })).toBeVisible();
  expect(await readFile(join(root, "app.kerangka.json"), "utf8")).toBe(model);
  expect(errors).toEqual([]);
});

test("fetches a canvas and the preview only when they are opened", async ({ page }) => {
  // The console's own scripts, not the ones the preview frame asks for.
  const scripts: string[] = [];
  page.on("request", (request) => {
    if (request.resourceType() === "script" && request.frame() === page.mainFrame()) scripts.push(new URL(request.url()).pathname);
  });
  const fetched = (name: string) => scripts.some((path) => path.includes(`/assets/${name}-`));
  await page.goto(host.url);
  await expect(page.getByTestId("map-canvas")).toBeVisible();
  expect(fetched("MapView")).toBe(true);
  for (const later of ["DataView", "ApiView", "FrontendView", "AutomationsView", "PreviewFrame"]) expect(fetched(later), later).toBe(false);

  await tab(page, "Frontend").click();
  await expect(page.getByRole("group", { name: "Frontend mode" })).toBeVisible();
  expect(fetched("FrontendView")).toBe(true);
  expect(fetched("PreviewFrame")).toBe(false);

  await page.getByRole("group", { name: "Frontend mode" }).getByRole("button", { name: "Preview" }).click();
  await expect(page.locator("iframe")).toBeVisible();
  expect(fetched("PreviewFrame")).toBe(true);
});

test("isolates the renderer, refuses egress and forged messages, and reloads the frame", async ({ page }) => {
  const requests: string[] = [];
  const sink = createServer((request, response) => {
    requests.push(request.url ?? "");
    response.end("unexpected");
  });
  await new Promise<void>((resolve) => sink.listen(0, "127.0.0.1", resolve));
  const address = sink.address();
  if (!address || typeof address === "string") throw new Error("No synthetic sink address");
  try {
    await openPreview(page, "help.uidl.json");
    const content = page.frameLocator("iframe");
    await expect(content.getByText("Synthetic help", { exact: true })).toBeVisible();
    await expect(content.getByRole("button", { name: "Do not call" })).toBeDisabled();
    const child = page.frames().find((frame) => frame.url().includes("/preview.html"))!;
    expect(child.url()).not.toContain(host.token);
    expect(await child.evaluate(() => self.origin)).toBe("null");
    expect(
      await child.evaluate(() => {
        try {
          return Boolean(window.parent.document.body);
        } catch {
          return false;
        }
      }),
    ).toBe(false);
    expect(await child.locator("body").innerText()).not.toContain("PRIVATE_RECORD_MARKER");
    expect(
      await child.evaluate(async (url) => {
        try {
          await fetch(url);
          return "sent";
        } catch {
          return "blocked";
        }
      }, `http://127.0.0.1:${address.port}/leak`),
    ).toBe("blocked");
    // A height message from the console's own window is not the frame's, so it is ignored.
    const frame = page.locator("iframe");
    const previous = await frame.getAttribute("height");
    await page.evaluate(() => {
      const channel = new URL(document.querySelector("iframe")!.src).hash.slice("#channel=".length);
      window.postMessage({ type: "studio.preview.height", channel, height: 9999 }, location.origin);
    });
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(await frame.getAttribute("height")).not.toBe("9999");
    expect(previous).toBeTruthy();
    await page.getByRole("button", { name: "Reload preview" }).click();
    await expect(page.frameLocator("iframe").getByText("Synthetic help", { exact: true })).toBeVisible();
    expect(requests).toEqual([]);
    expect(await readFile(join(root, "app.kerangka.json"), "utf8")).toBe(model);
  } finally {
    await new Promise<void>((resolve) => {
      sink.close(() => resolve());
      sink.closeAllConnections();
    });
  }
});

test("selects a node in the isolated preview and marks it for the author", async ({ page }) => {
  await openPreview(page, "help.uidl.json");
  const content = page.frameLocator("iframe");
  await expect(content.getByText("Synthetic help", { exact: true })).toBeVisible();
  await expect(page.getByTestId("preview-selection")).toHaveText("Select a node in the preview to inspect it.");
  // A click inside the opaque frame travels over the channel, and the console answers by
  // marking the node inside the frame.
  await content.locator("[data-node-id='help-text']").first().click();
  await expect(page.getByTestId("preview-selection")).toHaveText("Selected node: help-text");
  const child = page.frames().find((frame) => frame.url().includes("/preview.html"))!;
  await expect(child.locator("[data-node-id='help-text'][data-studio-selected='true']")).toHaveCount(1);
});

test("keeps a network-bearing document source-only", async ({ page }) => {
  await writeFile(
    join(root, "help.uidl.json"),
    JSON.stringify({ ...help(), root: { id: "image", type: "Image", props: { src: "https://forbidden.invalid/leak" } } }),
  );
  await openPreview(page, "help.uidl.json");
  await expect(page.getByRole("alert")).toContainText("Preview is source-only");
  await expect(page.locator("iframe")).toHaveCount(0);
});

test("draws the navigation each role is shown, and warns where the host refuses the screen", async ({ page }) => {
  const filtered = JSON.parse(model);
  filtered.views.summary = { dashboard: [{ kpi: "Requests", count: "Request" }] };
  filtered.navigation = ["requests", { view: "summary", roles: ["manager"] }];
  await writeFile(join(root, "app.kerangka.json"), JSON.stringify(filtered, null, 2));
  await openPreview(page, "requests");
  const content = () => page.frameLocator("iframe");
  const viewer = page.getByLabel("Preview as", { exact: true });
  await expect(content().getByText("Synthetic Request 1", { exact: true })).toBeVisible();
  await expect(content().getByText("Summary", { exact: true })).toBeVisible();

  await viewer.selectOption("employee");
  await expect(content().getByText("Synthetic Request 1", { exact: true })).toBeVisible();
  await expect(content().getByText("Summary", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Navigation is drawn as employee sees it.", { exact: false })).toBeVisible();

  await viewer.selectOption("manager");
  await expect(content().getByText("Summary", { exact: true })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("preview-manager.png") });

  // The navigation filter hides links; access is the host's, and the preview says so.
  await page.getByLabel("Screen", { exact: true }).selectOption("request");
  await expect(page.locator(".preview-notes")).toContainText("The host refuses this screen to manager");
  await viewer.selectOption("employee");
  await expect(page.locator(".preview-notes")).not.toContainText("refuses");
});

test("keeps the preview usable at 320px without a horizontal scrollbar", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await openPreview(page, "requests");
  await expect(page.frameLocator("iframe").getByText("Synthetic Request 1", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath("preview-320.png"), fullPage: true });
});
