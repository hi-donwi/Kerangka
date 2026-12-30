import { expect, type Locator, type Page } from "@playwright/test";
import { expectedPresetIds } from "../../test/logic-preset-ids.js";

export async function checkPresetCatalog(page: Page, resultCount: Locator, search: Locator) {
  await page.getByRole("button", { name: /Logic presets/ }).click();
  await expect(page).toHaveURL(/\?sample=approval&catalog=presets$/);
  await expect(page.getByRole("heading", { name: "Logic preset catalog" })).toBeVisible();
  const count = expectedPresetIds.length;
  await expect(resultCount).toHaveText(`${count} of ${count} logic presets`);
  await expect(page.locator('[aria-live="polite"]')).toHaveCount(1);
  await expect(page.getByRole("article")).toHaveCount(count);
  await expect(page.locator(".preset-preview")).toHaveCount(count);
  await expect(page.getByRole("article").getByRole("heading")).toHaveText(expectedPresetIds);
  await expect(page.getByRole("heading", { name: "std:approval", exact: true })).toBeVisible();
  await expect(page.getByText("Presentation recipes and widgets remain owned by UIDL Runtime.")).toBeVisible();
  await search.fill("approval");
  await expect(page.getByRole("article")).toHaveCount(1);
  await expect(page.getByRole("heading", { name: "std:approval", exact: true })).toBeVisible();
  await expect(page.locator(".preset-preview")).toContainText('"use": "std:approval"');
  for (const id of ["erp-core:salesOrderLine", "agent-missions:missionStep"]) {
    await search.fill(id);
    await expect(resultCount).toHaveText(`1 of ${count} logic presets`);
    await expect(page.getByRole("article")).toHaveCount(1);
    await expect(page.getByRole("heading", { name: id, exact: true })).toBeVisible();
    await expect(page.locator(".preset-preview")).toContainText(`"use": "${id}"`);
  }
}
