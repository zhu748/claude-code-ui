// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi, describe, beforeEach } from "vitest";
import { TabsBar, draggedTab, useGroupedTabs, type TabInfo, CHIP_HOVER_DELAY_MS } from "./tabs-bar.tsx";
import { NEW_TAB, closeTab, moveTab, replaceTab } from "./tabs.ts";
import { SideLabel } from "./sides.tsx";
import { setLabels } from "./labels.ts";
import { resetPageForTests, seen, setRecommendationHost } from "./recommendations.ts";

// One context menu per rendered tab: counts the tabs' renders.
const tabRenders = vi.hoisted(() => ({ n: 0 }));
vi.mock("@base-ui/react/context-menu", async (orig) => {
  const m = await orig<typeof import("@base-ui/react/context-menu")>();
  const Root = (p: Parameters<typeof m.ContextMenu.Root>[0]) => (tabRenders.n++, <m.ContextMenu.Root {...p} />);
  return { ...m, ContextMenu: { ...m.ContextMenu, Root } };
});

const INFO: Record<string, TabInfo> = {
  a: { title: "Fix login", cwd: "/home/u/web", state: "running", unread: false },
  b: { title: "Docs", cwd: "/home/u/docs", state: "needs_input", unread: true },
  c: { title: "Refactor", cwd: "/home/u/api", state: "idle", unread: true },
  d: { title: "Old", cwd: "/home/u/api", state: "closed", unread: false },
  [NEW_TAB]: { title: "New session", unread: false },
};

let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => root?.unmount());

async function render(props: Partial<Parameters<typeof TabsBar>[0]> = {}, side: (cwd: string) => { label: string; short: string } | undefined = () => undefined) {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const handlers = { onSelect: vi.fn(), onClose: vi.fn(), onSwipeClose: vi.fn(), onMove: vi.fn(), onMoveGroup: vi.fn(), onMoveGroupTo: vi.fn(), onNew: vi.fn(), onAction: vi.fn(), onRenamed: vi.fn() };
  await act(async () => root!.render(<SideLabel value={side}><TabsBar tabs={["a", "b", "c", "d", NEW_TAB]} activeId="c" info={(id) => INFO[id]!} {...handlers} {...props} /></SideLabel>));
  const tab = (id: string) => el.querySelector<HTMLElement>(`[data-tab-id="${id}"]`)!;
  return { el, tab, ...handlers, ...props };
}

it("a worktree session tab's tooltip names '<project> · <branch>' between title and path", async () => {
  const { tab } = await render({ info: (id) => (id === "a" ? { ...INFO.a!, cwd: "/home/u/web-wt", worktree: "web · feature-x" } : INFO[id]!) });
  expect(tab("a").title).toBe("Fix login (running)\nweb · feature-x\n/home/u/web-wt");
  expect(tab("b").title).not.toContain("·");
});

it("each tab shows avatar initial and title, the active one is selected; tab shows running / needs-input / unread state; needs input and unread differ by shape, not only by colour", async () => {
  const { tab } = await render();
  expect(tab("c").textContent).toContain("Refactor");
  expect(tab("c").querySelector('[role="tab"]')!.getAttribute("aria-selected")).toBe("true");
  expect(tab("a").querySelector('[role="tab"]')!.getAttribute("aria-selected")).toBe("false");
  expect(tab("d").textContent).toMatch(/^AOld/);
  expect(tab(NEW_TAB).textContent).toContain("New session");
  expect(tab("a").dataset.state).toBe("running");
  expect(tab("b").dataset.state).toBe("needs_input");
  expect(tab("c").dataset.state).toBe("unread");
  expect(tab("d").dataset.state).toBe("idle");
  expect(tab(NEW_TAB).dataset.state).toBe("new");
  expect(tab("b").querySelector('[role="tab"]')!.getAttribute("aria-label")).toBe("Docs, needs input");
  expect(tab("c").querySelector('[role="tab"]')!.getAttribute("aria-label")).toBe("Refactor, unread");
  // Needs input: an alert icon in place of the avatar. Unread: a dot on the avatar.
  expect(tab("b").querySelector(".lucide-circle-alert")).not.toBeNull();
  expect(tab("b").querySelector('[data-dot]')).toBeNull();
  expect(tab("c").querySelector(".lucide-circle-alert")).toBeNull();
  expect(tab("c").querySelector('[data-dot="unread"]')).not.toBeNull();
  expect(tab("b").title).toContain("needs input");
});

it("click selects; the close button and a middle click close the tab without selecting it", async () => {
  const { tab, onSelect, onClose } = await render();
  await act(async () => tab("a").querySelector<HTMLElement>('[role="tab"]')!.click());
  expect(onSelect).toHaveBeenCalledWith("a", false);
  await act(async () => tab("b").querySelector<HTMLElement>('[data-testid="tab-close"]')!.click());
  expect(onClose).toHaveBeenCalledWith("b");
  await act(async () => void tab("d").dispatchEvent(new MouseEvent("auxclick", { button: 1, bubbles: true })));
  expect(onClose).toHaveBeenCalledWith("d");
  expect(onSelect).toHaveBeenCalledTimes(1);
});

it("dropping a dragged tab on another moves it there", async () => {
  const { tab, onMove } = await render();
  const data = new Map<string, string>();
  const dataTransfer = { setData: (k: string, v: string) => data.set(k, v), getData: (k: string) => data.get(k) ?? "", types: [] as string[] };
  const fire = (el: HTMLElement, type: string) => {
    const e = new Event(type, { bubbles: true, cancelable: true });
    Object.assign(e, { dataTransfer });
    el.dispatchEvent(e);
  };
  await act(async () => fire(tab("a"), "dragstart"));
  await act(async () => fire(tab("c"), "drop"));
  expect(onMove).toHaveBeenCalledWith("a", "c");
});

it("+ opens a new-session tab; the narrow switcher lists the tabs with their state and selects one", async () => {
  const { el, onNew, onSelect } = await render();
  await act(async () => el.querySelector<HTMLElement>('[data-testid="tab-new"]')!.click());
  expect(onNew).toHaveBeenCalled();
  const sw = el.querySelector<HTMLElement>('[data-testid="tab-switcher"]')!;
  expect(sw.getAttribute("aria-label")).toBe("Switch tab");
  await act(async () => sw.click());
  const options = [...document.querySelectorAll<HTMLElement>("[role=option]")];
  expect(options.map((o) => o.textContent)).toEqual(["Fix loginwebrunning", "Docsdocsneeds input", "ARefactorapiunread", "AOldapiclosed", "New session"]);
  expect(options[2]!.getAttribute("aria-selected")).toBe("true");
  await act(async () => options[1]!.click());
  expect(onSelect).toHaveBeenCalledWith("b");
});

it("phone: the switcher chip has no vertical margin, so it stays inside the 44px titlebar (GH-251)", async () => {
  const { el } = await render();
  const sw = el.querySelector<HTMLElement>('[data-testid="tab-switcher"]')!;
  expect(sw.className).not.toMatch(/(?:^|\s)(?:max-md:)?m[ty]?-|(?:^|\s)(?:max-md:)?my-/);
  expect(sw.parentElement!.className).toContain("max-md:h-11");
});

it("phone: the switcher shows '<project or project · branch> · <side>' under the title, in the trigger and the rows (GH-165)", async () => {
  const lookup = (cwd: string) => (cwd.startsWith("/home/u/web") ? { label: "WSL: Ubuntu", short: "WSL" } : undefined);
  const info = (id: string) => (id === "a" ? { ...INFO.a!, cwd: "/home/u/web-wt", worktree: "web · feature-x" } : INFO[id]!);
  const { el } = await render({ info, activeId: "a" }, lookup);
  const sw = el.querySelector<HTMLElement>('[data-testid="tab-switcher"]')!;
  expect(sw.querySelector('[data-slot="tab-switcher-place"]')!.textContent).toBe("web · feature-x · WSL: Ubuntu");
  await act(async () => sw.click());
  const rows = [...document.querySelectorAll<HTMLElement>("[role=option]")];
  expect(rows[0]!.textContent).toBe("Fix loginweb · feature-x · WSL: Ubunturunning");
  // One side: no side label; a project without a worktree shows its name; the new-session tab has no line.
  expect(rows[1]!.textContent).toBe("Docsdocsneeds input");
  expect(rows[4]!.textContent).toBe("New session");
});

it("phone: error and closed sessions say so in the switcher (their header chip is gone below sm) (GH-165)", async () => {
  const { el } = await render({ info: (id) => (id === "c" ? { ...INFO.c!, state: "error" } : INFO[id]!) });
  await act(async () => el.querySelector<HTMLElement>('[data-testid="tab-switcher"]')!.click());
  const rows = [...document.querySelectorAll<HTMLElement>("[role=option]")];
  expect(rows[2]!.textContent).toContain("error");
  expect(rows[3]!.textContent).toContain("closed");
  expect(rows[0]!.textContent).not.toMatch(/error|closed/);
});

it("below md the titlebar controls have a 44px hit area and 8px gaps (touch-target-size, touch-spacing)", async () => {
  const { el } = await render();
  for (const id of ["tab-new", "tab-close-active"]) expect(el.querySelector(`[data-testid="${id}"]`)!.className).toMatch(/\bmax-md:size-11\b/);
  expect(el.querySelector('[data-testid="tab-switcher"]')!.className).toMatch(/\bmax-md:h-11!/);
  expect(el.firstElementChild!.className).toMatch(/\bmax-md:gap-2\b/);
});

it("phone: the switcher shows the active session's name and the tab count", async () => {
  const { el } = await render();
  const sw = el.querySelector('[data-testid="tab-switcher"]')!;
  expect(sw.querySelector(".truncate")!.textContent).toBe("Refactor");
  expect(sw.querySelector(".ml-auto")!.textContent).toBe("5");
});

it("arrow keys, Home and End move focus and selection between tabs; only the active tab is in the Tab order", async () => {
  const { tab, onSelect } = await render();
  const btn = (id: string) => tab(id).querySelector<HTMLElement>('[role="tab"]')!;
  expect(["a", "b", "c", "d", NEW_TAB].map((id) => btn(id).tabIndex)).toEqual([-1, -1, 0, -1, -1]);
  expect(tab("c").querySelector<HTMLElement>('[data-testid="tab-close"]')!.tabIndex).toBe(-1);
  const key = (id: string, k: string) => act(async () => void btn(id).dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })));
  await key("c", "ArrowRight");
  expect(onSelect).toHaveBeenLastCalledWith("d");
  expect(document.activeElement).toBe(btn("d"));
  await key("c", "ArrowLeft");
  expect(onSelect).toHaveBeenLastCalledWith("b");
  await key("a", "ArrowLeft");
  expect(onSelect).toHaveBeenLastCalledWith(NEW_TAB);
  await key("c", "Home");
  expect(onSelect).toHaveBeenLastCalledWith("a");
  await key("c", "End");
  expect(onSelect).toHaveBeenLastCalledWith(NEW_TAB);
});

it("Delete on a focused tab closes it", async () => {
  const { tab, onClose } = await render();
  await act(async () => void tab("b").querySelector('[role="tab"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true })));
  expect(onClose).toHaveBeenCalledWith("b");
});

/** TabsBar wired to real tab state, as App does. */
async function renderLive(initial = ["a", "b", "c"], initialActive = "b") {
  function Live() {
    const [s, set] = useState({ tabs: initial, active: initialActive as string | undefined });
    return (
      <TabsBar
        tabs={s.tabs}
        activeId={s.active}
        info={(id) => ({ ...INFO[id]!, cwd: "/home/u/web" })}
        onSelect={(active) => set((v) => ({ ...v, active }))}
        onClose={(id) => set((v) => closeTab(v.tabs, id, v.active))}
        onMove={(from, to) => set((v) => ({ ...v, tabs: moveTab(v.tabs, from, to) }))}
        onMoveGroup={() => {}} onMoveGroupTo={() => {}}
        onNew={() => {}}
        onAction={() => {}}
        onRenamed={() => {}}
      />
    );
  }
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<Live />));
  const btn = (id: string) => el.querySelector<HTMLElement>(`[data-tab-id="${id}"] [role="tab"]`)!;
  const order = () => [...el.querySelectorAll<HTMLElement>("[data-tab-id]")].map((t) => t.dataset.tabId);
  const key = (id: string, init: KeyboardEventInit) => act(async () => void btn(id).dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init })));
  return { el, btn, order, key };
}

it("after Delete closes the focused tab, focus moves to the tab that becomes active", async () => {
  const { el, btn, key } = await renderLive();
  btn("b").focus();
  await key("b", { key: "Delete" });
  expect(document.activeElement).toBe(btn("c"));
  await key("c", { key: "Delete" });
  expect(document.activeElement).toBe(btn("a"));
  await key("a", { key: "Delete" });
  expect(document.activeElement).toBe(el.querySelector('[data-testid="tab-new"]'));
});

it("Alt+Shift+Arrow and Ctrl+Shift+PageUp/PageDown move the focused tab; focus stays on it (WCAG 2.5.7)", async () => {
  const { btn, order, key } = await renderLive();
  btn("b").focus();
  await key("b", { key: "ArrowLeft", altKey: true, shiftKey: true });
  expect(order()).toEqual(["b", "a", "c"]);
  expect(document.activeElement).toBe(btn("b"));
  await key("b", { key: "ArrowLeft", altKey: true, shiftKey: true });
  expect(order()).toEqual(["b", "a", "c"]);
  await key("b", { key: "PageDown", ctrlKey: true, shiftKey: true });
  expect(order()).toEqual(["a", "b", "c"]);
  await key("b", { key: "ArrowRight", altKey: true, shiftKey: true });
  expect(order()).toEqual(["a", "c", "b"]);
  expect(document.activeElement).toBe(btn("b"));
  await key("b", { key: "PageUp", ctrlKey: true, shiftKey: true });
  expect(order()).toEqual(["a", "b", "c"]);
});

it("the tab context menu moves the tab left / right and closes it", async () => {
  const { el, btn, order } = await renderLive();
  const menu = async (id: string, item: string) => {
    await act(async () => void el.querySelector(`[data-tab-id="${id}"]`)!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 })));
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(items.map((i) => i.textContent).slice(0, 3)).toEqual(["Move left", "Move right", "Close tab"]);
    await act(async () => items.find((i) => i.textContent === item)!.click());
  };
  await menu("b", "Move right");
  expect(order()).toEqual(["a", "c", "b"]);
  expect(document.activeElement).toBe(btn("b"));
  await menu("b", "Move left");
  expect(order()).toEqual(["a", "b", "c"]);
  await menu("a", "Close tab");
  expect(order()).toEqual(["b", "c"]);
  expect(document.activeElement).toBe(btn("b"));
  await menu("b", "Close tab");
  expect(order()).toEqual(["c"]);
  expect(document.activeElement).toBe(btn("c"));
});

it("Escape on the tab context menu returns focus to that tab", async () => {
  const { el, btn } = await renderLive();
  for (const id of ["b", "c"]) {
    btn("b").focus();
    await act(async () => void el.querySelector(`[data-tab-id="${id}"]`)!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 })));
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    // Base UI moves focus into the menu on the next animation frame (jsdom: a 16 ms timer); without the wait the result depends on machine speed.
    await act(async () => new Promise<void>((r) => requestAnimationFrame(() => r())));
    expect(document.querySelector('[role="menu"]')!.contains(document.activeElement)).toBe(true);
    await act(async () => void (document.activeElement ?? document).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await act(async () => {});
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(btn(id));
  }
});

it("first and last tab: the move items that do nothing are disabled", async () => {
  const { el } = await renderLive();
  await act(async () => void el.querySelector('[data-tab-id="a"]')!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 })));
  const disabled = (t: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.textContent === t)!.getAttribute("aria-disabled");
  expect(disabled("Move left")).toBe("true");
  expect(disabled("Move right")).not.toBe("true");
});

it("the sidebar toggle left of the tabs shows a sidebar icon (not OpenCode's Home grid-plus) and toggles the sessions sidebar", async () => {
  const onHome = vi.fn();
  const { el } = await render({ onHome, home: true });
  const home = el.querySelector<HTMLElement>('[data-testid="tab-home"]')!;
  expect(home.getAttribute("aria-label")).toBe("Toggle sidebar");
  expect(home.querySelector("svg")!.getAttribute("class")).toMatch(/\blucide-panel-left\b/);
  expect(home.getAttribute("aria-pressed")).toBe("true");
  expect(home.compareDocumentPosition(el.querySelector('[data-testid="tab-strip"]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await act(async () => home.click());
  expect(onHome).toHaveBeenCalled();
});

it("right click on a session tab opens the session menu; Delete is disabled while it runs; the new-session tab has only the tab items", async () => {
  const { tab, onAction } = await render();
  const menu = async (id: string) => {
    await act(async () => void tab(id).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })));
    return document.querySelector<HTMLElement>('[role="menu"]');
  };
  expect((await menu("c"))!.textContent).toBe("Move leftMove rightClose tabRenameArchiveQuick compactDelete…");
  await act(async () => document.querySelector<HTMLElement>('[data-testid="action-archive"]')!.click());
  expect(onAction).toHaveBeenLastCalledWith("c", "archive");
  expect((await menu("a"))!.querySelector('[data-testid="action-delete"]')!.getAttribute("aria-disabled")).toBe("true");
  await act(async () => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect((await menu(NEW_TAB))!.textContent).toBe("Move leftMove rightClose tab");
  await act(async () => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
});

it("double click on a tab title asks to rename; the renaming tab edits its title in place", async () => {
  const { tab, onAction, onRenamed } = await render({ renaming: "d" });
  await act(async () => void tab("c").querySelector('[role="tab"]')!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
  expect(onAction).toHaveBeenLastCalledWith("c", "rename-inline");
  const input = tab("d").querySelector<HTMLInputElement>('[data-testid="rename-input"]')!;
  expect(input.value).toBe("Old");
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    set.call(input, "  Newer ");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => void input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(onRenamed).toHaveBeenCalledWith("d", "Newer");
});

it("a tab with no transcript yet does not rename on double click", async () => {
  const { tab, onAction } = await render({ info: (id) => ({ ...INFO[id]!, transcript: false }) });
  await act(async () => void tab("c").querySelector('[role="tab"]')!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
  expect(onAction).not.toHaveBeenCalled();
});

it("a tab switch re-renders only the tabs that lose or get the selection (GH-51)", async () => {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const onClose = vi.fn();
  // App passes new closures and new info objects on every render.
  const show = (activeId: string) =>
    act(async () =>
      root!.render(
        <TabsBar tabs={["a", "b", "c", "d"]} activeId={activeId} info={(id) => ({ ...INFO[id]! })} onSelect={() => {}} onClose={(id) => onClose(id)} onMove={() => {}} onMoveGroup={() => {}} onMoveGroupTo={() => {}} onNew={() => {}} onAction={() => {}} onRenamed={() => {}} />,
      ),
    );
  await show("c");
  tabRenders.n = 0;
  await show("a");
  // Each group chip has a ContextMenu.Root too (Close group), and it re-renders with the bar: only the tabs are memoised.
  expect(tabRenders.n - el.querySelectorAll('[data-testid="tab-group-chip"]').length).toBe(2);
  // A tab that did not re-render still closes with the latest handler.
  await act(async () => el.querySelector<HTMLElement>('[data-tab-id="b"] [data-testid="tab-close"]')!.click());
  expect(onClose).toHaveBeenCalledWith("b");
});

// GH-109: project groups
const chip = (el: HTMLElement, cwd: string) => el.querySelector<HTMLElement>(`[data-group-chip="${cwd}"]`)!;
const key = (e: HTMLElement, k: string, o: KeyboardEventInit = {}) => act(async () => void e.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, ...o })));

it("a chip per project with two or more projects; none with one", async () => {
  const { el } = await render();
  expect([...el.querySelectorAll("[data-group-chip]")].map((c) => c.textContent)).toEqual(["web1", "docs1", "api2"]);
  await act(async () => root!.unmount());
  const one = await render({ tabs: ["c", "d"] });
  expect(one.el.querySelector("[data-group-chip]")).toBeNull();
});

it("chip click collapses the group, persists, and a reload keeps it; a running tab shows its icon on the chip", async () => {
  localStorage.removeItem("claude-ui.tab-groups-collapsed");
  let r = await render();
  expect(chip(r.el, "/home/u/web").getAttribute("aria-expanded")).toBe("true");
  await act(async () => chip(r.el, "/home/u/web").click());
  expect(chip(r.el, "/home/u/web").getAttribute("aria-expanded")).toBe("false");
  expect(r.el.querySelector('[data-tab-id="a"]')).toBeNull();
  expect(chip(r.el, "/home/u/web").querySelector('[data-icon="running"]')).not.toBeNull();
  expect(chip(r.el, "/home/u/api").querySelector("[data-icon]")).toBeNull();
  await act(async () => root!.unmount());
  r = await render();
  expect(chip(r.el, "/home/u/web").getAttribute("aria-expanded")).toBe("false");
  expect(r.el.querySelector('[data-tab-id="a"]')).toBeNull();
  expect(r.tab("c")).not.toBeNull();
  await act(async () => chip(r.el, "/home/u/web").click());
  expect(r.tab("a")).not.toBeNull();
});

it("chip is a focusable button; Enter and Space toggle it (native click)", async () => {
  const { el } = await render();
  const c = chip(el, "/home/u/docs");
  expect(c.tagName).toBe("BUTTON");
  expect(c.tabIndex).toBe(0);
});

it("Alt+Shift+Arrow on a chip moves its group; a tab does not move across groups", async () => {
  const { el, onMoveGroup, onMove } = await render();
  await key(chip(el, "/home/u/docs"), "ArrowLeft", { altKey: true, shiftKey: true });
  expect(onMoveGroup).toHaveBeenCalledWith("/home/u/docs", -1);
  await key(el.querySelector<HTMLElement>('[data-tab-id="a"] [role="tab"]')!, "ArrowRight", { altKey: true, shiftKey: true });
  expect(onMove).not.toHaveBeenCalled();
});

it("a collapsed group with a needs-input tab shows the alert icon on its chip", async () => {
  localStorage.removeItem("claude-ui.tab-groups-collapsed");
  const { el } = await render();
  await act(async () => chip(el, "/home/u/docs").click());
  expect(chip(el, "/home/u/docs").querySelector('[data-icon="needs_input"]')).not.toBeNull();
});

it("chip drag moves the group onto the dropped-on chip's slot", async () => {
  const { el, onMoveGroupTo } = await render();
  const data = new Map<string, string>();
  const dt = { setData: (k: string, v: string) => data.set(k, v), getData: (k: string) => data.get(k) ?? "", types: [] as string[], effectAllowed: "", dropEffect: "" };
  const fire = (target: HTMLElement, type: string) => act(async () => void target.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { dataTransfer: dt })));
  await fire(chip(el, "/home/u/api"), "dragstart");
  dt.types = [...data.keys()];
  await fire(chip(el, "/home/u/web"), "drop");
  expect(onMoveGroupTo).toHaveBeenCalledWith("/home/u/api", "/home/u/web");
});

it("collapsing the active tab's group activates the nearest visible tab after it, else before; the last visible group keeps its active tab shown", async () => {
  localStorage.removeItem("claude-ui.tab-groups-collapsed");
  function Live({ start }: { start: string }) {
    const [active, setActive] = useState(start);
    return <TabsBar tabs={["a", "b", "c", "d"]} activeId={active} info={(id) => INFO[id]!} onSelect={setActive} onClose={() => {}} onMove={() => {}} onMoveGroup={() => {}} onMoveGroupTo={() => {}} onNew={() => {}} onAction={() => {}} onRenamed={() => {}} />;
  }
  const mount = async (start: string) => {
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(<Live start={start} />));
    return el;
  };
  const selected = (el: HTMLElement) => el.querySelector('[aria-selected="true"]')!.closest("[data-tab-id]")!.getAttribute("data-tab-id");
  let el = await mount("b");
  await act(async () => chip(el, "/home/u/docs").click());
  expect(selected(el)).toBe("c");
  await act(async () => root!.unmount());
  localStorage.removeItem("claude-ui.tab-groups-collapsed");
  el = await mount("c");
  await act(async () => chip(el, "/home/u/api").click());
  expect(selected(el)).toBe("b");
  // Everything else collapsed: the active tab stays visible.
  await act(async () => chip(el, "/home/u/docs").click());
  await act(async () => chip(el, "/home/u/web").click());
  expect(el.querySelector('[data-tab-id="a"]')).not.toBeNull();
  expect(el.querySelector('[data-tab-id="b"]')).toBeNull();
});

it("a tab that becomes active inside a collapsed group expands the group", async () => {
  localStorage.setItem("claude-ui.tab-groups-collapsed", JSON.stringify(["/home/u/docs"]));
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const show = (activeId: string) => act(async () => root!.render(<TabsBar tabs={["a", "b", "c"]} activeId={activeId} info={(id) => INFO[id]!} onSelect={() => {}} onClose={() => {}} onMove={() => {}} onMoveGroup={() => {}} onMoveGroupTo={() => {}} onNew={() => {}} onAction={() => {}} onRenamed={() => {}} />));
  await show("a");
  expect(el.querySelector('[data-tab-id="b"]')).toBeNull();
  await show("b");
  expect(el.querySelector('[data-tab-id="b"]')).not.toBeNull();
  expect(chip(el, "/home/u/docs").getAttribute("aria-expanded")).toBe("true");
  expect(localStorage.getItem("claude-ui.tab-groups-collapsed")).toBe("[]");
});

it("useGroupedTabs regroups an interleaved stored list (App uses it for its tab state)", async () => {
  const cwds: Record<string, string> = { a1: "/a", b1: "/b", a2: "/a" };
  let seen: string[] = [];
  function H() {
    const [t, set] = useState(["a1", "b1", "a2"]);
    useGroupedTabs(t, set, (id) => cwds[id]);
    seen = t;
    return null;
  }
  const el = document.createElement("div");
  root = createRoot(el);
  await act(async () => root!.render(<H />));
  expect(seen).toEqual(["a1", "a2", "b1"]);
});

it("useGroupedTabs leaves the list alone while not ready, and regroups once ready (GH-196)", async () => {
  const cwds: Record<string, string> = { a1: "/a", b1: "/b", a2: "/a" };
  let seen: string[] = [];
  function H({ ready }: { ready: boolean }) {
    const [t, set] = useState(["a1", "b1", "a2"]);
    useGroupedTabs(t, set, (id) => cwds[id], ready);
    seen = t;
    return null;
  }
  const el = document.createElement("div");
  root = createRoot(el);
  await act(async () => root!.render(<H ready={false} />));
  expect(seen).toEqual(["a1", "b1", "a2"]);
  await act(async () => root!.render(<H ready={true} />));
  expect(seen).toEqual(["a1", "a2", "b1"]);
});

it("the pinned Focus tab comes first with the number of waiting sessions, cannot be closed, and selects the page (GH-159)", async () => {
  const { el, tab, onSelect, onClose } = await render({ focus: { count: 3 } });
  const strip = el.querySelector('[data-testid="tab-strip"]')!;
  expect(strip.firstElementChild!.getAttribute("data-testid")).toBe("focus-tab");
  const focus = tab("focus");
  expect(focus.textContent).toBe("Focus3");
  expect(focus.querySelector('[role="tab"]')!.getAttribute("aria-label")).toBe("Focus, 3 sessions need input");
  // The count has a shape (alert icon) and a number, not only a color.
  expect(focus.querySelector(".lucide-circle-alert")).not.toBeNull();
  expect(focus.querySelector('[data-testid="tab-close"]')).toBeNull();
  await act(async () => focus.querySelector<HTMLElement>('[role="tab"]')!.click());
  expect(onSelect).toHaveBeenCalledWith("focus");
  await act(async () => focus.querySelector<HTMLElement>('[role="tab"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true })));
  expect(onClose).not.toHaveBeenCalled();
});

it("Focus shows no badge at 0, is selected while the page shows, and the arrow keys reach it from the first tab (GH-159)", async () => {
  const { el, tab, onSelect } = await render({ focus: { count: 0 }, activeId: "focus" });
  expect(tab("focus").textContent).toBe("Focus");
  expect(tab("focus").querySelector('[role="tab"]')!.getAttribute("aria-selected")).toBe("true");
  expect(el.querySelector('[data-testid="tab-close-active"]')).toBeNull();
  const first = tab("a").querySelector<HTMLElement>('[role="tab"]')!;
  await act(async () => first.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })));
  expect(onSelect).toHaveBeenCalledWith("focus");
});

it("without a Focus prop there is no Focus tab (GH-159)", async () => {
  const { el } = await render();
  expect(el.querySelector('[data-testid="focus-tab"]')).toBeNull();
});

// GH-209: phone switcher rows close on a left swipe (touch and pen only), a click after a swipe selects nothing.
const swipeRows = () => [...document.querySelectorAll<HTMLElement>("[role=option]")];
let now = 0;
const tick = (ms: number) => ((now += ms), vi.spyOn(performance, "now").mockReturnValue(now));
const touch = (target: Element, type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel", x: number, y = 0, pointerType = "touch") =>
  act(async () => void target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerType, pointerId: 7, clientX: x, clientY: y, isPrimary: true } as PointerEventInit)));
/** A finger from (0,0) by (dx, dy) over `ms`, in 16 ms steps, then lifted. */
async function swipeBy(target: Element, dx: number, ms = 600, dy = 0, pointerType = "touch", y0 = 100) {
  tick(1000);
  await touch(target, "pointerdown", 0, y0, pointerType);
  const n = Math.max(1, Math.round(ms / 16));
  for (let i = 1; i <= n; i++) {
    tick(ms / n);
    await touch(target, "pointermove", (dx * i) / n, y0 + (dy * i) / n, pointerType);
  }
  tick(1);
  await touch(target, "pointerup", dx, y0 + dy, pointerType);
}
const shift = (row: Element) => parseFloat(/-?[\d.]+/.exec((row as HTMLElement).style.transform)?.[0] ?? "0");
async function openList(props: Partial<Parameters<typeof TabsBar>[0]> = {}) {
  const r = await render(props);
  await act(async () => r.el.querySelector<HTMLElement>('[data-testid="tab-switcher"]')!.click());
  for (const row of swipeRows()) row.getBoundingClientRect = () => ({ width: 300, height: 44, left: 0, top: 0, right: 300, bottom: 44, x: 0, y: 0, toJSON() {} });
  return r;
}
const wait = (ms: number) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));

it("phone: a left swipe past the threshold closes the row's tab; the list stays open and nothing is selected", async () => {
  const { onSwipeClose, onSelect } = await openList({ onSwipeClose: vi.fn() });
  await swipeBy(swipeRows()[1]!, -200);
  await wait(500);
  expect(onSwipeClose).toHaveBeenCalledExactlyOnceWith("b");
  expect(onSelect).not.toHaveBeenCalled();
  expect(swipeRows().length).toBe(5);
});

it("phone: a swipe shows the row following the finger, 'Close' behind it, and fades it", async () => {
  await openList({ onSwipeClose: vi.fn() });
  const row = swipeRows()[1]!;
  tick(1000);
  await touch(row, "pointerdown", 0);
  for (const x of [-6, -20, -60, -100]) (tick(30), await touch(row, "pointermove", x));
  expect(shift(row)).toBe(-90);
  expect(Number(row.style.opacity)).toBeLessThan(1);
  expect(row.parentElement!.textContent).toContain("Close");
  await touch(row, "pointercancel", -100);
  await wait(300);
  expect(shift(row)).toBe(0);
});

it("phone: a right swipe moves the row 16px at most, closes nothing, selects nothing and springs back", async () => {
  const { onSwipeClose, onSelect } = await openList({ onSwipeClose: vi.fn() });
  const row = swipeRows()[1]!;
  tick(1000);
  await touch(row, "pointerdown", 0);
  for (const x of [20, 80, 200]) (tick(30), await touch(row, "pointermove", x));
  expect(shift(row)).toBeGreaterThan(0);
  expect(shift(row)).toBeLessThanOrEqual(16);
  tick(1);
  await touch(row, "pointerup", 200);
  await act(async () => row.click());
  await wait(300);
  expect(shift(row)).toBe(0);
  expect(onSwipeClose).not.toHaveBeenCalled();
  expect(onSelect).not.toHaveBeenCalled();
});

it("phone: a fast left flick closes", async () => {
  const { onSwipeClose } = await openList({ onSwipeClose: vi.fn() });
  await swipeBy(swipeRows()[2]!, -45, 50);
  await wait(500);
  expect(onSwipeClose).toHaveBeenCalledWith("c");
});

it("phone: a click right after a swipe does not select the row", async () => {
  const { onSelect } = await openList({ onSwipeClose: vi.fn() });
  const row = swipeRows()[1]!;
  await swipeBy(row, -30, 800);
  await act(async () => row.click());
  expect(onSelect).not.toHaveBeenCalled();
});

it("phone: a vertical drag on a row is left to the browser: nothing closes", async () => {
  const { onSwipeClose, onSelect } = await openList({ onSwipeClose: vi.fn() });
  await swipeBy(swipeRows()[1]!, -30, 400, 120);
  expect(shift(swipeRows()[1]!)).toBe(0);
  expect(onSwipeClose).not.toHaveBeenCalled();
  expect(onSelect).not.toHaveBeenCalled();
});

it("phone: a mouse drag on a row does nothing", async () => {
  const { onSwipeClose } = await openList({ onSwipeClose: vi.fn() });
  await swipeBy(swipeRows()[1]!, -250, 600, 0, "mouse");
  await wait(300);
  expect(onSwipeClose).not.toHaveBeenCalled();
  expect(shift(swipeRows()[1]!)).toBe(0);
});

it("phone: the Focus row never swipes away and has no handlers", async () => {
  const { onSwipeClose } = await openList({ focus: { count: 2 }, onSwipeClose: vi.fn() });
  const focus = swipeRows()[0]!;
  expect(focus.textContent).toContain("Focus");
  await swipeBy(focus, -250);
  await wait(300);
  expect(onSwipeClose).not.toHaveBeenCalled();
  expect(shift(focus)).toBe(0);
});

it("phone: Delete on a row of the open list closes its tab and keeps the list open; rows are labelled", async () => {
  const { onSwipeClose } = await openList({ onSwipeClose: vi.fn() });
  const row = swipeRows()[3]!;
  expect(row.getAttribute("aria-keyshortcuts")).toBe("Delete");
  await act(async () => void row.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true })));
  expect(onSwipeClose).toHaveBeenCalledWith("d");
  expect(swipeRows().length).toBe(5);
});

it("phone: the list stays open when a close changes the active tab", async () => {
  function Host() {
    const [tabs, setTabs] = useState(["a", "b", "c", "d"]);
    const [active, setActive] = useState("c");
    return (
      <TabsBar tabs={tabs} activeId={active} info={(id) => INFO[id]!} onSelect={setActive} onClose={() => {}} onMove={() => {}} onMoveGroup={() => {}} onMoveGroupTo={() => {}} onNew={() => {}} onAction={() => {}} onRenamed={() => {}}
        onSwipeClose={(id) => { const r = closeTab(tabs, id, active); setTabs(r.tabs); setActive(r.active!); }} />
    );
  }
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<Host />));
  await act(async () => el.querySelector<HTMLElement>('[data-testid="tab-switcher"]')!.click());
  for (const row of swipeRows()) row.getBoundingClientRect = () => ({ width: 300, height: 44, left: 0, top: 0, right: 300, bottom: 44, x: 0, y: 0, toJSON() {} });
  await swipeBy(swipeRows()[2]!, -200);
  await wait(500);
  expect(swipeRows().map((r) => r.textContent)).toEqual(["Fix loginwebrunning", "Docsdocsneeds input", "AOldapiclosed"]);
  expect(el.querySelector('[data-testid="tab-switcher"] .truncate')!.textContent).toBe("Old");
});

// GH-209 C2: a vertical swipe on the switcher button (not the list) goes to the next / previous tab, no wrap.
const trigger = (el: Element) => el.querySelector<HTMLElement>('[data-testid="tab-switcher"]')!;

it("phone: swiping up on the switcher button selects the next tab, down the previous", async () => {
  const { el, onSelect } = await render();
  await swipeBy(trigger(el), 0, 300, -40);
  expect(onSelect).toHaveBeenLastCalledWith("d");
  await swipeBy(trigger(el), 0, 300, 40);
  expect(onSelect).toHaveBeenLastCalledWith("b");
  expect(onSelect).toHaveBeenCalledTimes(2);
  expect(swipeRows().length).toBe(0);
});

it("phone: the Focus tab comes first in the order; no wrap at either end", async () => {
  const onSelect = vi.fn();
  const { el } = await render({ focus: { count: 0 }, activeId: "a", onSelect });
  await swipeBy(trigger(el), 0, 300, 40);
  expect(onSelect).toHaveBeenLastCalledWith("focus");
  onSelect.mockClear();
  await act(async () => root!.render(<TabsBar tabs={["a", "b", "c", "d", NEW_TAB]} activeId="focus" focus={{ count: 0 }} info={(id) => INFO[id]!} onSelect={onSelect} onClose={() => {}} onMove={() => {}} onMoveGroup={() => {}} onMoveGroupTo={() => {}} onNew={() => {}} onAction={() => {}} onRenamed={() => {}} />));
  await swipeBy(trigger(el), 0, 300, 40);
  expect(onSelect).not.toHaveBeenCalled();
  await act(async () => root!.render(<TabsBar tabs={["a", "b", "c", "d", NEW_TAB]} activeId={NEW_TAB} info={(id) => INFO[id]!} onSelect={onSelect} onClose={() => {}} onMove={() => {}} onMoveGroup={() => {}} onMoveGroupTo={() => {}} onNew={() => {}} onAction={() => {}} onRenamed={() => {}} />));
  await swipeBy(trigger(el), 0, 300, -60);
  expect(onSelect).not.toHaveBeenCalled();
});

// GH-507: the title follows the finger past the old 12 px clamp, then settles in one transition (none under reduced motion).
it("phone: the switcher title follows the finger, then settles with one transition on a commit and on a spring-back", async () => {
  const { el, onSelect } = await render();
  trigger(el).getBoundingClientRect = () => ({ width: 300, height: 44, left: 0, top: 0, right: 300, bottom: 44, x: 0, y: 0, toJSON() {} });
  const title = el.querySelector<HTMLElement>('[data-slot="tab-switcher-title"]')!.parentElement!;
  tick(1000);
  await touch(trigger(el), "pointerdown", 0, 100);
  for (const y of [95, 85, 70]) (tick(100), await touch(trigger(el), "pointermove", 0, y));
  expect(title.style.transform).toBe("translateY(-20px)");
  expect(title.style.transition).toBe("none");
  tick(100);
  await touch(trigger(el), "pointermove", 0, 60);
  tick(100);
  await touch(trigger(el), "pointerup", 0, 60);
  expect(onSelect).toHaveBeenCalledExactlyOnceWith("d");
  expect(title.style.transform).toBe("");
  expect(title.style.transition).toBe("transform 200ms ease-out");
  await swipeBy(trigger(el), 0, 400, 18);
  expect(onSelect).toHaveBeenCalledTimes(1);
  expect(title.style.transform).toBe("");
  expect(title.style.transition).toBe("transform 200ms ease-out");
  const mm = window.matchMedia;
  window.matchMedia = (() => ({ matches: true })) as never;
  try {
    await swipeBy(trigger(el), 0, 300, -40);
    expect(title.style.transition).toBe("none");
  } finally {
    window.matchMedia = mm;
  }
});

it("phone: a 4px touch on the switcher button selects nothing, and the tap's mousedown opens the list", async () => {
  const { el, onSelect } = await render();
  await swipeBy(trigger(el), 0, 60, -4);
  expect(onSelect).not.toHaveBeenCalled();
  // A tap ends with the compatibility mousedown, which is what opens base-ui's Select.
  await act(async () => void trigger(el).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 })));
  await wait(60);
  expect(swipeRows().length).toBe(5);
});

it("phone: a swipe that starts in the top 16px of the page is not ours; a horizontal one does nothing", async () => {
  const { el, onSelect, onClose } = await render();
  await swipeBy(trigger(el), 0, 300, -40, "touch", 8);
  expect(onSelect).not.toHaveBeenCalled();
  await swipeBy(trigger(el), 60, 300, 0);
  expect(onSelect).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  expect(swipeRows().length).toBe(0);
});

it("phone: a mouse drag on the switcher button does not switch tabs", async () => {
  const { el, onSelect } = await render();
  await swipeBy(trigger(el), 0, 300, -40, "mouse");
  expect(onSelect).not.toHaveBeenCalled();
});

it("phone: the switcher button has touch-action none and a non-passive touchmove that cancels the scroll, except from the top 16px", async () => {
  const add = vi.spyOn(HTMLElement.prototype, "addEventListener");
  const { el } = await render();
  const t = trigger(el);
  expect(t.className).toMatch(/touch-none/);
  expect(add.mock.calls.some(([type, , o]) => type === "touchmove" && (o as AddEventListenerOptions)?.passive === false)).toBe(true);
  add.mockRestore();
  const fire = (type: string, y: number) => {
    const e = new Event(type, { bubbles: true, cancelable: true });
    Object.assign(e, { touches: [{ clientX: 0, clientY: y }] });
    t.dispatchEvent(e);
    return e;
  };
  expect(fire("touchstart", 100).defaultPrevented).toBe(false);
  expect(fire("touchmove", 90).defaultPrevented).toBe(true);
  const uncancelable = new Event("touchmove", { bubbles: true, cancelable: false });
  t.dispatchEvent(uncancelable);
  expect(uncancelable.defaultPrevented).toBe(false);
  fire("touchstart", 8);
  expect(fire("touchmove", 40).defaultPrevented).toBe(false);
});

it("phone: a row's touchmove is cancelled only after the horizontal lock, never when the list scrolls", async () => {
  await openList({ onSwipeClose: vi.fn() });
  const row = swipeRows()[1]!;
  const move = () => {
    const e = new Event("touchmove", { bubbles: true, cancelable: true });
    row.dispatchEvent(e);
    return e.defaultPrevented;
  };
  tick(1000);
  await touch(row, "pointerdown", 0, 100);
  expect(move()).toBe(false);
  await touch(row, "pointermove", -4, 101);
  await touch(row, "pointermove", -40, 102);
  expect(move()).toBe(true);
  await touch(row, "pointercancel", -40, 102);
  tick(1000);
  await touch(row, "pointerdown", 0, 100);
  await touch(row, "pointermove", 2, 140);
  expect(move()).toBe(false);
});

it("phone: the slide-out of a swipe closes with the latest onSwipeClose, not the one of the render that started it", async () => {
  const stale = vi.fn();
  const latest = vi.fn();
  const handlers = { onSelect: () => {}, onClose: () => {}, onMove: () => {}, onMoveGroup: () => {}, onMoveGroupTo: () => {}, onNew: () => {}, onAction: () => {}, onRenamed: () => {} };
  const view = (cb: (id: string) => void) => <TabsBar {...handlers} tabs={["a", "b", "c", "d", NEW_TAB]} activeId="c" info={(id) => INFO[id]!} onSwipeClose={cb} />;
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(view(stale)));
  await act(async () => trigger(el).click());
  for (const row of swipeRows()) row.getBoundingClientRect = () => ({ width: 300, height: 44, left: 0, top: 0, right: 300, bottom: 44, x: 0, y: 0, toJSON() {} });
  await swipeBy(swipeRows()[0]!, -200);
  await act(async () => root!.render(view(latest)));
  await wait(500);
  expect(stale).not.toHaveBeenCalled();
  expect(latest).toHaveBeenCalledExactlyOnceWith("a");
});

// GH-209 review fixes.
const SIZE_BOX = () => ({ width: 300, height: 44, left: 0, top: 0, right: 300, bottom: 44, x: 0, y: 0, toJSON() {} });
const stdHandlers = { onSelect: () => {}, onClose: () => {}, onMove: () => {}, onMoveGroup: () => {}, onMoveGroupTo: () => {}, onNew: () => {}, onAction: () => {}, onRenamed: () => {} };

it("phone: pointer moves after a finished swipe do not run it again (no blocked click, no repeated close); a short slow swipe springs back", async () => {
  const { onSwipeClose, onSelect } = await openList({ onSwipeClose: vi.fn() });
  await swipeBy(swipeRows()[0]!, -200);
  await touch(swipeRows()[0]!, "pointermove", -210, 100, "mouse");
  await touch(swipeRows()[0]!, "pointermove", -220, 100, "pen");
  await wait(600);
  expect(onSwipeClose).toHaveBeenCalledExactlyOnceWith("a");
  await swipeBy(swipeRows()[1]!, -30, 800);
  await wait(300);
  expect(shift(swipeRows()[1]!)).toBe(0);
  expect(onSwipeClose).toHaveBeenCalledTimes(1);
  now += 2000;
  tick(0);
  await touch(swipeRows()[1]!, "pointermove", -50, 100, "mouse");
  await act(async () => swipeRows()[2]!.click());
  expect(onSelect).toHaveBeenCalledWith("c");
});

it("phone: a second finger does not drive the first finger's swipe", async () => {
  const { onSwipeClose } = await openList({ onSwipeClose: vi.fn() });
  const row = swipeRows()[1]!;
  tick(1000);
  await touch(row, "pointerdown", 0, 100);
  tick(30);
  await touch(row, "pointermove", -15, 100);
  const other = (type: string, x: number) => act(async () => void row.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "touch", pointerId: 8, isPrimary: false, clientX: x, clientY: 100 } as PointerEventInit)));
  await other("pointermove", -250);
  tick(1);
  await other("pointerup", -250);
  await wait(500);
  expect(onSwipeClose).not.toHaveBeenCalled();
});

it("phone: a second finger on the switcher button does not leave its title shifted", async () => {
  const { el } = await render();
  const t = trigger(el);
  tick(1000);
  await touch(t, "pointerdown", 0, 100);
  tick(30);
  await touch(t, "pointermove", 0, 85);
  tick(30);
  await touch(t, "pointermove", 0, 80);
  await act(async () => void t.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch", pointerId: 8, isPrimary: false, clientX: 0, clientY: 100 } as PointerEventInit)));
  tick(1);
  await touch(t, "pointerup", 0, 80);
  await wait(100);
  const title = t.querySelector<HTMLElement>(".flex.min-w-0.flex-col")!;
  expect(parseFloat(/-?[\d.]+/.exec(title.style.transform)?.[0] ?? "0")).toBe(0);
});

it("phone: a short horizontal move on the switcher button also blocks the tap's open", async () => {
  const { el } = await render();
  await swipeBy(trigger(el), 14, 200, 1);
  await act(async () => void trigger(el).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 })));
  await wait(60);
  expect(swipeRows().length).toBe(0);
});

function ListHost() {
  const [tabs, setTabs] = useState(["a", "b", "c", "d"]);
  const [active, setActive] = useState("a");
  return <TabsBar {...stdHandlers} tabs={tabs} activeId={active} info={(id) => INFO[id]!} onSelect={setActive} onSwipeClose={(id) => { const r = closeTab(tabs, id, active); setTabs(r.tabs); setActive(r.active!); }} />;
}

it("phone: Delete on a row moves the focus to the next row (else the previous one) when the tab is really removed", async () => {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<ListHost />));
  await act(async () => trigger(el).click());
  await wait(50);
  const del = (row: Element) => act(async () => void row.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true })));
  let rows = swipeRows();
  await act(async () => rows[1]!.focus());
  const next = rows[2]!;
  await del(rows[1]!);
  await wait(50);
  expect(swipeRows().length).toBe(3);
  expect(document.activeElement).toBe(next);
  // The list's own highlight follows: one ArrowDown moves one row, ArrowUp comes back.
  const arrow = (k: string) => act(async () => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })));
  const texts = () => swipeRows().map((r) => r.textContent);
  await arrow("ArrowDown");
  expect(document.activeElement).toBe(swipeRows()[2]);
  await arrow("ArrowUp");
  expect(document.activeElement).toBe(swipeRows()[1]);
  expect(texts().length).toBe(3);
  rows = swipeRows();
  const last = rows[2]!;
  await act(async () => last.focus());
  const before = rows[1]!;
  await del(last);
  await wait(50);
  expect(document.activeElement).toBe(before);
});

it("Delete on the chip of a one-tab group leaves the focus on a control", async () => {
  function Host() {
    const [tabs, setTabs] = useState(["a", "b", "c"]);
    return <TabsBar {...stdHandlers} tabs={tabs} activeId="a" info={(id) => ({ ...INFO[id]!, group: INFO[id]!.cwd })} onCloseGroup={(_, ids) => setTabs((t) => t.filter((x) => !ids.includes(x)))} />;
  }
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<Host />));
  const chip = el.querySelector<HTMLElement>('[data-group-chip="/home/u/docs"]')!;
  await act(async () => chip.focus());
  await act(async () => void chip.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true })));
  await wait(30);
  expect(el.querySelector('[data-group-chip="/home/u/docs"]')).toBeNull();
  expect(document.activeElement).not.toBe(document.body);
});

// GH-359: tab context menu commands.
const ctxMenu = async (el: ParentNode, id: string) => {
  await act(async () => void el.querySelector(`[data-tab-id="${id}"]`)!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 })));
  return document.querySelector<HTMLElement>('[role="menu"]')!;
};
const itemOf = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.textContent === label)!;
const closeMenu = () => act(async () => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));

it("GH-359 the tab menu lists the close block, reopen, pin, copy and reveal, in sections", async () => {
  const { el } = await render({ onTabCommand: vi.fn(), canReopen: true });
  const m = await ctxMenu(el, "c");
  expect([...m.querySelectorAll('[role="menuitem"]')].map((i) => i.textContent)).toEqual(["Move left", "Move right", "Close tab", "Close others", "Close to the right", "Close all", "Reopen closed tab", "Pin tab", "Copy session ID", "Copy cwd path", "Reveal in sidebar", "Rename", "Archive", "Quick compact", "Delete…"]);
  expect(m.querySelectorAll('[role="separator"]')).toHaveLength(5);
  await closeMenu();
});

it("GH-359 each new item calls onTabCommand with the tab id and command", async () => {
  const onTabCommand = vi.fn();
  const { el } = await render({ onTabCommand, canReopen: true });
  for (const [label, cmd] of [["Close others", "closeOthers"], ["Close to the right", "closeRight"], ["Close all", "closeAll"], ["Reopen closed tab", "reopen"], ["Copy session ID", "copyId"], ["Copy cwd path", "copyCwd"], ["Reveal in sidebar", "reveal"]] as const) {
    await ctxMenu(el, "b");
    await act(async () => itemOf(label).click());
    expect(onTabCommand).toHaveBeenLastCalledWith("b", cmd);
  }
});

it("GH-359 Close to the right is disabled on the last tab, Reopen without canReopen, Copy cwd without a cwd", async () => {
  const { el } = await render({ tabs: ["a", NEW_TAB], onTabCommand: vi.fn(), info: (id) => (id === "a" ? { ...INFO.a!, cwd: undefined } : INFO[id]!) });
  await ctxMenu(el, NEW_TAB);
  expect(itemOf("Close to the right").getAttribute("aria-disabled")).toBe("true");
  expect(itemOf("Close others").getAttribute("aria-disabled")).not.toBe("true");
  expect(itemOf("Reopen closed tab").getAttribute("aria-disabled")).toBe("true");
  await closeMenu();
  await ctxMenu(el, "a");
  expect(itemOf("Copy cwd path").getAttribute("aria-disabled")).toBe("true");
  expect(itemOf("Close to the right").getAttribute("aria-disabled")).not.toBe("true");
  await closeMenu();
});

it("GH-359 the New session tab has the move and close items only", async () => {
  const { el } = await render({ onTabCommand: vi.fn() });
  const m = await ctxMenu(el, NEW_TAB);
  expect([...m.querySelectorAll('[role="menuitem"]')].map((i) => i.textContent)).toEqual(["Move left", "Move right", "Close tab", "Close others", "Close to the right", "Close all", "Reopen closed tab"]);
  await closeMenu();
});

it("GH-359 Shift+F10 and the ContextMenu key on a focused tab open its menu; Escape returns focus to the tab", async () => {
  const { btn } = await renderLive();
  for (const init of [{ key: "F10", shiftKey: true }, { key: "ContextMenu" }]) {
    btn("c").focus();
    await act(async () => void btn("c").dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })));
    await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
    await act(async () => void (document.activeElement ?? document).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).toBeNull());
    await vi.waitFor(() => expect(document.activeElement).toBe(btn("c")));
  }
});

it("GH-359 F10 alone does not open the menu", async () => {
  const { btn } = await renderLive();
  btn("c").focus();
  await act(async () => void btn("c").dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "F10" })));
  expect(document.querySelector('[role="menu"]')).toBeNull();
});

it("GH-359 a pinned tab is icon only, has no close button, is labelled '<title>, pinned' and comes first in its group", async () => {
  const { el, tab } = await render({ pinned: new Set(["b"]), tabs: ["a", "b", "c"], info: (id) => ({ ...INFO[id]!, cwd: "/home/u/web" }) });
  const ids = [...el.querySelectorAll<HTMLElement>('[data-testid="tab"]')].map((t) => t.dataset.tabId);
  expect(ids).toEqual(["b", "a", "c"]);
  const b = tab("b");
  expect(b.dataset.pinned).toBe("true");
  expect(b.querySelector('[data-testid="tab-close"]')).toBeNull();
  expect(b.textContent).toBe("");
  expect(b.querySelector('[role="tab"]')!.getAttribute("aria-label")).toBe("Docs, pinned, needs input");
  expect(tab("a").querySelector('[data-testid="tab-close"]')).not.toBeNull();
  expect(tab("a").dataset.pinned).toBeUndefined();
});

it("GH-359 a pinned tab's menu offers Unpin tab, an unpinned one Pin tab; each calls onTabCommand", async () => {
  const onTabCommand = vi.fn();
  const { el } = await render({ onTabCommand, pinned: new Set(["a"]) });
  await ctxMenu(el, "a");
  expect(itemOf("Pin tab")).toBeUndefined();
  await act(async () => itemOf("Unpin tab").click());
  expect(onTabCommand).toHaveBeenLastCalledWith("a", "unpin");
  await ctxMenu(el, "b");
  await act(async () => itemOf("Pin tab").click());
  expect(onTabCommand).toHaveBeenLastCalledWith("b", "pin");
});

it("GH-359 Close all is disabled when every tab is pinned; Close others and to the right skip pinned tabs", async () => {
  const { el } = await render({ onTabCommand: vi.fn(), tabs: ["a", "b", "c"], info: (id) => ({ ...INFO[id]!, cwd: "/home/u/web" }), pinned: new Set(["a", "b", "c"]) });
  await ctxMenu(el, "a");
  expect(["Close all", "Close others", "Close to the right"].map((l) => itemOf(l).getAttribute("aria-disabled"))).toEqual(["true", "true", "true"]);
  await closeMenu();
  await root!.unmount();
  const r = await render({ onTabCommand: vi.fn(), tabs: ["a", "b", "c"], info: (id) => ({ ...INFO[id]!, cwd: "/home/u/web" }), pinned: new Set(["c"]) });
  await ctxMenu(r.el, "b");
  expect(itemOf("Close to the right").getAttribute("aria-disabled")).toBe("true");
  expect(itemOf("Close others").getAttribute("aria-disabled")).not.toBe("true");
  await closeMenu();
});

it("GH-359 Move left / right and Alt+Shift+Arrow do not cross the pin boundary", async () => {
  const onMove = vi.fn();
  const { el, tab } = await render({ onMove, onTabCommand: vi.fn(), tabs: ["a", "b", "c"], activeId: "c", info: (id) => ({ ...INFO[id]!, cwd: "/home/u/web" }), pinned: new Set(["a"]) });
  // Strip order: a (pinned), b, c.
  await ctxMenu(el, "b");
  expect(itemOf("Move left").getAttribute("aria-disabled")).toBe("true");
  expect(itemOf("Move right").getAttribute("aria-disabled")).not.toBe("true");
  await closeMenu();
  await ctxMenu(el, "a");
  expect(itemOf("Move right").getAttribute("aria-disabled")).toBe("true");
  await closeMenu();
  const btn = tab("b").querySelector<HTMLElement>('[role="tab"]')!;
  await act(async () => void btn.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", altKey: true, shiftKey: true, bubbles: true, cancelable: true })));
  expect(onMove).not.toHaveBeenCalled();
  await act(async () => void btn.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", altKey: true, shiftKey: true, bubbles: true, cancelable: true })));
  expect(onMove).toHaveBeenCalledWith("b", "c");
});

it("GH-359 Close group skips pinned tabs", async () => {
  const onCloseGroup = vi.fn();
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const info = (id: string) => ({ ...INFO[id]!, cwd: id === "a" || id === "b" ? "/home/u/web" : "/home/u/api" });
  await act(async () => root!.render(<SideLabel value={() => undefined}><TabsBar tabs={["a", "b", "c"]} activeId="c" info={info} pinned={new Set(["a"])} onCloseGroup={onCloseGroup} onSelect={() => {}} onClose={() => {}} onMove={() => {}} onMoveGroup={() => {}} onMoveGroupTo={() => {}} onNew={() => {}} onAction={() => {}} onRenamed={() => {}} /></SideLabel>));
  await act(async () => void el.querySelector('[data-group-chip="/home/u/web"]')!.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, button: 1 })));
  expect(onCloseGroup).toHaveBeenCalledWith("/home/u/web", ["b"]);
});

it("GH-359 Close others focuses the kept (clicked) tab even when a pinned tab of another group would take over", async () => {
  function Host() {
    const [tabs, setTabs] = useState(["a", "b", "c"]);
    return <TabsBar tabs={tabs} activeId="a" pinned={new Set(["b"])} info={(id) => ({ ...INFO[id]!, cwd: id === "a" ? "/home/u/web" : "/home/u/api" })} onSelect={() => {}} onClose={() => {}} onMove={() => {}} onMoveGroup={() => {}} onMoveGroupTo={() => {}} onNew={() => {}} onAction={() => {}} onRenamed={() => {}} onTabCommand={(id, c) => c === "closeOthers" && setTabs(tabs.filter((t) => t === id || t === "b"))} />;
  }
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<SideLabel value={() => undefined}><Host /></SideLabel>));
  await ctxMenu(el, "c");
  await act(async () => itemOf("Close others").click());
  await vi.waitFor(() => expect(document.activeElement).toBe(el.querySelector('[data-tab-id="c"] [role="tab"]')));
});

it("GH-359 the touch drag switch follows the (pointer: coarse) media query", async () => {
  let coarse = false;
  const listeners = new Set<() => void>();
  const mm = window.matchMedia;
  window.matchMedia = ((q: string) => ({ get matches() { return coarse && q === "(pointer: coarse)"; }, media: q, addEventListener: (_: string, f: () => void) => listeners.add(f), removeEventListener: (_: string, f: () => void) => listeners.delete(f) })) as never;
  try {
    const { tab } = await render();
    expect(tab("a").getAttribute("draggable")).toBe("true");
    coarse = true;
    await act(async () => listeners.forEach((f) => f()));
    expect(tab("a").getAttribute("draggable")).toBe("false");
  } finally {
    window.matchMedia = mm;
  }
});

it("GH-356 the tab of the other split has the split icon and 'shown in split 2'; the menu Split right / Split down call onTabCommand", async () => {
  const onTabCommand = vi.fn();
  const { el, tab } = await render({ onTabCommand, canSplit: () => true, splitShown: { id: "a", dir: "row", n: 1 } });
  expect(tab("a").querySelector('[data-testid="tab-split-mark"]')).not.toBeNull();
  expect(tab("a").querySelector("[role=tab]")!.getAttribute("aria-label")).toContain("shown in split 1");
  expect(tab("b").querySelector('[data-testid="tab-split-mark"]')).toBeNull();
  const open = (id: string) => act(async () => void tab(id).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 })));
  await open("b");
  await act(async () => document.querySelector<HTMLElement>('[data-testid="tab-menu-splitRight"]')!.click());
  expect(onTabCommand).toHaveBeenCalledWith("b", "splitRight");
  await open("b");
  await act(async () => document.querySelector<HTMLElement>('[data-testid="tab-menu-splitDown"]')!.click());
  expect(onTabCommand).toHaveBeenLastCalledWith("b", "splitDown");
  void el;
});

it("GH-356 without canSplit (narrow screen) the menu has no split items", async () => {
  const { tab } = await render({ onTabCommand: vi.fn() });
  await act(async () => void tab("b").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 })));
  expect(document.querySelector('[data-testid="tab-menu-splitRight"]')).toBeNull();
});

it("GH-359 the keyboard-opened menu focuses the first ENABLED item", async () => {
  const { tab } = await render({ onTabCommand: vi.fn(), tabs: ["a", "b", "c", "d"], activeId: "a" });
  // a is alone in its group: Move left and Move right are disabled.
  const btn = tab("a").querySelector<HTMLElement>('[role="tab"]')!;
  btn.focus();
  await act(async () => void btn.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true })));
  await vi.waitFor(() => expect(document.activeElement).toBe(itemOf("Close tab")));
  await closeMenu();
});

it("GH-359 a mouse right click does not move the focus into the menu", async () => {
  const { el, btn } = await renderLive();
  btn("b").focus();
  await ctxMenu(el, "c");
  await act(async () => new Promise((r) => setTimeout(r, 120)));
  expect(document.querySelector('[role="menu"]')).not.toBeNull();
  expect(document.activeElement).not.toBe(itemOf("Move left"));
  await closeMenu();
});

// GH-378: Clean up tabs.
const CLEAN = { items: [{ rule: "idle", label: "Close idle tabs", count: 2 }, { rule: "finished", label: "Close finished tabs", count: 0 }, { rule: "workers", label: "Close worker tabs", count: 1 }], kept: { count: 2, text: "2 kept: pinned/draft" } } as const;
const cleanup = () => ({ cleanupMenu: vi.fn(() => ({ items: [...CLEAN.items], kept: CLEAN.kept })), onCleanup: vi.fn() });

it("GH-378 the tab context menu has a Clean up tabs submenu with every rule, its count, disabled at 0, and the kept line", async () => {
  const { el } = await render({ onTabCommand: vi.fn(), ...cleanup() });
  await ctxMenu(el, "b");
  expect(itemOf("Clean up tabs")).toBeTruthy();
  await act(async () => itemOf("Clean up tabs").click());
  const sub = document.querySelector<HTMLElement>('[data-testid="tab-cleanup-menu"]')!;
  expect(sub).toBeTruthy();
  expect([...sub.querySelectorAll('[role="menuitem"]')].map((i) => i.textContent)).toEqual(["Close idle tabs2", "Close finished tabs0", "Close worker tabs1", "2 kept: pinned/draft"]);
  // The kept line is a disabled menu item: arrow keys reach it and screen readers announce it.
  expect(sub.querySelector('[data-testid="tab-cleanup-kept"]')!.getAttribute("aria-disabled")).toBe("true");
  expect(sub.querySelector('[data-testid="tab-cleanup-finished"]')!.getAttribute("aria-disabled")).toBe("true");
  expect(sub.querySelector('[data-testid="tab-cleanup-idle"]')!.getAttribute("aria-label")).toBe("Close idle tabs (2)");
  expect(sub.querySelector('[data-testid="tab-cleanup-kept"]')!.textContent).toBe("2 kept: pinned/draft");
  await closeMenu();
  await closeMenu();
});

it("GH-378 choosing a cleanup item calls onCleanup(rule) and focus goes to the active tab", async () => {
  const c = cleanup();
  const { el } = await render({ onTabCommand: vi.fn(), ...c });
  await ctxMenu(el, NEW_TAB);
  await act(async () => itemOf("Clean up tabs").click());
  await act(async () => document.querySelector<HTMLElement>('[data-testid="tab-cleanup-workers"]')!.click());
  expect(c.onCleanup).toHaveBeenCalledWith("workers", undefined);
  // The strip re-renders with fewer tabs: focus lands on the active tab, not on the closed clicked one.
  await act(async () => root!.render(<SideLabel value={() => undefined}><TabsBar tabs={["a", "b", "c", "d"]} activeId="c" info={(id) => INFO[id]!} onSelect={vi.fn()} onClose={vi.fn()} onMove={vi.fn()} onMoveGroup={vi.fn()} onMoveGroupTo={vi.fn()} onNew={vi.fn()} onAction={vi.fn()} onRenamed={vi.fn()} {...c} /></SideLabel>));
  expect((document.activeElement as HTMLElement | null)?.closest("[data-tab-id]")?.getAttribute("data-tab-id")).toBe("c");
});

it("GH-378 without cleanupMenu the tab menu has no Clean up tabs item", async () => {
  const { el } = await render({ onTabCommand: vi.fn() });
  await ctxMenu(el, "b");
  expect(document.querySelector('[data-testid="tab-menu-cleanup"]')).toBeNull();
  await closeMenu();
});

it("GH-378 phone: a contextmenu on the close button opens the cleanup items; a click right after does not close the tab; a plain click closes it", async () => {
  const c = cleanup();
  const { el, onClose } = await render(c);
  const x = el.querySelector<HTMLElement>('[data-testid="tab-close-active"]')!;
  await act(async () => void x.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 })));
  const m = document.querySelector<HTMLElement>('[data-testid="tab-cleanup-menu"]')!;
  expect([...m.querySelectorAll('[role="menuitem"]')].map((i) => i.textContent)).toEqual(["Close idle tabs2", "Close finished tabs0", "Close worker tabs1", "2 kept: pinned/draft"]);
  expect(m.textContent).toContain("Clean up tabs");
  await act(async () => itemOf("Close idle tabs2").click());
  expect(c.onCleanup).toHaveBeenCalledWith("idle", undefined);
  await act(async () => x.click());
  expect(onClose).not.toHaveBeenCalled();
  // Held > 1.3 s: the release click still does not close; the next press does.
  vi.spyOn(performance, "now").mockReturnValue(performance.now() + 1300);
  await act(async () => x.click());
  expect(onClose).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  await act(async () => void x.dispatchEvent(new Event("pointerdown", { bubbles: true })));
  await act(async () => x.click());
  expect(onClose).toHaveBeenCalledWith("c");
});

it("GH-378 phone: the cleanup menu stays open when the finger lifts after a long hold (> 500 ms); the active tab does not close", async () => {
  const c = cleanup();
  const { el, onClose } = await render(c);
  const x = el.querySelector<HTMLElement>('[data-testid="tab-close-active"]')!;
  await act(async () => void x.dispatchEvent(new Event("pointerdown", { bubbles: true })));
  await act(async () => void x.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 })));
  expect(document.querySelector('[data-testid="tab-cleanup-menu"]')).not.toBeNull();
  // Base UI accepts a closing release 500 ms after the menu opened.
  await act(async () => void (await new Promise((r) => setTimeout(r, 650))));
  // The release as Chromium touch sends it after a hold: pointerup, then compat mousedown, mouseup and a click on the body.
  await act(async () => void x.dispatchEvent(new Event("pointerup", { bubbles: true })));
  for (const t of ["mousedown", "mouseup", "click"]) await act(async () => void document.body.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, button: 0 })));
  await act(async () => {});
  expect(document.querySelector('[data-testid="tab-cleanup-menu"]')).not.toBeNull();
  await act(async () => x.click());
  expect(onClose).not.toHaveBeenCalled();
});

it("GH-378 phone: after the menu was opened, Enter on the close button closes the tab (a keyboard click is not a touch release)", async () => {
  const c = cleanup();
  const { el, onClose } = await render(c);
  const x = el.querySelector<HTMLElement>('[data-testid="tab-close-active"]')!;
  await act(async () => void x.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 })));
  await act(async () => x.click());
  expect(onClose).not.toHaveBeenCalled();
  await act(async () => void x.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  await act(async () => x.click());
  expect(onClose).toHaveBeenCalledWith("c");
});

// GH-395: pane tabs.
const PLAN_ID = "plan:0f8e7d6c-1234-4abc-8def-0123456789ab";
const withPlan = (id: string) => (id === PLAN_ID ? { title: "Plan · Fix login", kind: "plan" as const, cwd: "/home/u/web", worktree: "web · feature-x", unread: false, transcript: false } : INFO[id]!);

it("a plan tab shows the plan icon, \"Plan · <title>\" and its project line in the phone switcher", async () => {
  const { tab, el } = await render({ tabs: ["a", PLAN_ID, "c"], info: withPlan, activeId: PLAN_ID });
  expect(tab(PLAN_ID).textContent).toContain("Plan · Fix login");
  expect(tab(PLAN_ID).querySelector(".lucide-list-todo")).not.toBeNull();
  expect(tab(PLAN_ID).querySelector("[data-dot]")).toBeNull();
  expect(tab(PLAN_ID).title).toBe("Plan · Fix login\nweb · feature-x\n/home/u/web");
  await act(async () => el.querySelector<HTMLElement>('[data-testid="tab-switcher"]')!.click());
  const rows = swipeRows();
  expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining("Fix login"), expect.stringContaining("Plan · Fix login"), expect.stringContaining("Refactor")]);
  expect(rows[1]!.querySelector(".lucide-list-todo")).not.toBeNull();
  expect(rows[1]!.textContent).toContain("web · feature-x");
});

it("a plan tab's context menu is the pane menu; double click does not rename", async () => {
  const onCommand = vi.fn();
  const { tab, onAction } = await render({ tabs: ["a", PLAN_ID], info: withPlan, activeId: "a", onTabCommand: onCommand, canSplit: () => true });
  await act(async () => void tab(PLAN_ID).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 4, clientY: 4 })));
  const ids = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((x) => x.dataset.testid);
  expect(ids).toContain("tab-menu-moveSide");
  expect(ids).toContain("tab-menu-goToSession");
  expect(ids).not.toContain("tab-menu-copyId");
  expect(document.querySelector('[data-testid="tab-menu-splitRight"]')!.hasAttribute("data-disabled")).toBe(false);
  await act(async () => document.querySelector<HTMLElement>('[data-testid="tab-menu-moveBottom"]')!.click());
  expect(onCommand).toHaveBeenCalledWith(PLAN_ID, "moveBottom");
  await act(async () => void tab(PLAN_ID).querySelector('[role="tab"]')!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
  expect(onAction).not.toHaveBeenCalled();
});

it("GH-396 files and graph tabs show the folder and git-graph icons and their labels in the phone switcher", async () => {
  const F = "files:0f8e7d6c-1234-4abc-8def-0123456789ab";
  const G = "graph:0f8e7d6c-1234-4abc-8def-0123456789ab";
  const info = (id: string) => (id === F ? { title: "Files · web", kind: "files" as const, cwd: "/home/u/web", unread: false, transcript: false } : id === G ? { title: "Git graph · web", kind: "graph" as const, cwd: "/home/u/web", unread: false, transcript: false } : INFO[id]!);
  const { tab, el } = await render({ tabs: ["a", F, G], info, activeId: F });
  expect(tab(F).textContent).toContain("Files · web");
  expect(tab(F).querySelector(".lucide-folder")).not.toBeNull();
  expect(tab(G).querySelector(".lucide-git-graph")).not.toBeNull();
  await act(async () => el.querySelector<HTMLElement>('[data-testid="tab-switcher"]')!.click());
  const rows = swipeRows();
  expect(rows[1]!.textContent).toContain("Files · web");
  expect(rows[1]!.querySelector(".lucide-folder")).not.toBeNull();
  expect(rows[2]!.querySelector(".lucide-git-graph")).not.toBeNull();
});

it("GH-397 a terminal tab shows the terminal icon; a pointer click reports click, Enter does not", async () => {
  const T = "terminal:0f8e7d6c-1234-4abc-8def-0123456789ab";
  const info = (id: string) => (id === T ? { title: "Terminal · web", kind: "terminal" as const, cwd: "/home/u/web", unread: false, transcript: false } : INFO[id]!);
  const { tab, onSelect } = await render({ tabs: ["a", T], info, activeId: "a" });
  expect(tab(T).querySelector(".lucide-square-terminal")).not.toBeNull();
  const btn = tab(T).querySelector<HTMLElement>('[role="tab"]')!;
  await act(async () => btn.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })));
  expect(onSelect).toHaveBeenLastCalledWith(T, true);
  await act(async () => btn.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 })));
  expect(onSelect).toHaveBeenLastCalledWith(T, false);
});

const dragStart = (t: HTMLElement) => act(async () => void t.dispatchEvent(Object.assign(new Event("dragstart", { bubbles: true }), { dataTransfer: { setData() {}, effectAllowed: "" } })));

it("GH-501 a tab removed during its drag does not stay the dragged tab", async () => {
  const { tab } = await render();
  await dragStart(tab("a"));
  expect(draggedTab()).toBe("a");
  await act(async () => root!.unmount());
  expect(draggedTab()).toBeUndefined();
});

it("GH-501 a drop anywhere in the window ends the drag", async () => {
  const { tab } = await render();
  await dragStart(tab("a"));
  expect(draggedTab()).toBe("a");
  await act(async () => void window.dispatchEvent(new Event("drop")));
  expect(draggedTab()).toBeUndefined();
});

it("GH-402 a tab drag start and end are reported", async () => {
  const onDragTab = vi.fn();
  const { tab } = await render({ onDragTab });
  const fire = (type: string) => act(async () => void tab("a").dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { dataTransfer: { setData() {}, effectAllowed: "" } })));
  await fire("dragstart");
  expect(onDragTab).toHaveBeenCalledWith("a");
  await fire("dragend");
  expect(onDragTab).toHaveBeenLastCalledWith(undefined);
});

it("GH-402 the strip takes a dock pane drag when `drop` accepts it; a tab drag stays the tabs' reorder", async () => {
  const drop = { active: true, over: false, accept: vi.fn(() => true), onOver: vi.fn(), onLeave: vi.fn(), onDrop: vi.fn() };
  const { el, tab, onMove } = await render({ drop });
  const fire = (target: Element, type: string, types: string[]) => {
    const e = new Event(type, { bubbles: true, cancelable: true });
    Object.assign(e, { dataTransfer: { types, getData: (k: string) => (k === "application/x-claude-ui-tab" ? "a" : ""), dropEffect: "" } });
    target.dispatchEvent(e);
    return e;
  };
  const area = el.querySelector<HTMLElement>('[data-testid="tab-strip-area"]')!;
  expect(area.hasAttribute("data-drop-target")).toBe(false);
  const over = fire(tab("b"), "dragover", ["application/x-claude-ui-pane"]);
  expect(over.defaultPrevented).toBe(true);
  expect(drop.onOver).toHaveBeenCalled();
  await act(async () => void fire(tab("b"), "drop", ["application/x-claude-ui-pane"]));
  expect(drop.onDrop).toHaveBeenCalledTimes(1);
  // A strip tab dragged over the strip: reorder, never `drop`.
  drop.onDrop.mockClear();
  drop.onOver.mockClear();
  await act(async () => void fire(tab("c"), "drop", ["application/x-claude-ui-tab"]));
  expect(drop.onDrop).not.toHaveBeenCalled();
  expect(drop.onOver).not.toHaveBeenCalled();
  expect(onMove).toHaveBeenCalledWith("a", "c");
});

it("GH-402 the strip is outlined while `drop.active`, filled while `drop.over`; a refusing `accept` leaves the drag alone", async () => {
  const { el, tab } = await render({ drop: { active: true, over: true, accept: () => false, onOver: vi.fn(), onLeave: vi.fn(), onDrop: vi.fn() } });
  expect(el.querySelector('[data-testid="tab-strip-area"]')!.hasAttribute("data-drop-target")).toBe(true);
  const e = new Event("dragover", { bubbles: true, cancelable: true });
  Object.assign(e, { dataTransfer: { types: ["application/x-claude-ui-pane"], dropEffect: "" } });
  tab("b").dispatchEvent(e);
  expect(e.defaultPrevented).toBe(false);
});

describe("tabs-bar-compact", () => {
  const A = "/p/alpha";
  const B = "/p/beta";
  const T = (title: string, cwd: string, extra: Partial<TabInfo> = {}): TabInfo => ({ title, cwd, group: cwd, state: "idle", unread: false, ...extra });
  const INFO: Record<string, TabInfo> = { [NEW_TAB]: { title: "New session", unread: false }, a1: T("First", A), a2: T("Second", A), b1: T("Beta one", B) };

  let root: ReturnType<typeof createRoot> | undefined;
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    act(() => root?.unmount());
    document.body.innerHTML = "";
  });

  const noop = { onSelect: () => {}, onClose: () => {}, onMove: () => {}, onMoveGroup: () => {}, onMoveGroupTo: () => {}, onNew: () => {}, onAction: () => {}, onRenamed: () => {} };
  const mount = async (ui: React.ReactElement) => {
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(ui));
    return el;
  };
  const chips = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>('[data-testid="tab-group-chip"]')];
  const chip = (el: HTMLElement, key: string) => el.querySelector<HTMLElement>(`[data-group-chip="${key}"]`)!;
  const tabIds = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>("[data-tab-id]")].map((t) => t.dataset.tabId);
  const order = (el: HTMLElement) =>
    [...el.querySelectorAll('[data-testid="tab-group-chip"], [role="tab"]')].map((n) => n.getAttribute("data-group-chip") ?? n.closest("[data-tab-id]")?.getAttribute("data-tab-id"));
  const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]:not([data-menu-close])')];
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 30)); });
  const key = (el: Element, k: string, init: KeyboardEventInit = {}) => act(async () => void el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, ...init })));

  it("a chip shows unread when nothing more urgent runs; needs input beats running beats unread", async () => {
    const info = (over: Record<string, Partial<TabInfo>>) => (id: string) => ({ ...INFO[id]!, ...over[id] });
    const view = (over: Record<string, Partial<TabInfo>>) => <TabsBar {...noop} tabs={["a1", "a2", "b1"]} activeId="b1" info={info(over)} />;
    const el = await mount(view({ a1: { unread: true } }));
    await act(async () => chip(el, A).click());
    expect(chip(el, A).querySelector('[data-dot="unread"]')).not.toBeNull();
    expect(chip(el, A).getAttribute("aria-label")).toMatch(/, unread$/);
    expect(chip(el, B).querySelector('[data-dot="unread"]')).toBeNull();
    await act(async () => root!.render(view({ a1: { unread: true }, a2: { state: "running" } })));
    expect(chip(el, A).querySelector('[data-icon="running"]')).not.toBeNull();
    expect(chip(el, A).querySelector('[data-dot="unread"]')).toBeNull();
    expect(chip(el, A).getAttribute("aria-label")).toMatch(/, running$/);
    await act(async () => root!.render(view({ a1: { state: "needs_input" }, a2: { state: "running" } })));
    expect(chip(el, A).querySelector('[data-icon="needs_input"]')).not.toBeNull();
    expect(chip(el, A).querySelector('[data-icon="running"]')).toBeNull();
  });

  it("compact: every group is its chip, the active tab stays after its chip, the stored collapse set is untouched", async () => {
    localStorage.setItem("claude-ui.tab-groups-collapsed", '["/p/beta"]');
    const el = await mount(<TabsBar {...noop} compact tabs={["a1", "a2", "b1"]} activeId="a2" info={(id) => INFO[id]!} />);
    expect(chips(el).map((c) => c.textContent)).toEqual(["alpha2", "beta1"]);
    expect(tabIds(el)).toEqual(["a2"]);
    expect(order(el)).toEqual([A, "a2", B]);
    expect(localStorage.getItem("claude-ui.tab-groups-collapsed")).toBe('["/p/beta"]');
    expect(chip(el, A).getAttribute("aria-haspopup")).toBe("menu");
  });

  it("compact: a single group still shows its chip", async () => {
    const el = await mount(<TabsBar {...noop} compact tabs={["a1", "a2"]} activeId="a1" info={(id) => INFO[id]!} />);
    expect(chips(el).map((c) => c.textContent)).toEqual(["alpha2"]);
    expect(tabIds(el)).toEqual(["a1"]);
  });

  it("compact: a chip click lists the group's tabs; picking one selects it and the strip follows the active tab", async () => {
    const onSelect = vi.fn();
    const view = (activeId: string) => <TabsBar {...noop} compact onSelect={onSelect} tabs={["a1", "a2", "b1"]} activeId={activeId} info={(id) => ({ ...INFO[id]!, state: id === "a2" ? "running" : "idle" })} />;
    const el = await mount(view("a1"));
    await act(async () => chip(el, A).click());
    await settle();
    expect(items().length).toBe(2); // two tabs (GH-431: the group actions are in the context menu)
    expect(items()[0]!.textContent).toContain("First");
    expect(items()[0]!.getAttribute("aria-current")).toBe("true");
    expect(items()[1]!.textContent).toContain("Second");
    expect(items()[1]!.textContent).toContain("running");
    // The click opened the menu; it did not touch the collapse set.
    expect(localStorage.getItem("claude-ui.tab-groups-collapsed")).toBeNull();
    await act(async () => items()[1]!.click());
    expect(onSelect).toHaveBeenCalledWith("a2");
    await settle();
    expect(items().length).toBe(0);
    await act(async () => root!.render(view("b1")));
    expect(tabIds(el)).toEqual(["b1"]);
    expect(order(el)).toEqual([A, B, "b1"]);
  });

  it("compact, keyboard: ArrowDown opens the menu on its first item, Escape closes it and focus returns to the chip, Alt+Shift+Arrow still moves the group", async () => {
    const onMoveGroup = vi.fn();
    const el = await mount(<TabsBar {...noop} compact onMoveGroup={onMoveGroup} tabs={["a1", "a2", "b1"]} activeId="b1" info={(id) => INFO[id]!} />);
    const c = chip(el, A);
    await act(async () => c.focus());
    await key(c, "ArrowDown");
    await settle();
    expect(items().length).toBe(2); // two tabs (GH-431: the group actions are in the context menu)
    expect(document.activeElement).toBe(items()[0]);
    await key(document.activeElement!, "Escape");
    await settle();
    expect(items().length).toBe(0);
    expect(document.activeElement).toBe(c);
    await key(c, "ArrowRight", { altKey: true, shiftKey: true });
    expect(onMoveGroup).toHaveBeenCalledWith(A, 1);
  });

  it("compact: a middle click on a menu item closes that tab and keeps the menu", async () => {
    const onClose = vi.fn();
    const onSelect = vi.fn();
    const el = await mount(<TabsBar {...noop} compact onClose={onClose} onSelect={onSelect} tabs={["a1", "a2", "b1"]} activeId="b1" info={(id) => INFO[id]!} />);
    await act(async () => chip(el, A).click());
    await settle();
    await act(async () => {
      for (const type of ["mousedown", "mouseup", "auxclick"]) items()[1]!.dispatchEvent(new MouseEvent(type, { button: 1, bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledWith("a2");
    expect(onSelect).not.toHaveBeenCalled();
    expect(items().length).toBe(2); // two tabs (GH-431: the group actions are in the context menu)
  });

  it("compact: hovering the chip opens the menu at once, with no opening animation", async () => {
    const el = await mount(<TabsBar {...noop} compact tabs={["a1", "a2", "b1"]} activeId="b1" info={(id) => INFO[id]!} />);
    const c = chip(el, A);
    for (const type of ["pointerover", "pointerenter", "mouseover", "mouseenter", "pointermove", "mousemove"]) {
      await act(async () => void c.dispatchEvent(new (type.startsWith("pointer") ? PointerEvent : MouseEvent)(type, { bubbles: true, pointerType: "mouse" } as PointerEventInit)));
    }
    expect(items().length).toBe(2); // two tabs (GH-431: the group actions are in the context menu)
    expect(CHIP_HOVER_DELAY_MS).toBe(0);
  });

  it("compact: leaving the chip closes the hover menu", async () => {
    const el = await mount(<TabsBar {...noop} compact tabs={["a1", "a2", "b1"]} activeId="b1" info={(id) => INFO[id]!} />);
    const c = chip(el, A);
    const fire = async (types: string[]) => {
      for (const type of types) await act(async () => void c.dispatchEvent(new (type.startsWith("pointer") ? PointerEvent : MouseEvent)(type, { bubbles: true, pointerType: "mouse" } as PointerEventInit)));
    };
    await fire(["pointerover", "pointerenter", "mouseover", "mouseenter", "pointermove", "mousemove"]);
    expect(items().length).toBe(2); // two tabs (GH-431: the group actions are in the context menu)
    await fire(["pointerout", "pointerleave", "mouseout", "mouseleave"]);
    await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
    expect(items().length).toBe(0);
  });

  it("not compact: a chip click still collapses the group and no menu opens", async () => {
    const el = await mount(<TabsBar {...noop} tabs={["a1", "a2", "b1"]} activeId="b1" info={(id) => INFO[id]!} />);
    expect(chip(el, A).hasAttribute("aria-haspopup")).toBe(false);
    await act(async () => chip(el, A).click());
    await settle();
    expect(chip(el, A).getAttribute("aria-expanded")).toBe("false");
    expect(items().length).toBe(0);
  });

  it("a chip reflects only the hidden tabs of its group, not the visible active tab", async () => {
    const view = (compact: boolean) => <TabsBar {...noop} compact={compact} tabs={["a1", "a2", "b1"]} activeId="a1" info={(id) => ({ ...INFO[id]!, state: id === "a1" ? "running" : "idle", unread: id === "a2" })} />;
    const el = await mount(view(true));
    expect(chip(el, A).querySelector('[data-icon="running"]')).toBeNull();
    expect(chip(el, A).querySelector('[data-dot="unread"]')).not.toBeNull();
    expect(chip(el, A).getAttribute("aria-label")).toMatch(/, unread$/);
    // Expanded (not compact): every tab shows, so the chip adds nothing.
    await act(async () => root!.render(view(false)));
    expect(chip(el, A).querySelector('[data-icon="running"], [data-dot="unread"]')).toBeNull();
  });

  it("compact: re-rendering with equal props does not re-create the resize observer nor scroll the active tab again", async () => {
    const made = vi.fn();
    const scroll = vi.fn();
    const RO = globalThis.ResizeObserver;
    class FakeRO { constructor() { made(); } observe() {} disconnect() {} unobserve() {} }
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = FakeRO;
    const proto = Element.prototype as { scrollIntoView?: unknown };
    const had = proto.scrollIntoView;
    proto.scrollIntoView = scroll;
    try {
      const view = () => <TabsBar {...noop} compact tabs={["a1", "a2", "b1"]} activeId="a1" info={(id) => ({ ...INFO[id]! })} />;
      await mount(view());
      const m = made.mock.calls.length;
      const s = scroll.mock.calls.length;
      for (let i = 0; i < 5; i++) await act(async () => root!.render(view()));
      expect(made.mock.calls.length).toBe(m);
      expect(scroll.mock.calls.length).toBe(s);
    } finally {
      (globalThis as { ResizeObserver?: unknown }).ResizeObserver = RO;
      proto.scrollIntoView = had;
    }
  });

  it("compact: dragging a chip onto another reorders the groups; the press does not leave a menu or backdrop in the way", async () => {
    const onMoveGroupTo = vi.fn();
    const el = await mount(<TabsBar {...noop} compact onMoveGroupTo={onMoveGroupTo} tabs={["a1", "a2", "b1"]} activeId="b1" info={(id) => INFO[id]!} />);
    const data = new Map<string, string>();
    const dt = { setData: (t: string, v: string) => void data.set(t, v), getData: (t: string) => data.get(t) ?? "", get types() { return [...data.keys()]; }, effectAllowed: "", dropEffect: "" };
    const fire = (target: Element, type: string, init: object = {}) => {
      const e = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(e, { dataTransfer: dt }, init);
      target.dispatchEvent(e);
    };
    const from = chip(el, B);
    await act(async () => void from.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })));
    await settle();
    // The press opens the menu (base-ui opens on mousedown); the drag that follows must close it.
    await act(async () => fire(from, "dragstart"));
    await settle();
    expect(items().length).toBe(0);
    expect(document.querySelectorAll('[role="presentation"]').length).toBe(0);
    await act(async () => fire(chip(el, A), "dragover"));
    await act(async () => fire(chip(el, A), "drop"));
    expect(onMoveGroupTo).toHaveBeenCalledWith(B, A);
  });

  it("compact: closing the last tab of a group by middle click leaves focus on a control, not on the page body", async () => {
    function Host() {
      const [tabs, setTabs] = useState(["a1", "b1"]);
      return <TabsBar {...noop} compact tabs={tabs} activeId={tabs[tabs.length - 1]} onClose={(id) => setTabs((t) => t.filter((x) => x !== id))} info={(id) => INFO[id]!} />;
    }
    const el = await mount(<Host />);
    await act(async () => chip(el, A).click());
    await settle();
    await act(async () => {
      for (const type of ["mousedown", "mouseup", "auxclick"]) items()[0]!.dispatchEvent(new MouseEvent(type, { button: 1, bubbles: true }));
    });
    await settle();
    expect(el.querySelector('[data-group-chip="/p/alpha"]')).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
  });

  const middle = async (target: Element) =>
    act(async () => {
      for (const type of ["mousedown", "mouseup", "auxclick"]) target.dispatchEvent(new MouseEvent(type, { button: 1, bubbles: true, cancelable: true }));
    });

  it("close group: a middle click on a chip asks to close its tabs; compact does not open the menu, not compact does not collapse", async () => {
    const onCloseGroup = vi.fn();
    const el = await mount(<TabsBar {...noop} compact onCloseGroup={onCloseGroup} tabs={["a1", "a2", "b1"]} activeId="b1" info={(id) => INFO[id]!} />);
    await middle(chip(el, A));
    await settle();
    expect(onCloseGroup).toHaveBeenCalledWith(A, ["a1", "a2"]);
    expect(items().length).toBe(0);
    await act(async () => root!.render(<TabsBar {...noop} onCloseGroup={onCloseGroup} tabs={["a1", "a2", "b1"]} activeId="b1" info={(id) => INFO[id]!} />));
    await middle(chip(el, B));
    expect(onCloseGroup).toHaveBeenLastCalledWith(B, ["b1"]);
    expect(chip(el, B).getAttribute("aria-expanded")).toBe("true");
    expect(localStorage.getItem("claude-ui.tab-groups-collapsed")).toBeNull();
  });

  it("close group: not compact, the chip's context menu has Collapse, Move left (off at the first group), Move right and Close group", async () => {
    const onCloseGroup = vi.fn();
    const onMoveGroup = vi.fn();
    const el = await mount(<TabsBar {...noop} onCloseGroup={onCloseGroup} onMoveGroup={onMoveGroup} tabs={["a1", "a2", "b1"]} activeId="b1" info={(id) => INFO[id]!} />);
    await act(async () => void chip(el, A).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 })));
    await settle();
    expect(items().map((i) => i.textContent)).toEqual(["Collapse group", "Move group left", "Move group right", "AFirst", "ASecond", "Close group"]);
    expect(items()[1]!.hasAttribute("data-disabled")).toBe(true);
    await act(async () => items().at(-1)!.click());
    expect(onCloseGroup).toHaveBeenCalledWith(A, ["a1", "a2"]);
    await settle();
    expect(chip(el, A).getAttribute("aria-expanded")).toBe("true");
  });

  it("close group: Delete on a focused chip asks to close; Alt+Shift+Arrow still moves", async () => {
    const onCloseGroup = vi.fn();
    const onMoveGroup = vi.fn();
    const el = await mount(<TabsBar {...noop} onCloseGroup={onCloseGroup} onMoveGroup={onMoveGroup} tabs={["a1", "a2", "b1"]} activeId="b1" info={(id) => INFO[id]!} />);
    await act(async () => chip(el, A).focus());
    await key(chip(el, A), "Delete");
    expect(onCloseGroup).toHaveBeenCalledWith(A, ["a1", "a2"]);
    await key(chip(el, A), "ArrowRight", { altKey: true, shiftKey: true });
    expect(onMoveGroup).toHaveBeenCalledWith(A, 1);
  });
});

describe("tabs-bar-compact-context", () => {
  const A = "/p/alpha";
  const T = (title: string, cwd: string): TabInfo => ({ title, cwd, group: cwd, state: "idle", unread: false });
  const INFO: Record<string, TabInfo> = { [NEW_TAB]: { title: "New session", unread: false }, a1: T("First", A), a2: T("Second", A), b1: T("Beta one", "/p/beta") };
  const noop = { onSelect: () => {}, onClose: () => {}, onMove: () => {}, onMoveGroup: () => {}, onMoveGroupTo: () => {}, onNew: () => {}, onAction: () => {}, onRenamed: () => {} };
  const cleanup = (count: number) => ({ cleanupMenu: vi.fn((scope?: string[]) => ({ items: [{ rule: "idle" as const, label: "Close idle tabs", count: scope ? count : 99 }], kept: { count: 0, text: "" } })), onCleanup: vi.fn() });

  let root: ReturnType<typeof createRoot> | undefined;
  const realMatchMedia = window.matchMedia;
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    act(() => root?.unmount());
    document.body.innerHTML = "";
    window.matchMedia = realMatchMedia;
  });

  const mount = async (extra: Partial<React.ComponentProps<typeof TabsBar>> = {}) => {
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(<TabsBar {...noop} compact tabs={["a1", "a2", "b1"]} activeId="b1" info={(id) => INFO[id]!} onCloseOtherGroups={() => {}} {...cleanup(2)} {...extra} />));
    return el;
  };
  const chip = (el: HTMLElement) => el.querySelector<HTMLElement>(`[data-group-chip="${A}"]`)!;
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 30)); });
  const labels = () => [...document.querySelectorAll('[role="menuitem"]:not([data-menu-close]):not([data-menu-tab])')].map((i) => i.textContent);
  const rows = () => [...document.querySelectorAll<HTMLElement>("[data-menu-tab]")].map((n) => n.dataset.menuTab);
  const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const rightClick = (c: Element) => act(async () => void c.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 })));
  const hover = async (c: Element) => {
    for (const type of ["pointerover", "pointerenter", "mouseover", "mouseenter", "pointermove", "mousemove"]) {
      await act(async () => void c.dispatchEvent(new (type.startsWith("pointer") ? PointerEvent : MouseEvent)(type, { bubbles: true, pointerType: "mouse" } as PointerEventInit)));
    }
  };

  it("AC1 md and up: the compact chip's hover menu shows the header and the tab rows only", async () => {
    const el = await mount();
    await hover(chip(el));
    expect(rows()).toEqual(["a1", "a2"]);
    expect(labels()).toEqual([]);
    for (const id of ["tab-group-cleanup", "tab-group-close-others", "tab-group-close"]) expect(byId(id)).toBeNull();
    expect(byId("tab-group-menu")!.textContent).toContain("/p/alpha");
    expect(byId("tab-group-menu")!.querySelector('[role="separator"]')).toBeNull();
  });

  it("AC1 md and up: the click menu has no group actions either", async () => {
    const el = await mount();
    await act(async () => chip(el).click());
    await settle();
    expect(rows()).toEqual(["a1", "a2"]);
    expect(byId("tab-group-close")).toBeNull();
  });

  it("AC2 a right click on a compact chip opens a context menu: Move left/right, separator, Clean up, Close other groups, Close group; no Collapse/Expand", async () => {
    const el = await mount();
    await rightClick(chip(el));
    await settle();
    expect(byId("tab-group-menu")).toBeNull();
    const menu = byId("tab-group-context-menu")!;
    expect(menu).not.toBeNull();
    expect(labels()).toEqual(["Move group left", "Move group right", "Clean up group2", "Close other groups", "Close group"]);
    expect(rows()).toEqual([]);
    const sep = menu.querySelector('[role="separator"]')!;
    expect(sep.previousElementSibling?.textContent).toBe("Move group right");
    expect(sep.nextElementSibling?.getAttribute("data-testid")).toBe("tab-group-cleanup");
  });

  it("AC2 the context menu items keep their behaviour: move (first group: left disabled), clean up, close others, close group", async () => {
    const onMoveGroup = vi.fn();
    const onClose = vi.fn();
    const onCloseGroup = vi.fn();
    const onCloseOtherGroups = vi.fn();
    const c = cleanup(2);
    const el = await mount({ onClose, onMoveGroup, onCloseGroup, onCloseOtherGroups, ...c });
    const open = async () => { await rightClick(chip(el)); await settle(); };
    await open();
    const items = () => [...document.querySelectorAll<HTMLElement>('[data-testid="tab-group-context-menu"] [role="menuitem"]')];
    expect(items()[0]!.hasAttribute("data-disabled")).toBe(true);
    await act(async () => items()[1]!.click());
    expect(onMoveGroup).toHaveBeenCalledWith(A, 1);
    await open();
    await act(async () => byId("tab-group-cleanup")!.click());
    expect(c.onCleanup).toHaveBeenCalledWith("idle", ["a1", "a2"]);
    await open();
    await act(async () => byId("tab-group-close-others")!.click());
    expect(onCloseOtherGroups).toHaveBeenCalledWith(A);
    await open();
    await act(async () => byId("tab-group-close")!.click());
    expect(onCloseGroup).toHaveBeenCalledWith(A, ["a1", "a2"]);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("AC2 Clean up group is disabled with nothing to clean, Close other groups with no other group", async () => {
    const c = cleanup(0);
    const el = await mount({ tabs: ["a1", "a2"], ...c });
    await rightClick(chip(el));
    await settle();
    expect(byId("tab-group-cleanup")!.getAttribute("aria-disabled")).toBe("true");
    expect(byId("tab-group-close-others")!.getAttribute("aria-disabled")).toBe("true");
    await act(async () => byId("tab-group-cleanup")!.click());
    expect(c.onCleanup).not.toHaveBeenCalled();
  });

  it("AC2 Shift+F10 and the ContextMenu key on a focused compact chip open the context menu", async () => {
    for (const init of [{ key: "F10", shiftKey: true }, { key: "ContextMenu" }]) {
      const el = await mount();
      await act(async () => chip(el).focus());
      await act(async () => void chip(el).dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })));
      await settle();
      expect(byId("tab-group-context-menu")).not.toBeNull();
      expect(byId("tab-group-menu")).toBeNull();
      expect(byId("tab-group-context-menu")!.contains(document.activeElement)).toBe(true);
      await act(async () => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" })));
      await settle();
      expect(byId("tab-group-context-menu")).toBeNull();
      expect(document.activeElement).toBe(chip(el));
      act(() => root!.unmount());
      document.body.innerHTML = "";
    }
  });

  it("AC3 opening the context menu closes the hover menu, and hovering does not open it again while the context menu is open", async () => {
    const el = await mount();
    await hover(chip(el));
    expect(byId("tab-group-menu")).not.toBeNull();
    await rightClick(chip(el));
    await settle();
    expect(byId("tab-group-context-menu")).not.toBeNull();
    expect(byId("tab-group-menu")).toBeNull();
    await hover(chip(el));
    await settle();
    expect(byId("tab-group-menu")).toBeNull();
    expect(byId("tab-group-context-menu")).not.toBeNull();
  });

  it("AC4 below md there are no chips: the strip holding them is hidden below md (the switcher shows instead), so the chip menus have no phone variant", async () => {
    const el = await mount();
    const strip = chip(el).closest<HTMLElement>(".hidden")!;
    expect(strip.className).toContain("md:flex");
    expect(el.querySelector(".md\\:hidden")).not.toBeNull(); // the "Switch tab" switcher, shown below md only
  });

  it("AC3 a click-opened menu closes when the context menu opens (focus goes into it), and the click menu opens again once the context menu is closed", async () => {
    const el = await mount();
    await act(async () => chip(el).click());
    await settle();
    expect(byId("tab-group-menu")).not.toBeNull();
    await rightClick(chip(el));
    await settle();
    expect(byId("tab-group-menu")).toBeNull();
    expect(byId("tab-group-context-menu")!.contains(document.activeElement)).toBe(true);
    await act(async () => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" })));
    await settle();
    expect(byId("tab-group-context-menu")).toBeNull();
    await act(async () => chip(el).click());
    await settle();
    expect(byId("tab-group-menu")).not.toBeNull();
    expect(rows()).toEqual(["a1", "a2"]);
  });

  /** A matchMedia whose md query can flip while mounted (use-narrow caches one list per query). */
  const flippable = (narrow: boolean) => {
    const lists = new Map<string, object>();
    const listeners = new Set<() => void>();
    window.matchMedia = ((q: string) => {
      if (!lists.has(q)) lists.set(q, { get matches() { return narrow && q.includes("width <"); }, media: q, addEventListener: (_: string, f: () => void) => listeners.add(f), removeEventListener: (_: string, f: () => void) => listeners.delete(f) });
      return lists.get(q);
    }) as unknown as typeof window.matchMedia;
    return async (n: boolean) => { narrow = n; await act(async () => listeners.forEach((f) => f())); };
  };

  it("crossing md with the context menu open leaves the chip working: no remount, focus kept, the menus keep opening", async () => {
    const flip = flippable(false);
    const el = await mount();
    await act(async () => chip(el).focus());
    await rightClick(chip(el));
    await settle();
    expect(byId("tab-group-context-menu")).not.toBeNull();
    await flip(true);
    await settle();
    await flip(false);
    await settle();
    // The chip was neither remounted nor stranded: the open context menu still works and closes, then the click menu opens.
    expect(byId("tab-group-context-menu")).not.toBeNull();
    await act(async () => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" })));
    await settle();
    expect(byId("tab-group-context-menu")).toBeNull();
    expect(document.activeElement).toBe(chip(el));
    await act(async () => chip(el).click());
    await settle();
    expect(byId("tab-group-menu")).not.toBeNull();
    expect(labels()).toEqual([]);
    expect(rows()).toEqual(["a1", "a2"]);
  });
});

describe("tabs-bar-grouping", () => {
  const INFO: Record<string, TabInfo> = {
    a: { title: "Fix login", cwd: "/home/u/web", state: "running", unread: false },
    b: { title: "Docs", cwd: "/home/u/docs", state: "needs_input", unread: true },
    c: { title: "Refactor", cwd: "/home/u/api", state: "idle", unread: true },
    d: { title: "Old", cwd: "/home/u/api", state: "closed", unread: false },
    [NEW_TAB]: { title: "New session", unread: false },
  };
  const W1: TabInfo = { title: "Registry", cwd: "/r/acme/.claude/worktrees/a", group: "/r/acme/.claude/worktrees/a", groupLabel: "a", groupSub: "acme · ACME-397-registry-adapt", groupColor: "/r/acme", state: "idle", unread: false };
  const W2: TabInfo = { ...W1, title: "Adapter", cwd: "/r/acme/.claude/worktrees/b", group: "/r/acme/.claude/worktrees/b", groupLabel: "b", groupSub: "acme · ACME-400" };
  const WINFO: Record<string, TabInfo> = { w1: W1, w2: W2, a: { ...INFO.a!, group: "/home/u/web" }, [NEW_TAB]: { title: "New session", unread: false } };

  let root: ReturnType<typeof createRoot> | undefined;
  beforeEach(() => localStorage.clear());
  afterEach(() => setLabels(undefined));
  afterEach(() => {
    act(() => root?.unmount());
    document.body.innerHTML = "";
  });

  const noop = { onSelect: () => {}, onClose: () => {}, onMove: () => {}, onMoveGroup: () => {}, onMoveGroupTo: () => {}, onNew: () => {}, onAction: () => {}, onRenamed: () => {} };
  const mount = async (ui: React.ReactElement) => {
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(ui));
    return el;
  };
  const chips = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>('[data-testid="tab-group-chip"]')];
  const chip = (el: HTMLElement, key: string) => el.querySelector<HTMLElement>(`[data-group-chip="${key}"]`)!;

  it("by worktree: chips show the worktree name in the project color; details are in a tooltip, not a title", async () => {
    const el = await mount(<TabsBar {...noop} tabs={["w1", "w2", "a"]} activeId="a" info={(id) => WINFO[id]!} grouping="worktree" />);
    const c = chips(el);
    expect(c.length).toBe(3);
    expect(c.map((x) => x.textContent)).toEqual(["a1", "b1", "web1"]);
    expect(c[0]!.style.getPropertyValue("--av")).toBe(c[1]!.style.getPropertyValue("--av"));
    expect(c[0]!.getAttribute("aria-label")).toMatch(/^a \(acme · ACME-397-registry-adapt\), 1 tab/);
    expect(document.getElementById(c[0]!.getAttribute("aria-describedby")!)?.textContent).toBe("/r/acme/.claude/worktrees/a");
    for (const x of c) expect(x.hasAttribute("title")).toBe(false);
    // Keyboard focus opens the tooltip with "project · branch" and the path.
    await act(async () => c[0]!.focus());
    await act(async () => void new Promise((r) => setTimeout(r, 50)));
    const tip = document.querySelector('[data-slot="tooltip-content"]');
    expect(tip?.textContent).toContain("acme · ACME-397-registry-adapt");
    expect(tip?.textContent).toContain("/r/acme/.claude/worktrees/a");
  });

  it("by project: the chip tooltip shows the project name and path", async () => {
    const el = await mount(<TabsBar {...noop} tabs={["a", "b"]} activeId="a" info={(id) => ({ ...INFO[id]!, group: INFO[id]!.cwd })} />);
    const c = chip(el, "/home/u/docs");
    expect(c.hasAttribute("title")).toBe(false);
    expect(c.getAttribute("aria-label")).toMatch(/^docs, 1 tab/);
    expect(document.getElementById(c.getAttribute("aria-describedby")!)?.textContent).toBe("/home/u/docs");
    await act(async () => c.focus());
    await act(async () => void new Promise((r) => setTimeout(r, 50)));
    const tip = document.querySelector('[data-slot="tooltip-content"]');
    expect(tip?.textContent).toContain("docs");
    expect(tip?.textContent).toContain("/home/u/docs");
  });

  it("no grouping: no chips, every tab shows its avatar, and tabs move across projects", async () => {
    localStorage.setItem("claude-ui.tab-groups-collapsed", '["/home/u/api"]');
    const onMove = vi.fn();
    const el = await mount(<TabsBar {...noop} onMove={onMove} tabs={["a", "b", "c", "d"]} activeId="c" info={(id) => ({ ...INFO[id]!, group: "" })} grouping="none" />);
    const tab = (id: string) => el.querySelector<HTMLElement>(`[data-tab-id="${id}"]`)!;
    expect(chips(el).length).toBe(0);
    expect(tab("c")).not.toBeNull();
    expect(tab("d")).not.toBeNull();
    expect(tab("d").textContent).toMatch(/^AOld/);
    await act(async () => void tab("a").querySelector('[role="tab"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", altKey: true, shiftKey: true, bubbles: true })));
    expect(onMove).toHaveBeenCalledWith("a", "b");
    expect(tab("b").hasAttribute("data-first")).toBe(false);
  });

  it("switching the grouping regroups the open tabs at once and keeps every tab and the active one", async () => {
    type Mode = "project" | "worktree" | "none";
    const keyFn = (mode: Mode) => (id: string) => (mode === "none" ? "" : mode === "project" ? (id === "a" ? "/home/u/web" : "/r/acme") : WINFO[id]!.group);
    function Host() {
      const [mode, setMode] = useState<Mode>("project");
      const [tabs, setTabs] = useState(["w1", "a", "w2"]);
      useGroupedTabs(tabs, setTabs, keyFn(mode));
      return (
        <>
          <button data-testid="flip" onClick={() => setMode((m) => (m === "project" ? "worktree" : m === "worktree" ? "none" : "project"))} />
          <TabsBar {...noop} tabs={tabs} activeId="w2" grouping={mode} info={(id) => ({ ...WINFO[id]!, group: keyFn(mode)(id), groupSub: undefined, groupLabel: id === "a" ? "web" : "acme" })} />
        </>
      );
    }
    const el = await mount(<Host />);
    const ids = () => [...el.querySelectorAll<HTMLElement>("[data-tab-id]")].map((t) => t.dataset.tabId);
    const check = () => {
      expect([...ids()].sort()).toEqual(["a", "w1", "w2"]);
      expect(el.querySelector('[data-tab-id="w2"] [role="tab"]')!.getAttribute("aria-selected")).toBe("true");
    };
    expect(ids()).toEqual(["w1", "w2", "a"]);
    expect(chips(el).map((c) => c.textContent)).toEqual(["acme2", "web1"]);
    check();
    await act(async () => el.querySelector<HTMLElement>('[data-testid="flip"]')!.click());
    expect(chips(el).length).toBe(3);
    check();
    await act(async () => el.querySelector<HTMLElement>('[data-testid="flip"]')!.click());
    expect(chips(el).length).toBe(0);
    check();
  });

  it("collapsed state follows the grouping mode", async () => {
    const Host = ({ grouping }: { grouping: "project" | "worktree" }) => (
      <TabsBar {...noop} tabs={["w1", "w2", "a"]} activeId="a" grouping={grouping} info={(id) => (grouping === "project" && id !== "a" ? { ...WINFO[id]!, group: "/r/acme", groupSub: undefined } : WINFO[id]!)} />
    );
    const el = await mount(<Host grouping="project" />);
    const show = (g: "project" | "worktree") => act(async () => root!.render(<Host grouping={g} />));
    const expanded = () => chips(el).map((c) => c.getAttribute("aria-expanded"));
    await act(async () => chip(el, "/r/acme").click());
    expect(expanded()).toEqual(["false", "true"]);
    await show("worktree");
    expect(expanded()).toEqual(["true", "true", "true"]);
    await show("project");
    expect(expanded()).toEqual(["false", "true"]);
    expect(localStorage.getItem("claude-ui.tab-groups-collapsed.worktree")).toBeNull();
  });

  // GH-277: close one session from the group chip menu (compact dropdown and chip context menu).
  const TI = (title: string, cwd: string): TabInfo => ({ title, cwd, group: cwd, state: "idle", unread: false });
  const INFO2: Record<string, TabInfo> = { [NEW_TAB]: { title: "New session", unread: false }, a1: TI("First", "/p/alpha"), a2: TI("Second", "/p/alpha"), a3: TI("Third", "/p/alpha"), b1: TI("Other", "/p/beta") };
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 30)); });
  const closers = () => [...document.querySelectorAll<HTMLElement>("[data-menu-close]")];
  const menu = () => document.querySelector('[data-testid="tab-group-menu"]');
  const keydown = (el: Element, k: string) => act(async () => void el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })));
  const A = "/p/alpha";
  function CloseHost({ onClose = () => {}, onSelect = () => {}, onCloseGroup = () => {} }: { onClose?: (id: string) => void; onSelect?: (id: string) => void; onCloseGroup?: (k: string, ids: string[]) => void }) {
    const [tabs, setTabs] = useState(["a1", "a2", "a3", "b1"]);
    return <TabsBar {...noop} compact tabs={tabs} activeId="b1" info={(id) => INFO2[id]!} onSelect={onSelect} onCloseGroup={onCloseGroup} onClose={(id) => { onClose(id); setTabs((t) => t.filter((x) => x !== id)); }} />;
  }

  it("GH-277 compact: each group menu row has a visible close item labelled Close <title>", async () => {
    const el = await mount(<TabsBar {...noop} compact tabs={["a1", "a2", "b1"]} activeId="b1" info={(id) => INFO2[id]!} />);
    await act(async () => chip(el, A).click());
    await settle();
    expect(closers().map((c) => c.getAttribute("aria-label"))).toEqual(["Close First", "Close Second"]);
    for (const c of closers()) {
      expect(c.getAttribute("role")).toBe("menuitem");
      expect(c.querySelector("svg")).not.toBeNull();
      expect(c.hasAttribute("hidden")).toBe(false);
      expect(c.getAttribute("aria-hidden")).toBeNull();
      expect(c.className).toContain("pointer-coarse:w-11");
      expect(c.className).toContain("pointer-coarse:h-11");
    }
  });

  it("GH-277 compact: clicking a row's close item calls onClose with that id only, not Close group, and keeps the menu open", async () => {
    const onClose = vi.fn();
    const onSelect = vi.fn();
    const onCloseGroup = vi.fn();
    const el = await mount(<TabsBar {...noop} compact tabs={["a1", "a2", "b1"]} activeId="b1" info={(id) => INFO2[id]!} onClose={onClose} onSelect={onSelect} onCloseGroup={onCloseGroup} />);
    await act(async () => chip(el, A).click());
    await settle();
    await act(async () => closers()[1]!.click());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith("a2");
    expect(onSelect).not.toHaveBeenCalled();
    expect(onCloseGroup).not.toHaveBeenCalled();
    expect(menu()).not.toBeNull();
  });

  it("GH-277 compact: closing one row updates the menu and the chip count drops by one", async () => {
    const el = await mount(<CloseHost />);
    expect(chip(el, A).textContent).toMatch(/3$/);
    await act(async () => chip(el, A).click());
    await settle();
    await act(async () => closers()[0]!.click());
    await settle();
    expect(menu()).not.toBeNull();
    expect([...document.querySelectorAll<HTMLElement>("[data-menu-tab]")].map((n) => n.dataset.menuTab)).toEqual(["a2", "a3"]);
    expect(chip(el, A).textContent).toMatch(/2$/);
    expect(chip(el, A).getAttribute("aria-label")).toMatch(/, 2 tabs/);
  });

  it("GH-277 compact, keyboard: ArrowDown reaches the close item, Enter closes that tab, focus moves to the next row's close item", async () => {
    const el = await mount(<CloseHost />);
    await act(async () => chip(el, A).focus());
    await keydown(chip(el, A), "ArrowDown");
    await settle();
    expect((document.activeElement as HTMLElement).dataset.menuTab).toBe("a1");
    await keydown(document.activeElement!, "ArrowDown");
    expect(document.activeElement).toBe(closers()[0]);
    await keydown(document.activeElement!, "Enter");
    await settle();
    expect([...document.querySelectorAll<HTMLElement>("[data-menu-tab]")].map((n) => n.dataset.menuTab)).toEqual(["a2", "a3"]);
    expect((document.activeElement as HTMLElement).dataset.menuClose).toBe("a2");
    // Navigation continues from the refocused item.
    await keydown(document.activeElement!, "ArrowDown");
    expect((document.activeElement as HTMLElement).dataset.menuTab).toBe("a3");
    await keydown(document.activeElement!, "ArrowUp");
    expect((document.activeElement as HTMLElement).dataset.menuClose).toBe("a2");
    // Space closes too.
    await keydown(document.activeElement!, " ");
    await settle();
    expect([...document.querySelectorAll<HTMLElement>("[data-menu-tab]")].map((n) => n.dataset.menuTab)).toEqual(["a3"]);
    expect(document.activeElement).not.toBe(document.body);
  });

  it("GH-277 compact: closing the last tab of a group with its close item leaves focus on a control", async () => {
    function Host() {
      const [tabs, setTabs] = useState(["a1", "b1"]);
      return <TabsBar {...noop} compact tabs={tabs} activeId={tabs[tabs.length - 1]} onClose={(id) => setTabs((t) => t.filter((x) => x !== id))} info={(id) => INFO2[id]!} />;
    }
    const el = await mount(<Host />);
    await act(async () => chip(el, A).click());
    await settle();
    await act(async () => closers()[0]!.click());
    await settle();
    expect(chip(el, A)).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
  });

  it("GH-277 not compact: the chip context menu lists the group's tabs with close items; closing one keeps the menu open", async () => {
    const onClose = vi.fn();
    const onSelect = vi.fn();
    const el = await mount(<TabsBar {...noop} tabs={["a1", "a2", "b1"]} activeId="b1" info={(id) => INFO2[id]!} onClose={onClose} onSelect={onSelect} />);
    const ctx = () => act(async () => void chip(el, A).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 })));
    await ctx();
    await settle();
    expect(closers().map((c) => c.getAttribute("aria-label"))).toEqual(["Close First", "Close Second"]);
    await act(async () => document.querySelector<HTMLElement>('[data-menu-tab="a1"]')!.click());
    expect(onSelect).toHaveBeenCalledWith("a1");
    await ctx();
    await settle();
    await act(async () => closers()[0]!.click());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith("a1");
    expect(menu()).not.toBeNull();
  });

  it("GH-277 not compact: a collapsed group's context menu still lists its tabs", async () => {
    const el = await mount(<TabsBar {...noop} tabs={["a1", "a2", "b1"]} activeId="b1" info={(id) => INFO2[id]!} />);
    await act(async () => chip(el, A).click());
    await act(async () => void chip(el, A).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 })));
    await settle();
    expect(closers().length).toBe(2);
  });

  // GH-359: Close other groups in the chip menus.
  it("GH-359 not compact: the chip context menu has Close other groups before Close group and calls onCloseOtherGroups(key)", async () => {
    const onCloseOtherGroups = vi.fn();
    const el = await mount(<TabsBar {...noop} tabs={["a1", "a2", "b1"]} activeId="b1" info={(id) => INFO2[id]!} onCloseOtherGroups={onCloseOtherGroups} />);
    await act(async () => void chip(el, A).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 })));
    await settle();
    const labels = [...document.querySelectorAll('[data-testid="tab-group-menu"] [role="menuitem"]')].map((i) => i.textContent);
    expect(labels.slice(-2)).toEqual(["Close other groups", "Close group"]);
    await act(async () => document.querySelector<HTMLElement>('[data-testid="tab-group-close-others"]')!.click());
    expect(onCloseOtherGroups).toHaveBeenCalledWith(A);
  });

  it("GH-359 Shift+F10 on a focused chip opens its context menu", async () => {
    const el = await mount(<TabsBar {...noop} tabs={["a1", "a2", "b1"]} activeId="b1" info={(id) => INFO2[id]!} />);
    chip(el, A).focus();
    await act(async () => void chip(el, A).dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "F10", shiftKey: true })));
    await settle();
    expect(menu()).not.toBeNull();
  });

  // GH-378: Clean up group in the chip menus.
  const cleanupFor = (count: number) => ({ cleanupMenu: vi.fn((scope?: string[]) => ({ items: [{ rule: "idle" as const, label: "Close idle tabs", count: scope ? count : 99 }], kept: { count: 0, text: "" } })), onCleanup: vi.fn() });

  it("GH-378 not compact: the chip context menu has Clean up group before Close other groups and calls onCleanup('idle', group ids)", async () => {
    const c = cleanupFor(2);
    const el = await mount(<TabsBar {...noop} tabs={["a1", "a2", "b1"]} activeId="b1" info={(id) => INFO2[id]!} onCloseOtherGroups={() => {}} {...c} />);
    await act(async () => void chip(el, A).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 })));
    await settle();
    const labels = [...document.querySelectorAll('[data-testid="tab-group-menu"] [role="menuitem"]')].map((i) => i.textContent);
    expect(labels.slice(-3)).toEqual(["Clean up group2", "Close other groups", "Close group"]);
    await act(async () => document.querySelector<HTMLElement>('[data-testid="tab-group-cleanup"]')!.click());
    expect(c.onCleanup).toHaveBeenCalledWith("idle", ["a1", "a2"]);
  });

  const chevron = (c: HTMLElement) => c.querySelector("svg.lucide-chevron-down");

  it("a chip shows the project icon instead of the chevron when the project has one; without one it keeps the chevron", async () => {
    setLabels({ projects: { "/home/u/docs": { icon: "📚" } }, sides: {} });
    const el = await mount(<TabsBar {...noop} tabs={["a", "b"]} activeId="a" info={(id) => ({ ...INFO[id]!, group: INFO[id]!.cwd })} />);
    const withIcon = chip(el, "/home/u/docs");
    expect(withIcon.querySelector('[data-icon="project"]')?.textContent).toBe("📚");
    expect(chevron(withIcon)).toBeNull();
    const plain = chip(el, "/home/u/web");
    expect(plain.querySelector('[data-icon="project"]')).toBeNull();
    expect(chevron(plain)).not.toBeNull();
  });

  it("by worktree: the chip shows the icon of the project in groupColor", async () => {
    setLabels({ projects: { "/r/acme": { icon: "🚀" } }, sides: {} });
    const el = await mount(<TabsBar {...noop} tabs={["w1", "w2", "a"]} activeId="a" info={(id) => WINFO[id]!} grouping="worktree" />);
    for (const c of chips(el).slice(0, 2)) {
      expect(c.querySelector('[data-icon="project"]')?.textContent).toBe("🚀");
      expect(chevron(c)).toBeNull();
    }
    expect(chevron(chips(el)[2]!)).not.toBeNull();
  });
});

describe("tabs-bar-phone-switcher", () => {
  const INFO: Record<string, TabInfo> = {
    a: { title: "Alpha", cwd: "/p/a", state: "idle", unread: false },
    b: { title: "Beta", cwd: "/p/a", state: "idle", unread: false },
    c: { title: "Gamma", cwd: "/p/b", state: "idle", unread: false },
    x: { title: "Untitled", cwd: "/p/a", state: "running", unread: false },
    [NEW_TAB]: { title: "New session", unread: false },
  };

  let root: ReturnType<typeof createRoot> | undefined;
  afterEach(() => (root?.unmount(), (root = undefined), document.body.replaceChildren(), localStorage.clear(), resetPageForTests(), setRecommendationHost(undefined), vi.unstubAllGlobals()));
  const wait = (ms: number) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
  const rows = () => [...document.querySelectorAll<HTMLElement>("[role=option]")];

  /** TabsBar on the phone; `bar(tabs, activeId)` re-renders it as App would. */
  function mount() {
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    const onSelect = vi.fn();
    const bar = (tabs: string[], activeId: string) =>
      act(async () => root!.render(<TabsBar tabs={tabs} activeId={activeId} info={(id) => INFO[id]!} onSelect={onSelect} onClose={() => {}} onMove={() => {}} onMoveGroup={() => {}} onMoveGroupTo={() => {}} onNew={() => {}} onAction={() => {}} onRenamed={() => {}} />));
    const trigger = () => el.querySelector<HTMLElement>('[data-testid="tab-switcher"]')!;
    // A tap ends with the compatibility mousedown, which is what opens base-ui's Select.
    const openList = async () => {
      await act(async () => void trigger().dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 })));
      await wait(60);
    };
    const closeList = async () => {
      await act(async () => void document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
      await wait(60);
    };
    return { onSelect, bar, openList, closeList };
  }

  it("phone: the New session tab turning into the session its first prompt created keeps that session shown", async () => {
    const { onSelect, bar, openList, closeList } = mount();
    await bar(["a", "b"], "a");
    let tabs = ["a", "b", NEW_TAB];
    await bar(tabs, NEW_TAB);
    // The list was opened once on this page: base-ui keeps it mounted from then on.
    await openList();
    expect(rows().length).toBe(3);
    await closeList();
    onSelect.mockClear();
    tabs = replaceTab(tabs, NEW_TAB, "x");
    await bar(tabs, "x");
    await wait(60);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("phone: a /clear that puts the active tab on a new session keeps that session shown", async () => {
    const { onSelect, bar, openList, closeList } = mount();
    // The switcher mounts on Beta, then the user goes to Alpha.
    await bar(["a", "b", "c"], "b");
    await bar(["a", "b", "c"], "a");
    await openList();
    await closeList();
    onSelect.mockClear();
    // App's follow(): the tab of `a` now shows its heir `x`, and `x` is opened.
    const tabs = replaceTab(["a", "b", "c"], "a", "x");
    await bar(tabs, "x");
    await wait(60);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("phone: a tap on a row of the switcher still switches to its tab", async () => {
    const { onSelect, bar, openList } = mount();
    await bar(["a", "b", "c"], "a");
    await openList();
    const row = rows().find((r) => r.textContent?.includes("Gamma"))!;
    await act(async () => {
      row.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
      row.click();
    });
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("c");
  });

  it("phone: Enter on a highlighted row of the switcher switches to its tab", async () => {
    const { onSelect, bar, openList } = mount();
    await bar(["a", "b", "c"], "a");
    await openList();
    const row = rows().find((r) => r.textContent?.includes("Beta"))!;
    await act(async () => void row.focus());
    await act(async () => void row.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    await wait(20);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("b");
  });

  it("phone: the third pick of a neighbour tab shows the swipe tip", async () => {
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("40rem"), addEventListener() {}, removeEventListener() {} }));
    const show = vi.fn();
    setRecommendationHost({ blocked: () => false, show });
    const { onSelect, bar, openList } = mount();
    await bar(["a", "b", "c"], "a");
    const pick = async (title: string) => {
      await openList();
      const row = rows().find((r) => r.textContent?.includes(title))!;
      await act(async () => {
        row.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
        row.click();
      });
      await wait(60);
    };
    await pick("Gamma"); // not a neighbour: not counted
    await pick("Beta");
    await pick("Beta");
    expect(show).not.toHaveBeenCalled();
    await pick("Beta");
    expect(onSelect).toHaveBeenCalledTimes(4);
    expect(seen("adjacentPick")).toBe(3);
    expect(show).toHaveBeenCalledExactlyOnceWith("Tip: swipe up or down on the tab name to switch tabs.", undefined);
  });

  it.each([
    ["terminal", "Terminal"],
    ["artifact", "Sales dashboard"],
    ["artifacts", "Artifacts"],
  ] as const)("phone: the switcher lists a %s pane tab as a row with its title", async (kind, title) => {
    const info = (id: string): TabInfo => (id === "pane" ? { title, kind, cwd: "/p/a", unread: false, transcript: false } : INFO[id]!);
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(<TabsBar tabs={["a", "pane"]} activeId="a" info={info} onSelect={() => {}} onClose={() => {}} onMove={() => {}} onMoveGroup={() => {}} onMoveGroupTo={() => {}} onNew={() => {}} onAction={() => {}} onRenamed={() => {}} />));
    await act(async () => void el.querySelector<HTMLElement>('[data-testid="tab-switcher"]')!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 })));
    await wait(60);
    const row = rows().find((r) => r.textContent?.includes(title))!;
    expect(row).toBeTruthy();
  });
});
