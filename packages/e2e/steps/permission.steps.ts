import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { TOOL_STATUS, TURN_MS, toolCard } from "../support/ui.ts";
import { Then, When } from "./fixtures.ts";

When("I allow the permission request", async ({ page }) => {
  await page.getByTestId("permission-panel").getByRole("button", { name: "Allow once" }).click({ timeout: TURN_MS });
});

When("I deny the permission request", async ({ page }) => {
  await page.getByTestId("permission-panel").getByRole("button", { name: "Deny" }).click({ timeout: TURN_MS });
});

Then("I see a permission request", async ({ page }) => {
  await expect(page.getByTestId("permission-panel")).toBeVisible({ timeout: TURN_MS });
});

Then("the permission request is gone", async ({ page }) => {
  await expect(page.getByTestId("permission-panel")).toBeHidden();
});

Then("the {string} tool call is {word}", async ({ page }, text: string, outcome: string) => {
  const status = TOOL_STATUS[outcome];
  if (!status) throw new Error(`unknown tool call outcome "${outcome}"; use one of ${Object.keys(TOOL_STATUS).join(", ")}`);
  await expect(toolCard(page, text)).toHaveAttribute("data-status", status, { timeout: TURN_MS });
});


Then("the file {string} exists in the project", async ({ project }, name: string) => {
  await expect.poll(() => existsSync(join(project.path, name)), { timeout: 15_000 }).toBe(true);
});

Then("the file {string} does not exist in the project", async ({ project }, name: string) => {
  expect(existsSync(join(project.path, name))).toBe(false);
});

// Allow and retry (GH-711). Structure only: testids, the command and the card status, never reply wording.
const bashCards = (page: Page) => page.getByTestId("tool-card").filter({ hasText: /^Bash/ });

Then("the Bash tool card shows the auto mode denial {string}", async ({ page }, text: string) => {
  await expect(page.getByTestId("auto-mode-denial").first()).toContainText(text, { timeout: TURN_MS });
});

Then("a user message contains {string}", async ({ page }, text: string) => {
  await expect(page.getByTestId("user-message").filter({ hasText: text }).first()).toBeVisible({ timeout: TURN_MS });
});

Then("{int} Bash tool cards exist and the last one is done", async ({ page }, n: number) => {
  await expect(bashCards(page)).toHaveCount(n, { timeout: TURN_MS });
  await expect(bashCards(page).last()).toHaveAttribute("data-status", "done", { timeout: TURN_MS });
});

// Always allow (GH-756). Structure only: testids, rule text and the card state, never reply wording.
When("I click Always allow", async ({ page }) => {
  await page.getByTestId("always-allow").first().click();
});

Then("the Always allow panel shows the rule {string}", async ({ page }, rule: string) => {
  await expect(page.getByTestId("always-allow-rule").first()).toHaveText(rule);
});

When("I pick the {string} scope in the Always allow panel", async ({ page }, scope: string) => {
  await page.getByTestId(`always-allow-${scope}`).first().click();
});

Then("the Always allow label shows {string}", async ({ page }, text: string) => {
  await expect(page.getByTestId("always-allowed").first()).toHaveText(text, { timeout: TURN_MS });
  await expect(page.getByTestId("always-allowed").first()).toBeDisabled();
});

Then("the Always allow scope buttons are at least 44px high", async ({ page }) => {
  for (const id of ["always-allow-session", "always-allow-local", "always-allow-cancel"]) {
    const box = await page.getByTestId(id).first().boundingBox();
    expect(box?.height ?? 0, id).toBeGreaterThanOrEqual(44);
  }
});

Then("the Always allow hint names a file ending {string}", async ({ page }, tail: string) => {
  await expect(page.getByTestId("always-allow-local-hint").first()).toHaveText(new RegExp(`^This project saves to /.*${tail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`), { timeout: TURN_MS });
});
