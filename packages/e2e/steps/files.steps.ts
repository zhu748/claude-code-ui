import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";
import { Given, Then, When } from "./fixtures.ts";
import { endsWithPath, cssStr } from "../support/css.ts";
import { git, initRepo } from "../support/git-fixture.ts";

const tab = (page: Page, name: string): Locator => page.locator('[data-testid="tab"][data-tab-id^="file:"]').filter({ hasText: name });
const strip = (page: Page, name: string): Locator => tab(page, name).locator('[role="tab"]');
const body = (page: Page, name: string): Locator => page.locator(`[data-pane-tab-body^="file:"]${endsWithPath("data-pane-tab-body", name)}`);
const row = (page: Page, rel: string): Locator => page.locator(`[data-testid="tree-entry"]${endsWithPath("data-path", rel)}`).first();

Given("the scratch project has the file {string} with the text {string}", async ({ project }, rel: string, text: string) => {
  const file = join(project.path, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
});

When("I choose {string} in the tree menu of {string}", async ({ page }, label: string, rel: string) => {
  await row(page, rel).click({ button: "right" });
  await page.getByRole("menuitem", { name: label, exact: true }).click();
});

When("I type {string} at the start of the file tab {string}", async ({ page }, text: string, name: string) => {
  const editor = body(page, name).locator(".cm-content");
  await editor.click();
  await page.keyboard.press("ControlOrMeta+Home");
  await page.keyboard.type(text);
});

When("I Quick open {string} with Alt+Enter", async ({ page }, rel: string) => {
  await page.keyboard.press("ControlOrMeta+p");
  const input = page.getByTestId("quick-open-input");
  await expect(input).toBeVisible();
  await input.fill(rel);
  await expect(page.locator(`[role="option"][data-path="${rel}"]`)).toBeVisible({ timeout: 30_000 });
  await page.locator(`[role="option"][data-path="${rel}"]`).hover();
  await input.press("Alt+Enter");
  await expect(page.getByTestId("quick-open")).toHaveCount(0);
});

When("I close the file tab {string} and {word} the question", async ({ page }, name: string, answer: string) => {
  page.once("dialog", (d) => (answer === "accept" ? d.accept() : d.dismiss()));
  await tab(page, name).getByTestId("tab-close").click({ force: true });
});

Then("the file tab {string} opens right of its session tab with the editor focused", async ({ page }, name: string) => {
  await expect(tab(page, name)).toHaveCount(1);
  await expect(strip(page, name)).toHaveAttribute("aria-selected", "true");
  const ids = await page.locator('[data-testid="tab-strip"] [data-testid="tab"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-tab-id") ?? ""));
  const at = ids.findIndex((i) => i.startsWith("file:") && (i.endsWith(`/${name}`) || i.endsWith(`\\${name}`)));
  expect(at).toBeGreaterThan(0);
  expect(ids[at - 1]).toBe(ids[at]!.split(":")[1]);
  await expect(body(page, name).locator(".cm-content")).toBeFocused();
});

Then("the Files editor tabs do not list {string}", async ({ page }, name: string) => {
  await expect(page.getByTestId("files-panel").getByTestId("editor-tab").filter({ hasText: name })).toHaveCount(0);
});

Then("the file tab {string} shows the text {string}", async ({ page }, name: string, text: string) => {
  await expect(body(page, name).locator(".cm-content")).toHaveText(text, { timeout: 30_000 });
});

Then("there is one file tab {string}", async ({ page }, name: string) => {
  await expect(tab(page, name)).toHaveCount(1);
});

Then("there is no file tab {string}", async ({ page }, name: string) => {
  await expect(tab(page, name)).toHaveCount(0);
});

Then("the tab switcher lists the file row {string}", async ({ page }, name: string) => {
  await expect(page.getByRole("option").filter({ hasText: name })).toHaveCount(1);
});

Then("the page is exactly 390px wide", async ({ page }) => {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

const files = (page: Page): Locator => page.getByTestId("files-panel");

Then("the Files editor shows the line {string}", async ({ page }, text: string) => {
  await expect(files(page).getByText(text)).toBeVisible();
});

const side = (page: Page) => page.getByTestId("side-panel");
const entry = (page: Page, rel: string): Locator => page.locator(`[data-testid="tree-entry"]${endsWithPath("data-path", rel)}`).first();

/** Desktop: a tab of the side panel. Phone: the Panes tab list. */
async function openPane(page: Page, name: RegExp): Promise<void> {
  const desktopTab = side(page).getByRole("tab", { name });
  const phoneTab = page.getByRole("tablist", { name: "Panes" }).getByRole("tab", { name });
  // After a reload the panel renders late: wait for either before choosing.
  await desktopTab.or(phoneTab).first().waitFor({ timeout: 15_000 });
  if (await desktopTab.isVisible()) return void (await desktopTab.click());
  await page.getByRole("tablist", { name: "Panes" }).getByRole("tab", { name }).click();
}

When("I open the Files tab of the side panel", async ({ page }) => {
  await openPane(page, /^files/i);
  await expect(page.getByTestId("files-panel")).toBeVisible();
  // Narrow layouts keep the tree in a drawer.
  if (!(await page.getByTestId("file-tree").isVisible())) await page.getByTestId("toggle-tree").click();
  await expect(page.getByTestId("file-tree")).toBeVisible();
  await expect(page.getByTestId("tree-entry").first()).toBeVisible({ timeout: 30_000 });
});

When("I expand the tree folder {string}", async ({ page }, rel: string) => {
  const parts = rel.split("/");
  for (let i = 1; i <= parts.length; i++) {
    const row = entry(page, parts.slice(0, i).join("/"));
    await expect(row).toBeVisible({ timeout: 30_000 });
    if ((await row.getAttribute("aria-expanded")) === "false") await row.click();
    await expect(row).toHaveAttribute("aria-expanded", "true");
  }
});

const panel = (page: Page): Locator => page.getByTestId("find-in-files");
const query = (page: Page): Locator => page.getByTestId("find-query");

Given("the scratch project has the search files", async ({ project }) => {
  const put = (rel: string, body: string | Buffer) => {
    mkdirSync(dirname(join(project.path, rel)), { recursive: true });
    writeFileSync(join(project.path, rel), body);
  };
  const lines = Array.from({ length: 15 }, (_, i) => `const l${i + 1} = ${i + 1};`);
  lines[9] = "const needle = foo1;";
  put("src/a.ts", lines.join("\n") + "\n");
  put("src/b.md", "needle in the notes\n");
  put("bin.dat", Buffer.from("\0needle\n"));
  put(".gitignore", "dist/\n");
  put("dist/out.js", "needle\n");
});

Given("the scratch project is a git repository", async ({ project }) => {
  initRepo(project.path);
  git(project.path, "add", ".gitignore", "src");
  git(project.path, "commit", "-m", "initial");
});

Then("the Find in files panel is open", async ({ page }) => {
  await expect(panel(page)).toBeVisible();
  await expect(query(page)).toBeFocused();
});

When("I search files for {string}", async ({ page }, text: string) => {
  await query(page).fill(text);
});

When("I turn on regular expressions in Find in files", async ({ page }) => {
  await page.getByTestId("find-regex").click();
  await expect(page.getByTestId("find-regex")).toHaveAttribute("aria-pressed", "true");
});

Then("Find in files does not list the file {string}", async ({ page }, path: string) => {
  await expect(page.locator(`[data-testid="find-file"][data-path="${cssStr(path)}"]`)).toHaveCount(0);
});

Then("Find in files lists only the files {string}", async ({ page }, paths: string) => {
  const want = paths.split(",");
  await expect(page.getByTestId("find-file")).toHaveCount(want.length, { timeout: 15_000 });
  for (const p of want) await expect(page.locator(`[data-testid="find-file"][data-path="${cssStr(p)}"]`)).toBeVisible();
});

Then("Find in files marks the hits and shows the lines around line {int} of {string}", async ({ page }, line: number, path: string) => {
  const match = page.locator(`[data-testid="find-match"][data-path="${cssStr(path)}"][data-line="${line}"]`);
  await expect(match).toBeVisible({ timeout: 15_000 });
  await expect(match.locator("mark").first()).toBeVisible();
  // Two context lines before and after: the gutter shows their numbers.
  const results = page.getByTestId("find-results");
  for (const n of [line - 2, line - 1, line + 1, line + 2]) await expect(results.getByText(String(n), { exact: true }).first()).toBeVisible();
});

Then("the Find in files panel is closed", async ({ page }) => {
  await expect(panel(page)).toHaveCount(0);
});

const match = (page: Page, path: string, line: number): Locator => page.locator(`[data-testid="find-match"][data-path="${cssStr(path)}"][data-line="${line}"]`);

Given("the scratch project has the replace files", async ({ project }) => {
  const put = (rel: string, body: string) => {
    mkdirSync(dirname(join(project.path, rel)), { recursive: true });
    writeFileSync(join(project.path, rel), body);
  };
  put("src/a.ts", "const x = user(1);\nconst y = user(2);\n");
  put("src/b.ts", "user(3)\r\nother\r\n");
  put("notes.md", "call user(4) here\n");
  initRepo(project.path);
  git(project.path, "add", "src", "notes.md");
  git(project.path, "commit", "-m", "initial");
});

When("I show the replace row in Find in files", async ({ page }) => {
  const toggle = page.getByTestId("find-replace-toggle");
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  await expect(page.getByTestId("find-replace")).toBeVisible();
});

When("I type the replacement {string} in Find in files", async ({ page }, text: string) => {
  await page.getByTestId("find-replace").fill(text);
});

Then("Find in files previews {int} new lines", async ({ page }, n: number) => {
  await expect(panel(page).getByTestId("find-after")).toHaveCount(n, { timeout: 15_000 });
});

Then("the preview of line {int} of {string} reads {string}", async ({ page }, line: number, path: string, text: string) => {
  await expect(match(page, path, line).getByTestId("find-after")).toHaveText(text, { timeout: 15_000 });
});

When("I uncheck the match on line {int} of {string} in Find in files", async ({ page }, line: number, path: string) => {
  await match(page, path, line).getByTestId("find-match-check").click();
  await expect(match(page, path, line)).toHaveAttribute("aria-checked", "false");
});

When("I click Replace all in Find in files", async ({ page }) => {
  const b = page.getByTestId("find-replace-all");
  await expect(b).toBeEnabled({ timeout: 15_000 });
  await b.click();
});

When("I click Undo in Find in files", async ({ page }) => {
  await page.getByTestId("find-undo").click();
});

Then("the Find in files summary says {string}", async ({ page }, text: string) => {
  await expect(page.getByTestId("find-summary")).toContainText(text, { timeout: 15_000 });
});

Then("the scratch file {string} is {string}", async ({ project }, rel: string, want: string) => {
  const text = readFileSync(join(project.path, rel), "utf8");
  expect(text).toBe(want.replace(/\\r/g, "\r").replace(/\\n/g, "\n"));
});
