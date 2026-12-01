import { REPLY_PROMPT, openApp, openProject, prepareHaikuSession, sendPrompt, waitTurnEnd } from "../support/flow.ts";
import { expect, type Page, type WebSocketRoute } from "@playwright/test";
import { TURN_MS, waitConnected, RECONNECT_MS } from "../support/ui.ts";
import { Given, When, Then } from "./fixtures.ts";

Given("the viewport is {int}x{int}", async ({ page }, width: number, height: number) => {
  await page.setViewportSize({ width, height });
});

Given("the app is open", async ({ page, daemon }) => {
  await openApp(page, daemon);
});

Given("I open the scratch project", async ({ page, project }) => {
  await openProject(page, project.path);
});

Given("I start a new Haiku session", async ({ page, project }) => {
  await prepareHaikuSession(page, project.name);
});

Given("a Haiku session with one finished reply", async ({ page, daemon, project }) => {
  await openApp(page, daemon);
  await openProject(page, project.path);
  await prepareHaikuSession(page, project.name);
  await sendPrompt(page, REPLY_PROMPT);
  await expect(page.getByTestId("assistant-text").first()).toHaveText(/\S/, { timeout: TURN_MS });
  await waitTurnEnd(page);
});

When("I reload the page", async ({ page }) => {
  await page.reload();
  await waitConnected(page);
});

When("I wait {int} seconds", async ({ page }, s: number) => page.waitForTimeout(s * 1000));

When("I send the first prompt {string}", async ({ page }, text: string) => sendPrompt(page, text));

When("I restart the daemon", async ({ daemon, page }) => {
  // The app must notice the loss, not just still show the old state: watch for it while the daemon is down.
  const status = page.getByTestId("connection-status").first();
  const lost = expect(status).not.toHaveText(/^\s*connected\s*$/, { timeout: RECONNECT_MS });
  // Both settle before either rejection is reported: a failed restart must not leave `lost` as an unhandled rejection.
  const [restarted, seen] = await Promise.allSettled([daemon.restart(), lost]);
  if (restarted.status === "rejected") throw restarted.reason;
  if (seen.status === "rejected") throw seen.reason;
});

Then("the app is connected", async ({ page }) => {
  await waitConnected(page);
});

/** The page's daemon sockets of a scenario: `offline` refuses new ones, `open` are the ones a cut closes. */
type Cut = { offline: boolean; open: Set<WebSocketRoute> };
const cuts = new WeakMap<Page, Cut>();

// GH-767: a page that loses its socket (phone asleep, wifi gone) reconnects and catches up. Playwright's `setOffline` leaves an open WebSocket
// alone in Chromium, so the page's socket goes through a route that can end it, like a network failure, and refuse the next dials meanwhile.
Given("the page's connection to the daemon can be cut", async ({ page }) => {
  const cut: Cut = { offline: false, open: new Set() };
  cuts.set(page, cut);
  await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
    if (cut.offline) return void ws.close({ code: 1001, reason: "offline" });
    ws.connectToServer();
    cut.open.add(ws);
    ws.onClose(() => cut.open.delete(ws));
  });
});

When("the connection to the daemon is cut", async ({ page }) => {
  const cut = cuts.get(page);
  if (!cut) throw new Error('add "the page\'s connection to the daemon can be cut" before the app is opened');
  cut.offline = true;
  for (const ws of [...cut.open]) ws.close({ code: 1001, reason: "offline" });
  cut.open.clear();
});

When("the connection to the daemon is back", async ({ page }) => {
  cuts.get(page)!.offline = false;
});

// The reply of the counting prompt is whole once its last word shows (a cut-off text would end in a number).
Then("the shown reply has its last word", async ({ page }) => {
  await expect(page.locator('[data-testid="assistant-text"]:visible').last()).toContainText(/done/i, { timeout: 15_000 });
});
