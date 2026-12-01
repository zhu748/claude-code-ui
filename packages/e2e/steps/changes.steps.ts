import { appendFileSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { git } from "../support/git-fixture.ts";
import { Given, Then, When } from "./fixtures.ts";

const panel = (page: import("@playwright/test").Page) => page.getByTestId("changes-panel");

Given("the scratch project has the new files {string}", async ({ project }, names: string) => {
  appendFileSync(join(project.path, ".git", "info", "exclude"), ".claude/\n");
  for (const f of names.split(", ")) writeFileSync(join(project.path, f), `${f}\n`);
});

When("I check the file {string} in the Changes tab", async ({ page }, name: string) => {
  await panel(page).locator(`[data-testid="commit-check"][data-path$="${name}"]`).check();
});

When("I type the commit message {string}", async ({ page }, text: string) => {
  await page.getByTestId("commit-message").fill(text);
});

When("I click {string} in the commit box", async ({ page }, name: string) => {
  await page.getByTestId(name === "Rollback" ? "rollback-button" : name === "Commit and Push" ? "commit-and-push" : "commit-button").click();
});

Then("the Changes result line says {string}", async ({ page }, text: string) => {
  await expect(page.getByTestId("changes-op-result")).toContainText(text, { timeout: 60_000 });
});

Then("the Changes list still has the file {string}", async ({ page }, name: string) => {
  await expect(panel(page).locator(`[data-testid="commit-check"][data-path$="${name}"]`)).toBeVisible({ timeout: 30_000 });
});

Then("the Changes list no longer has the file {string}", async ({ page }, name: string) => {
  await expect(panel(page).locator(`[data-testid="commit-check"][data-path$="${name}"]`)).toHaveCount(0, { timeout: 30_000 });
});

Then("the last commit of the project holds only {string}", async ({ project }, name: string) => {
  expect(git(project.path, "show", "--name-only", "--format=", "HEAD").split("\n")).toEqual([name]);
});

Then("the commit box and its buttons are inside the viewport", async ({ page }) => {
  const vw = page.viewportSize()!.width;
  for (const id of ["commit-message", "commit-and-push", "commit-button"]) {
    const b = await page.getByTestId(id).boundingBox();
    expect(b, id).not.toBeNull();
    expect(b!.x).toBeGreaterThanOrEqual(0);
    expect(b!.x + b!.width).toBeLessThanOrEqual(vw + 0.5);
  }
});

const generate = (page: import("@playwright/test").Page) => page.getByTestId("commit-generate");

Then("the Generate button is inside the viewport and 44 px high", async ({ page }) => {
  const b = await generate(page).boundingBox();
  expect(b).not.toBeNull();
  expect(b!.x).toBeGreaterThanOrEqual(0);
  expect(b!.x + b!.width).toBeLessThanOrEqual(page.viewportSize()!.width + 0.5);
  expect(b!.height).toBeGreaterThanOrEqual(44);
});

const dialog = (page: Page) => page.getByTestId("rollback-dialog");
const hunks = (page: Page) => panel(page).getByTestId("hunk-rollback");

Given("the scratch project has the edited file {string} and the new file {string}", async ({ project }, edited: string, added: string) => {
  writeFileSync(join(project.path, edited), "# Fixture\nedited\n");
  writeFileSync(join(project.path, added), "new\n");
});

When("I choose {string} in the menu of the Changes row {string}", async ({ page }, item: string, name: string) => {
  await panel(page).locator("li").filter({ has: page.locator(`[data-testid="commit-check"][data-path$="${name}"]`) }).first().click({ button: "right" });
  await page.getByRole("menuitem", { name: item, exact: true }).click();
});

When("I open the diff of {string} in the Changes tab", async ({ page }, name: string) => {
  await panel(page).locator("li").filter({ has: page.locator(`[data-testid="commit-check"][data-path$="${name}"]`) }).first().getByRole("button").first().click();
  await expect(hunks(page).first()).toBeVisible({ timeout: 30_000 });
});

Then("the Rollback dialog lists {string}", async ({ page }, names: string) => {
  const want = names.split(", ");
  await expect(dialog(page)).toBeVisible();
  const rows = page.getByTestId("rollback-file");
  await expect(rows).toHaveCount(want.length, { timeout: 30_000 });
  for (let i = 0; i < want.length; i++) await expect(rows.nth(i)).toContainText(want[i]!);
});

When("I confirm the Rollback dialog", async ({ page }) => {
  await page.getByTestId("rollback-confirm").click();
  await expect(dialog(page)).toBeHidden();
});

Then("the project file {string} holds {string}", async ({ project }, name: string, text: string) => {
  expect(readFileSync(join(project.path, name), "utf8")).toBe(text.replaceAll("\\n", "\n"));
});

Then("the project file {string} exists", async ({ project }, name: string) => {
  expect(existsSync(join(project.path, name))).toBe(true);
});

When("the project file {string} is overwritten with {string}", async ({ project }, name: string, text: string) => {
  writeFileSync(join(project.path, name), text.replaceAll("\\n", "\n"));
});
