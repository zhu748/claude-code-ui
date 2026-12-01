// @vitest-environment jsdom
// GH-374 / GH-382 / GH-397: the terminal panel is code split (React.lazy). Its first mount in a page load suspends and commits
// after the render that caused it. Each test calls vi.resetModules() and imports a fresh App so the terminal chunk starts unloaded.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { SessionListItem } from "@claude-ui/protocol";

Element.prototype.scrollIntoView ??= () => {};
window.matchMedia = ((query: string) => ({
  get matches() {
    return /min-width: (\d+)px/.test(query) ? 1440 >= +/min-width: (\d+)px/.exec(query)![1]! : false;
  },
  media: query,
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {},
})) as never;

const ID = "11111111-2222-3333-4444-555555555555";
const TERM = `terminal:${ID}`;
const session: SessionListItem = { id: ID, cwd: "/p/demo", state: "idle", model: "default", permissionMode: "default", effort: "default", permissionModes: ["default"], title: "Demo", lastActivity: 0, archived: false, transcript: true };
const replies: Record<string, unknown> = {
  "session.list": { sessions: [session], projects: ["/p/demo"] },
  "session.subscribe": { logEpoch: "e1", session },
  "models.list": { models: [] },
  "fs.list": { entries: [] },
  "terminal.list": { terminals: [{ id: "t1", title: "Terminal 1" }] },
  "terminal.attach": { buffer: "" },
};

const state = vi.hoisted(() => ({
  focused: 0,
  gate: undefined as { p: Promise<void>; open: () => void } | undefined,
}));

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    options = {};
    cols = 80;
    rows = 24;
    loadAddon() {}
    open() {}
    focus() {
      state.focused++;
    }
    write() {}
    reset() {}
    onData() {}
    onResize() {}
    onSelectionChange() {}
    onScroll() {}
    attachCustomKeyEventHandler() {}
    dispose() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
vi.mock("./client.ts", async (orig) => ({
  ...(await orig<typeof import("./client.ts")>()),
  connect: (opts: { onOpen?: () => void; onStatus?: (s: string) => void }) => {
    queueMicrotask(() => (opts.onStatus?.("connected"), opts.onOpen?.()));
    return { request: async (m: { type: string }) => replies[m.type] ?? {}, onFsChanged: () => () => {}, onTerminal: () => () => {}, close() {} };
  },
}));
let el: HTMLDivElement;
let root: ReturnType<typeof createRoot> | undefined;

function createGate() {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return (state.gate = { p, open });
}

async function start(layout: unknown, gated = false) {
  state.focused = 0;
  state.gate = undefined;
  const gate = gated ? createGate() : undefined;
  vi.resetModules();
  vi.doMock("./terminal-panel.tsx", async () => {
    if (gate) await gate.p;
    return vi.importActual("./terminal-panel.tsx");
  });
  await (await import("./i18n.ts")).setLocalePref("en");
  const { App } = await import("./App.tsx");
  localStorage.setItem("claude-ui.layout", JSON.stringify(layout));
  location.hash = `#${ID}`;
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<App />));
  await act(async () => {});
  return gate;
}

afterEach(() => {
  state.gate?.open();
  state.gate = undefined;
  if (root) act(() => root!.unmount());
  root = undefined;
  el?.remove();
  localStorage.clear();
});

const press = (init: KeyboardEventInit) => act(async () => void document.body.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })));
const tab = (area: string, p: string) => el.querySelector<HTMLElement>(`[data-testid="${area}"] [data-pane-tab="${p}"]`)!;
const moveByContextMenu = async (t: HTMLElement) => {
  await act(async () => void t.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })));
  await act(async () => document.querySelector<HTMLElement>('[data-testid="pane-move"]')!.click());
};

it("a terminal that mounts for the first time because a pane moved (lazy panel, late commit) leaves the focus on the moved tab", async () => {
  // Acceptance 6 run 1: after a reload the bottom panel holds the terminal, never shown in this page load.
  await start({ side: "right", areas: { side: ["changes", "files", "graph"], bottom: ["terminal"] } });
  // Files to the bottom panel: it opens with Files shown, the terminal is not mounted.
  await moveByContextMenu(tab("side-panel", "files"));
  await act(async () => new Promise((r) => setTimeout(r, 100)));
  expect(el.querySelector('[data-testid="terminal-panel"]')).toBeNull();
  // Files back: the terminal becomes the bottom panel's shown pane and mounts once its chunk has loaded.
  await moveByContextMenu(tab("bottom-panel", "files"));
  await vi.waitFor(() => expect(el.querySelector('[data-testid="terminal-view"]')).not.toBeNull());
  await act(async () => new Promise((r) => setTimeout(r, 300)));
  expect(document.activeElement).toBe(tab("side-panel", "files"));
  expect(state.focused).toBe(0);
});

it("a key pressed after a move, before the terminal's code-split panel has loaded, leaves the focus where the user put it (GH-382)", async () => {
  const gate = (await start({ side: "right", areas: { side: ["changes", "files", "graph"], bottom: ["terminal"] } }, true))!;
  await moveByContextMenu(tab("side-panel", "files"));
  await act(async () => new Promise((r) => setTimeout(r, 100)));
  await moveByContextMenu(tab("bottom-panel", "files"));
  await act(async () => new Promise((r) => setTimeout(r, 100)));
  expect(el.querySelector('[data-testid="terminal-view"]')).toBeNull();
  expect(document.activeElement).toBe(tab("side-panel", "files"));
  const next = el.querySelector<HTMLElement>('[data-testid="dock-maximize"]')!;
  await act(async () => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })));
  next.focus();
  await act(async () => gate.open());
  await vi.waitFor(() => expect(el.querySelector('[data-testid="terminal-view"]')).not.toBeNull());
  await act(async () => new Promise((r) => setTimeout(r, 300)));
  expect(state.focused).toBe(0);
  expect(document.activeElement).toBe(next);
  const t = tab("bottom-panel", "terminal");
  await act(async () => (t.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })), t.click()));
  await vi.waitFor(() => expect(state.focused).toBe(1));
});

it("a click on the Terminal pane tab while its code-split panel still loads after a move focuses the shell once it mounts (GH-382)", async () => {
  const gate = (await start({ side: "right", areas: { side: ["changes", "files", "graph"], bottom: ["terminal"] } }, true))!;
  await moveByContextMenu(tab("side-panel", "files"));
  await act(async () => new Promise((r) => setTimeout(r, 100)));
  await moveByContextMenu(tab("bottom-panel", "files"));
  await act(async () => new Promise((r) => setTimeout(r, 100)));
  expect(el.querySelector('[data-testid="terminal-view"]')).toBeNull();
  const t = tab("bottom-panel", "terminal");
  await act(async () => (t.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })), t.click()));
  await act(async () => gate.open());
  await vi.waitFor(() => expect(el.querySelector('[data-testid="terminal-view"]')).not.toBeNull());
  await act(async () => new Promise((r) => setTimeout(r, 300)));
  expect(state.focused).toBe(1);
});

it("a terminal tab whose code-split panel mounts late stays quiet after a move and a key press (GH-382)", async () => {
  await start({ side: "right", areas: { side: ["changes", "files", "graph", "plan"], bottom: ["terminal"], main: [] } });
  expect(el.querySelector('[data-testid="terminal-panel"]')).toBeNull();
  await press({ key: "k", code: "KeyK", ctrlKey: true });
  await vi.waitFor(() => expect(document.querySelector('[data-testid="palette"] [role="option"]')).not.toBeNull());
  await act(async () => [...document.querySelectorAll<HTMLElement>('[data-testid="palette"] [role="option"]')].find((o) => o.textContent?.startsWith("Move terminal to main area"))!.click());
  await press({ key: "Shift", code: "ShiftLeft" });
  await vi.waitFor(() => expect(el.querySelector('[data-testid="terminal-view"]')).not.toBeNull());
  await act(async () => new Promise((r) => setTimeout(r, 300)));
  expect(el.querySelector(`[data-pane-tab-body="${TERM}"] [data-testid="terminal-view"]`)).not.toBeNull();
  expect(state.focused).toBe(0);
});

it("Ctrl+` before the terminal chunk loaded focuses the shell once it mounts (home main)", async () => {
  await start({ side: "right", areas: { side: ["changes", "files", "graph", "plan"], bottom: [], main: ["terminal"] } });
  await press({ key: "`", code: "Backquote", ctrlKey: true });
  await vi.waitFor(() => expect(el.querySelector(`[data-pane-tab-body="${TERM}"] [data-testid="terminal-view"]`)).not.toBeNull());
  await vi.waitFor(() => expect(state.focused).toBeGreaterThan(0));
});

it("a pointer press after Ctrl+` and before the chunk mounts cancels the pending focus (phone switcher tap, home main)", async () => {
  await start({ side: "right", areas: { side: ["changes", "files", "graph", "plan"], bottom: [], main: ["terminal"] } });
  act(() => void document.body.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "`", code: "Backquote", ctrlKey: true })));
  act(() => void document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })));
  await vi.waitFor(() => expect(el.querySelector(`[data-pane-tab-body="${TERM}"] [data-testid="terminal-view"]`)).not.toBeNull());
  await act(async () => new Promise((r) => setTimeout(r, 300)));
  expect(state.focused).toBe(0);
});
