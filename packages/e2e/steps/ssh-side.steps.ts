import { expect, type Page } from "@playwright/test";
import { REMOTE_PROJECT } from "../support/ssh-host.ts";
import { openApp, openProject } from "../support/flow.ts";
import { openSettings, pickPane } from "../support/ui.ts";
import { Given, Then, When } from "./fixtures.ts";
import { endsWithPath } from "../support/css.ts";
import { hubPids, run } from "../support/ssh-hub.ts";
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runDir, sshDir } from "../support/paths.ts";

Given("a throwaway SSH host", async ({ sshHost, $test }) => {
  $test.skip(process.platform === "win32", "the throwaway sshd needs a POSIX host with docker and the ssh tools");
  await sshHost.get();
});

When("I choose the SSH host {string} in Open project", async ({ page, daemon }, alias: string) => {
  await openApp(page, daemon);
  if (await page.getByTestId("open-drawer").isVisible()) await page.getByTestId("open-drawer").click();
  await page.getByTestId("open-project").click();
  await expect(page.getByTestId("open-project-dialog")).toBeVisible();
  // The hosts come from the run's ssh config: the SSH kind is there once the hub listed them.
  await page.getByTestId("side-kind").filter({ hasText: "SSH" }).click({ timeout: 30_000 });
  await page.getByTestId("container-row").filter({ hasText: alias }).click();
});

When("I install the SSH host and record the phases", async ({ page }) => {
  await page.evaluate(() => {
    const w = window as unknown as { __phases: string[] };
    w.__phases = [];
    new MutationObserver(() => {
      const t = document.querySelector('[data-testid="side-progress"]')?.textContent?.trim();
      if (t && w.__phases.at(-1) !== t) w.__phases.push(t);
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  await page.getByTestId("side-install").click({ timeout: 120_000 });
  // The Browser (folder input) shows once the Side is ready.
  await expect(page.getByTestId("folder-input")).toBeVisible({ timeout: 240_000 });
});

Then("the phases include preparing and unpacking in the host", async ({ page }) => {
  const phases = await page.evaluate(() => (window as unknown as { __phases: string[] }).__phases);
  // "Copying into the host" can pass between two DOM updates on a fast pipe: not required.
  for (const p of [/Preparing/, /Unpacking claude-ui in the host/]) expect(phases.some((x) => p.test(x)), `phases seen: ${phases.join(" | ")}`).toBe(true);
});

When("I open the remote project folder", async ({ page }) => {
  // An installed Side starts by itself once chosen; a fresh container (a new worker) shows Install first.
  // Enabled only: a Side that is starting shows the same test id on a disabled button.
  const install = page.locator('[data-testid="side-install"]:not([disabled])');
  await expect(install.or(page.getByTestId("folder-input"))).toBeVisible({ timeout: 120_000 });
  if (await install.isVisible()) await install.click();
  await expect(page.getByTestId("folder-input")).toBeVisible({ timeout: 240_000 });
  await openProject(page, REMOTE_PROJECT);
});

Then("the sidebar shows the project under the side {string}", async ({ page }, label: string) => {
  await expect(page.locator(`[data-testid="side-badge"][title="${label}"]`).first()).toBeVisible({ timeout: 60_000 });
});

Then("the Files pane lists {string}", async ({ page }, name: string) => {
  // pickPane does not wait: the side panel renders a moment after the project opens.
  await expect(page.locator('[role="tab"][data-testid="pane-files"]:visible, [data-testid="pane-overflow"]:visible').first()).toBeVisible({ timeout: 30_000 });
  await pickPane(page, "files");
  await expect(page.locator(`[data-testid="tree-entry"]${endsWithPath("data-path", name)}`).first()).toBeVisible({ timeout: 60_000 });
});

Then("the Changes pane lists {string}", async ({ page }, name: string) => {
  await pickPane(page, "changes");
  // hello.txt is an untracked file; pick Uncommitted explicitly so the step holds under any saved default.
  await page.getByTestId("diff-mode").click();
  await page.getByRole("option", { name: "Uncommitted" }).click();
  await expect(page.getByTestId("changed-file").filter({ hasText: name }).first()).toBeVisible({ timeout: 60_000 });
});

When("I open the app and Settings › Sides", async ({ page, daemon }) => {
  await openApp(page, daemon);
  await openSettings(page);
  await page.getByTestId("settings-group-sides").click();
  await expect(page.getByTestId("settings-sides")).toBeVisible();
});

let remembered: string[] = [];
When("I remember the Hub of the SSH host", async ({ sshHost }) => {
  remembered = hubPids((await sshHost.get()).name);
  expect(remembered.length, "Hubs in the host").toBe(1);
});

Then("the Hub of the SSH host is the remembered one", async ({ sshHost }) => {
  expect(hubPids((await sshHost.get()).name)).toEqual(remembered);
});

const config = () => join(sshDir(runDir()), "config");
const original = () => join(sshDir(runDir()), "config.reachable");
const row = (page: Page, alias: string) => page.getByTestId(`settings-side-ssh:${alias}`);
// The host's port moved to a closed one: a new ssh (a retry of the attach) is refused, the Hub on the host is untouched.
When("the SSH host {string} becomes unreachable", async ({}, _alias: string) => {
  if (!existsSync(original())) copyFileSync(config(), original());
  writeFileSync(config(), readFileSync(original(), "utf8").replace(/^(\s*Port )(\d+)$/gm, (_m, p: string, n: string) => `${p}${Number(n) + 1}`));
});

When("the SSH host {string} becomes reachable again", async ({}, _alias: string) => {
  if (!existsSync(original())) return;
  copyFileSync(original(), config());
  rmSync(original()); // a later repeat runs on a new host and port: a stale copy would restore a dead port
});

// The Hub's ssh process of the host: its command line holds the run's config path and the alias after `--`.
When("I kill the Hub's ssh process of the SSH host {string}", async ({}, alias: string) => {
  const pids = run("pgrep", ["-f", `ssh .*-F ${config()} -- ${alias}`]).split(/\s+/).filter(Boolean);
  expect(pids.length, "the Hub's ssh process of the host").toBeGreaterThan(0);
  for (const p of pids) process.kill(Number(p), "SIGKILL");
});

Then("the Settings row of the SSH host {string} says {string}", async ({ page }, alias: string, text: string) => {
  await row(page, alias).scrollIntoViewIfNeeded();
  await expect(row(page, alias)).toContainText(text, { timeout: 90_000 });
});

Then("the Hub of the SSH host is still running", async ({ sshHost }) => {
  const host = await sshHost.get();
  expect(hubPids(host.name).length, "Hubs in the host").toBe(1);
});

When("I reload the app and the daemon restarts and I open Settings › Sides", async ({ page, daemon }) => {
  await daemon.restart();
  await openApp(page, daemon);
  await openSettings(page);
  await page.getByTestId("settings-group-sides").click();
  await expect(page.getByTestId("settings-sides")).toBeVisible();
});
