import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { git } from "../support/git-fixture.ts";
import { Given, Then, When } from "./fixtures.ts";
import { projectsRoot, runDir } from "../support/paths.ts";

const COMMIT_ITEMS = { "Undo Commit": "commit-undo", "Revert Commit": "commit-revert", "Cherry-Pick": "commit-cherry-pick", "Reset Current Branch to Here…": "commit-reset" } as const;
const item = (page: import("@playwright/test").Page, name: string) => page.getByTestId(COMMIT_ITEMS[name as keyof typeof COMMIT_ITEMS]);

Given("the scratch project's main has the local commit {string} that adds {string}", async ({ project }, subject: string, file: string) => {
  appendFileSync(join(project.path, ".git", "info", "exclude"), ".claude/\n");
  writeFileSync(join(project.path, file), "work\n");
  git(project.path, "add", file);
  git(project.path, "commit", "-q", "-m", subject);
});

When("I open the commit menu on the row {string}", async ({ page }, subject: string) => {
  await page.getByTestId("graph-panel").getByTestId("commit-row").filter({ hasText: subject }).first().locator("span.truncate").last().click({ button: "right" });
  const menu = page.getByTestId("branch-menu");
  await expect(menu).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("commit-menu-head")).toBeVisible();
  await expect(page.getByTestId("commit-revert")).toBeVisible({ timeout: 30_000 });
});

When("I pick {string} in the commit menu", async ({ page }, name: string) => {
  await item(page, name).click();
});

Then("the last commit of the project is {string}", async ({ project }, subject: string) => {
  await expect.poll(() => git(project.path, "log", "-1", "--format=%s"), { timeout: 30_000 }).toBe(subject);
});

When("I press {string} in the branch popup", async ({ page }, key: string) => {
  // A pointer left over a row re-opens that row's actions pane after Escape closes it; keep the keys the only input.
  await page.mouse.move(0, 0);
  await page.keyboard.press(key);
});

const menu = (page: Page) => page.getByTestId("branch-menu");

// A closing menu stays in the DOM during its exit animation: wait for it before the next menu opens.
Then("the branch menu is closed", async ({ page }) => {
  await expect(menu(page)).toHaveCount(0);
});

const graph = (page: Page) => page.getByTestId("graph-panel");

Then("the Graph result line says {string}", async ({ page }, text: string) => {
  await expect(graph(page).locator('[data-testid="graph-remote-result"] [role=status]')).toContainText(text, { timeout: 60_000 });
});

const origin = (name: string) => join(projectsRoot(runDir()), `${name}-origins`, "origin.git");
const BRANCH_ITEMS = { Push: "branch-push", "Force push…": "branch-force-push", Pull: "branch-pull" } as const;
const DIALOGS = { push: "git-push", "force push": "git-force-push", pull: "git-pull" } as const;
const dlg = (page: Page, name: string) => page.getByTestId(`${DIALOGS[name as keyof typeof DIALOGS]}-dialog`);
const id = (name: string) => DIALOGS[name as keyof typeof DIALOGS];

Given("the scratch project's main has the local commit {string}", async ({ project }, s: string) => {
  git(project.path, "commit", "--allow-empty", "-m", s);
});

Given("the origin's main has the commit {string} and the project fetched it", async ({ project }, s: string) => {
  const seed = `${origin(project.name)}.seed`;
  git(seed, "checkout", "main");
  git(seed, "commit", "--allow-empty", "-m", s);
  git(seed, "push", "origin", "main");
  git(project.path, "fetch", "origin");
});

When("I choose {string} in the Graph branch filter", async ({ page }, name: string) => {
  await graph(page).getByTestId("graph-filter-branch").click();
  await page.getByRole("option", { name, exact: true }).click();
});

When("I open the branch menu on the chip {string}", async ({ page }, ref: string) => {
  await graph(page).locator(`[data-testid="commit-ref"][data-ref="${ref}"]`).first().click({ button: "right" });
  const menu = page.getByTestId("branch-menu");
  await expect(menu).toBeVisible({ timeout: 30_000 });
  await expect(menu.getByText("Loading…")).toHaveCount(0, { timeout: 30_000 });
});

When("I pick {string} in the branch menu", async ({ page }, item: string) => {
  await page.getByTestId(BRANCH_ITEMS[item as keyof typeof BRANCH_ITEMS]).click();
});

Then("the {string} dialog shows the command {string}", async ({ page }, name: string, text: string) => {
  await expect(dlg(page, name).getByTestId("git-command")).toContainText(text, { timeout: 30_000 });
});

When("I confirm the {string} dialog", async ({ page }, name: string) => {
  await page.getByTestId(`${id(name)}-confirm`).click();
});

Then("the origin's main is the project's main", async ({ project }) => {
  await expect.poll(() => git(origin(project.name), "rev-parse", "main") === git(project.path, "rev-parse", "main"), { timeout: 60_000 }).toBe(true);
});

When("I open the branch menu on the commit row {string}", async ({ page }, subject: string) => {
  await page.getByTestId("graph-panel").getByTestId("commit-row").filter({ hasText: subject }).first().getByText(subject).click({ button: "right" });
  const menu = page.getByTestId("branch-menu");
  await expect(menu).toBeVisible({ timeout: 30_000 });
  await expect(menu.getByText("Loading…")).toHaveCount(0, { timeout: 30_000 });
});

When("I create the branch {string} from the branch menu", async ({ page }, name: string) => {
  await page.getByTestId("branch-new").click();
  await expect(page.getByTestId("git-new-branch-checkout")).toBeChecked();
  await page.getByTestId("git-new-branch-name").fill(name);
  await page.getByTestId("git-new-branch-confirm").click();
});

Then("the project is on the branch {string}", async ({ project }, branch: string) => {
  await expect.poll(() => git(project.path, "symbolic-ref", "--short", "HEAD"), { timeout: 30_000 }).toBe(branch);
});

Then("the project branch {string} is at the commit {string}", async ({ project }, branch: string, subject: string) => {
  expect(git(project.path, "log", "-1", "--format=%s", branch)).toBe(subject);
});

When("I select the commit row {string}", async ({ page }, subject: string) => {
  await page.getByTestId("graph-panel").getByTestId("commit-row").filter({ hasText: subject }).first().getByText(subject).click();
  await expect(page.getByTestId("commit-details")).toContainText(subject, { timeout: 30_000 });
});

When("I open the branch menu on the chip {string} in the commit details", async ({ page }, ref: string) => {
  await page.getByTestId("commit-details").locator(`[data-testid="commit-ref"][data-ref="${ref}"]`).first().click({ button: "right" });
  const menu = page.getByTestId("branch-menu");
  await expect(menu).toBeVisible({ timeout: 30_000 });
  await expect(menu.getByText("Loading…")).toHaveCount(0, { timeout: 30_000 });
});

Then("the branch menu offers a new branch from {string}", async ({ page }, branch: string) => {
  await expect(page.getByTestId("branch-new")).toHaveText(`New branch from ${branch}…`);
});

Then("the Graph shows the commit {string}", async ({ page }, subject: string) => {
  await expect(page.getByTestId("commit-row").filter({ hasText: subject }).first()).toBeVisible({ timeout: 30_000 });
});

When("I click Refresh in the Graph", async ({ page }) => {
  await page.getByTestId("graph-panel").getByRole("button", { name: "Refresh" }).click();
});

When("I press {string}", async ({ page }, key: string) => {
  await page.keyboard.press(key);
});

Then("the scrollWidth of the page is {int}", async ({ page }, w: number) => {
  const m = await page.evaluate(() => ({ root: document.documentElement.scrollWidth, body: document.body.scrollWidth }));
  expect(m.root).toBe(w);
  expect(m.body).toBeLessThanOrEqual(w);
});

const side = (page: import("@playwright/test").Page) => page.getByTestId("side-panel");
/** Desktop: a tab of the side panel. Phone: the Panes tab list. By the pane id, not the tab text: language.feature opens it in Vietnamese. */
async function openPane(page: import("@playwright/test").Page, pane: string): Promise<void> {
  const desktopTab = side(page).getByTestId(`pane-${pane}`);
  const phoneTab = page.locator(`[role="tablist"] [data-testid="pane-${pane}"]:visible`).first();
  // After a reload the panel renders late: wait for either before choosing.
  await desktopTab.or(phoneTab).first().waitFor({ timeout: 15_000 });
  if (await desktopTab.isVisible()) return void (await desktopTab.click());
  await phoneTab.click();
}

When("I open the Changes tab of the side panel", async ({ page }) => {
  await openPane(page, "changes");
  await expect(page.getByTestId("changes-panel")).toBeVisible();
});

When("I choose the {string} diff mode", async ({ page }, mode: string) => {
  await page.getByTestId("diff-mode").click();
  await page.getByRole("option", { name: mode }).click();
  await expect(page.getByTestId("diff-mode")).toContainText(mode);
});

When("I open the Graph tab of the side panel", async ({ page }) => {
  await openPane(page, "graph");
  await expect(page.getByTestId("graph-panel")).toBeVisible();
});
