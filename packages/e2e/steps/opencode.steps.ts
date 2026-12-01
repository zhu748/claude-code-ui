import { mkdirSync, rmSync, writeFileSync, chmodSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { freePort, ownerPorts, startDaemon, type Daemon } from "../support/daemon.ts";
import { openApp, openProject } from "../support/flow.ts";
import { fakeModelConfig, startFakeModel, type FakeModel } from "../support/fake-model.ts";
import { opencodeEnv, openCodeInfoFile } from "../support/opencode.ts";
import { configHome, runDir } from "../support/paths.ts";
import { openSettings } from "../support/ui.ts";
import { After, Given, When, Then } from "./fixtures.ts";
import { fileURLToPath } from "node:url";

/** The scenario's own daemon: OpenCode's data dir is inside the run folder. */
let own: Daemon | undefined;
const BIN = () => process.env.E2E_OPENCODE_BIN ?? "";

const chip = (page: Page) => page.getByTestId("engine-chip");

/** The OpenCode config of a scenario that needs an MCP server or a fake model (the run's config home is shared by its OpenCode scenarios: removed after). */
const slowConfig = () => join(configHome(runDir()), "opencode", "opencode.json");

Given("OpenCode is set up in a scratch project", async ({ page, project, $test, $testInfo }) => {
  $test.skip(!BIN(), "E2E_OPENCODE_BIN is not set: point it at a real opencode binary (1.18 or newer) to run the OpenCode engine scenarios");
  await setUp(page, project, $testInfo.workerIndex, BIN());
});

/** OpenCode 2 (ADR 0015) on a local fake model (support/fake-model.ts): no login, no provider. The run's OpenCode config names the model; removed after. */
let model: FakeModel | undefined;
Given("OpenCode 2 is set up in a scratch project with a local fake model", async ({ page, project, $test, $testInfo }) => {
  const bin = process.env.E2E_OPENCODE2_BIN ?? "";
  $test.skip(!bin, "E2E_OPENCODE2_BIN is not set: point it at a real OpenCode 2 binary (2.3.0 or newer) to run the OpenCode 2 scenarios");
  model = await startFakeModel();
  mkdirSync(dirname(slowConfig()), { recursive: true });
  writeFileSync(slowConfig(), JSON.stringify(fakeModelConfig(model.port), null, 2));
  await setUp(page, project, $testInfo.workerIndex, bin);
});

After({ name: "stop the fake model" }, async () => {
  if (!model) return;
  rmSync(slowConfig(), { force: true });
  await model.stop();
  model = undefined;
});

async function setUp(page: Page, project: { path: string; name: string }, worker: number, bin: string): Promise<void> {
  const run = runDir();
  mkdirSync(join(run, "opencode-data"), { recursive: true });
  // The run's OpenCode state is shared by its scenarios: a server stopped with an earlier scenario's daemon can leave its lock (a folder with a
  // heartbeat), and the next server waits about a minute for it to go stale. No OpenCode of this run is running here.
  rmSync(join(run, "opencode-state", "opencode", "locks"), { recursive: true, force: true });
  const port = await freePort(ownerPorts(), "");
  // The info file of an earlier scenario on this port names a server that is gone.
  rmSync(openCodeInfoFile(run, port), { force: true });
  own = await startDaemon(run, 2000 + worker, { port, env: opencodeEnv(run, port) });
  await openApp(page, own);
  // The binary path is a Settings value, set like a user does.
  await setOpenCodePath(page, bin);
  await expect(page.getByTestId("settings-opencode-status")).toContainText(/OpenCode \S+ · /);
  await page.keyboard.press("Escape");
  await openProject(page, project.path);
  await expect(page.getByTestId("new-session-tab")).toBeVisible({ timeout: 60_000 });
  const projectChip = page.getByTestId("project-chip");
  await expect(async () => {
    if ((await projectChip.textContent())?.includes(project.name)) return;
    await projectChip.click();
    await page.getByRole("option", { name: project.name }).click({ timeout: 2_000 });
    await expect(projectChip).toContainText(project.name, { timeout: 2_000 });
  }).toPass({ timeout: 60_000 });
}

async function setOpenCodePath(page: Page, path: string): Promise<void> {
  await openSettings(page);
  await page.getByTestId("settings-group-opencode").click();
  await expect(page.getByTestId("settings-opencode")).toBeVisible();
  const input = page.getByTestId("settings-opencode-path");
  await input.fill(path);
  await input.press("Enter");
  await expect(input).toHaveValue(path);
}

// The titlebar button, or on a phone the one inside the drawer (opened first, closed after).
When("I switch the theme mode to {string}", async ({ page }, mode: string) => {
  const drawer = page.getByTestId("open-drawer");
  const phone = await drawer.isVisible();
  if (phone) await drawer.click();
  const button = page.getByTestId(phone ? "drawer-theme" : "theme-toggle");
  for (let i = 0; i < 3 && !(await button.getAttribute("aria-label"))?.startsWith(`Theme: ${mode} `); i++) await button.click();
  await expect(button).toHaveAttribute("aria-label", new RegExp(`^Theme: ${mode} `));
  // The drawer closes on a tap of the overlay beside it.
  if (phone) await page.mouse.click(page.viewportSize()!.width - 5, 400);
  if (phone) await expect(page.getByTestId("sidebar")).not.toBeInViewport();
});

When("I choose the engine {string}", async ({ page }, name: string) => {
  await chip(page).click();
  await page.getByRole("option", { name }).click();
  await expect(chip(page)).toContainText(name);
});

After({ name: "remove the slow MCP config" }, async () => {
  rmSync(slowConfig(), { force: true });
});

After({ name: "stop the OpenCode scenario daemon" }, async () => {
  await own?.stop();
  own = undefined;
});

const mode = (page: Page) => page.getByTestId("mode-select");
/** A phone keeps agent, mode and model behind one button: opens it (only when its popup is not open yet). */
const settingsOpen = async (page: Page) => {
  const s = page.getByTestId("session-settings");
  if ((await s.isVisible()) && !(await page.getByTestId("session-settings-popup").isVisible())) await s.click();
};

When("I pick the permission mode {string}", async ({ page }, name: string) => {
  await settingsOpen(page);
  await mode(page).click();
  await page.getByRole("option", { name }).click();
  await expect(mode(page)).toHaveAttribute("aria-label", /Permission mode/);
  await expect(mode(page)).toContainText(name);
});

When("I pick the OpenCode model {string} in the model chooser", async ({ page }, name: string) => {
  // The chooser may close on a toolbar re-render (agents or models arriving): reopen until the option is clicked.
  const option = page.getByRole("option", { name: new RegExp(`^${name}`) });
  const popup = page.getByTestId("session-settings-popup");
  await expect(async () => {
    if (!(await option.isVisible())) {
      if (!(await popup.isVisible())) await settingsOpen(page);
      await page.getByTestId("session-model").filter({ visible: true }).first().click({ timeout: 3000 });
    }
    await option.click({ timeout: 3000 });
  }).toPass({ timeout: 30_000 });
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  // The next step opens the phone popup itself; a popup still closing would detach its controls.
  await expect(popup).toBeHidden();
});

// The owner's OpenCode login: E2E_OPENCODE_AUTH names a copy of the auth file. It is copied unread into the run's own OpenCode data dir and deleted after the scenario.
// Before "OpenCode is set up": its new-session tab may start the server at once (the run keeps the last Engine), which reads the login at start.
const authCopy = () => join(runDir(), "opencode-data", "opencode", "auth.json");
Given("OpenCode has the owner's login", async ({ $test }) => {
  const src = process.env.E2E_OPENCODE_AUTH;
  $test.skip(!src, "E2E_OPENCODE_AUTH is not set: point it at an OpenCode auth file to run the model scenarios");
  mkdirSync(dirname(authCopy()), { recursive: true });
  copyFileSync(src!, authCopy());
  chmodSync(authCopy(), 0o600);
});
After({ name: "delete the OpenCode login copy" }, async () => {
  try {
    rmSync(authCopy(), { force: true });
  } catch {}
});

const panel = (page: Page) => page.getByTestId("permission-panel");
const userMessage = (page: Page) => page.getByTestId("user-message").first();
const rewind = (page: Page) => userMessage(page).getByRole("button", { name: "Rewind to before this message" });

Then("the permission panel has no Edit content button", async ({ page }) => {
  await expect(panel(page).getByRole("button", { name: "Allow once" })).toBeVisible();
  await expect(panel(page).getByRole("button", { name: /Edit content/ })).toHaveCount(0);
});

When("I deny the permission request with the feedback {string}", async ({ page }, text: string) => {
  await panel(page).getByRole("textbox").fill(text);
  await panel(page).getByRole("button", { name: "Deny" }).click();
});

When("I answer the question with its first option", async ({ page }) => {
  const q = page.getByTestId("question-panel");
  await q.getByRole("radio").first().check();
  await q.getByRole("button", { name: /^(Submit|Next)$/ }).click();
});

When("I open the model chooser", async ({ page }) => {
  await settingsOpen(page);
  await page.getByTestId("session-model").click();
  await expect(page.getByRole("option").first()).toBeVisible();
});

Then("the model chooser lists {string} and the group {string}", async ({ page }, first: string, group: string) => {
  await expect(page.getByRole("option", { name: new RegExp(`^${first}`) })).toBeVisible();
  await expect(page.getByText(group, { exact: true }).last()).toBeVisible();
});

When("I close the open chooser", async ({ page }) => {
  await page.keyboard.press("Escape");
  await expect(page.getByRole("listbox")).toBeHidden();
  // The phone's settings popup may still be open.
  await page.keyboard.press("Escape");
});

Then("the rewind button is enabled", async ({ page }) => {
  await userMessage(page).hover();
  await expect(rewind(page)).not.toHaveAttribute("aria-disabled", "true");
});

Then("the palette row {string} is enabled", async ({ page }, title: string) => {
  await page.keyboard.press("Escape");
  await page.keyboard.press("ControlOrMeta+k");
  const palette = page.getByTestId("palette");
  await expect(palette).toBeVisible();
  await palette.locator("input").first().fill(title);
  const row = palette.getByRole("option", { name: new RegExp(title, "i") }).first();
  await expect(row).toBeVisible();
  await expect(row).not.toHaveAttribute("aria-disabled", "true");
  await expect(row).not.toContainText("Not supported by this session's engine");
  await page.keyboard.press("Escape");
});

const t = (page: Page, id: string) => page.getByTestId(id);
const row = (page: Page, name: string) => t(page, "settings-opencode-connect-row").filter({ hasText: name });
const connected = (page: Page, name: string) => t(page, "settings-opencode-provider-row").filter({ hasText: name });

Given("OpenCode has the fake login plugin and no saved login", async ({ $test }) => {
  $test.skip(!process.env.E2E_OPENCODE_BIN, "E2E_OPENCODE_BIN is not set");
  const run = runDir();
  const dir = join(configHome(run), "opencode", "plugins");
  mkdirSync(dir, { recursive: true });
  copyFileSync(join(dirname(fileURLToPath(import.meta.url)), "../support/fake-opencode-auth.js"), join(dir, "fake-opencode-auth.js"));
  rmSync(join(run, "opencode-data", "opencode", "auth.json"), { force: true });
});

When("I open Settings › OpenCode", async ({ page }) => {
  await openSettings(page);
  await t(page, "settings-group-opencode").click();
  await expect(t(page, "settings-opencode")).toBeVisible();
});

When("I show the OpenCode providers", async ({ page }) => {
  // The status answers a moment after the section shows: the block is either the button or, with a running server, already the list.
  const load = t(page, "settings-opencode-providers-load");
  await expect(load.or(t(page, "settings-opencode-connect-search"))).toBeVisible();
  if (await load.isVisible()) await load.click();
  await expect(t(page, "settings-opencode-connect-search")).toBeVisible({ timeout: 60_000 });
});

When("I search the OpenCode providers for {string}", async ({ page }, text: string) => {
  await t(page, "settings-opencode-connect-search").fill(text);
});

When("I open the provider row {string}", async ({ page }, name: string) => {
  await row(page, name).first().click();
  await expect(t(page, "settings-opencode-connect-form")).toContainText(`Connect ${name}`);
});

When("I pick the login method {string}", async ({ page }, label: string) => {
  await t(page, "settings-opencode-connect-form").getByLabel(label, { exact: true }).check();
});

When("I type the API key {string} and connect", async ({ page }, key: string) => {
  await t(page, "settings-opencode-key").fill(key);
  await t(page, "settings-opencode-login-submit").click();
});

Then("the provider {string} is connected with the status {string}", async ({ page }, name: string, status: string) => {
  const r = connected(page, name);
  await expect(r).toBeVisible({ timeout: 30_000 });
  // The fake plugin hands back a key, which OpenCode stores as an API credential: "Connected · API key" also starts with "Connected".
  await expect(r.getByTestId("settings-opencode-provider-status")).toContainText(status);
});

Then("the OpenCode providers say {string}", async ({ page }, text: string) => {
  await expect(t(page, "settings-opencode-providers-message")).toHaveText(text);
});
