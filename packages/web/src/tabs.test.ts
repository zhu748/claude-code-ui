// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FOCUS_TAB, NEW_TAB, keysFinal, avatarColor, avatarColors, closeMany, closeTab, stepNoWrap, groupTabs, loadCollapsed, loadPinned, savePinned, loadTabs, moveGroup, moveGroupTo, moveTab, moveTabIn, openTab, saveCollapsed, staleTabs, replaceTab, insertPaneTab, saveTabs, tabFromHash, tabHash } from "./tabs.ts";
import { loadUsed, saveUsed, seedUsed } from "./tab-used.ts";
import type { Worktree } from "@claude-ui/protocol";
import { loadTabCompact, loadTabGrouping, saveTabCompact, saveTabGrouping, tabGroup } from "./tab-grouping.ts";
import { MAX_CLOSED, popClosed, pushClosed, restoreClosed } from "./closed-tabs.ts";
import { AUTO_CLOSE_EVERY_MS, CLEANUP_RULES, autoCloseDue, autoCloseTargets, cleanupMenu, cleanupTargets, keepReason, loadAutoClose, matchesRule, saveAutoClose, type CleanupContext, type TabFacts } from "./tab-cleanup.ts";
import type { KeyboardEvent } from "react";
import { openContextMenuFromKey, tabMenuSections } from "./tab-menu.ts";

describe("tabs", () => {
  it("restored tabs the daemon does not list are stale; the new-session tab always stays", () => {
    expect(staleTabs(["a", "gone", NEW_TAB, "b"], new Set(["a", "b"]))).toEqual(["gone"]);
    expect(staleTabs(["a", NEW_TAB], new Set(["a"]))).toEqual([]);
  });

  it("opening a session adds its tab at the end once; opening it again only focuses it", () => {
    expect(openTab([], "a")).toEqual(["a"]);
    expect(openTab(["a", "b"], "c")).toEqual(["a", "b", "c"]);
    const tabs = ["a", "b"];
    expect(openTab(tabs, "a")).toBe(tabs);
  });

  it("closing the active tab focuses its right neighbour, else its left one, else nothing", () => {
    expect(closeTab(["a", "b", "c"], "b", "b")).toEqual({ tabs: ["a", "c"], active: "c" });
    expect(closeTab(["a", "b", "c"], "c", "c")).toEqual({ tabs: ["a", "b"], active: "b" });
    expect(closeTab(["a"], "a", "a")).toEqual({ tabs: [], active: undefined });
  });

  it("closing another tab keeps the active one", () => {
    expect(closeTab(["a", "b", "c"], "a", "c")).toEqual({ tabs: ["b", "c"], active: "c" });
    expect(closeTab(["a", NEW_TAB], NEW_TAB, "a")).toEqual({ tabs: ["a"], active: "a" });
  });

  it("drag reorder moves a tab to the drop target's slot", () => {
    expect(moveTab(["a", "b", "c"], "a", "c")).toEqual(["b", "c", "a"]);
    expect(moveTab(["a", "b", "c"], "c", "a")).toEqual(["c", "a", "b"]);
    expect(moveTab(["a", "b", "c"], "b", "b")).toEqual(["a", "b", "c"]);
    expect(moveTab(["a", "b"], "x", "a")).toEqual(["a", "b"]);
  });

  it("the new-session tab becomes the created session's tab in place", () => {
    expect(replaceTab(["a", NEW_TAB, "b"], NEW_TAB, "s")).toEqual(["a", "s", "b"]);
    // Already open elsewhere (cannot happen for a fresh id, but no duplicate either way).
    expect(replaceTab(["s", NEW_TAB], NEW_TAB, "s")).toEqual(["s"]);
    expect(replaceTab(["a"], NEW_TAB, "s")).toEqual(["a", "s"]);
  });

  it("known projects get distinct avatar colors, stable for the same set", () => {
    const root = "/home/u/tester-root/";
    const cwds = ["webapp", "api-server", "docs-site"].map((n) => root + n);
    const colors = avatarColors([...cwds, cwds[0]!]);
    expect(new Set(cwds.map((c) => avatarColor(c, colors))).size).toBe(3);
    expect(avatarColors([...cwds].reverse())).toEqual(colors);
    const nine = Array.from({ length: 9 }, (_, i) => `/p/${i}`);
    expect(new Set(nine.map((c) => avatarColor(c, avatarColors(nine)))).size).toBe(9);
  });

  it("the URL hash keeps the active tab, also the new-session tab", () => {
    const id = "0b5e6f1c-1111-4222-8333-444455556666";
    expect(tabFromHash(tabHash(id))).toBe(id);
    // An OpenCode session id is no UUID: its link must still open it (GH-863).
    expect(tabFromHash(tabHash("ses_e05b93227ffeNKwoybf1RL1QK4"))).toBe("ses_e05b93227ffeNKwoybf1RL1QK4");
    expect(tabFromHash(tabHash(NEW_TAB))).toBe(NEW_TAB);
    expect(tabFromHash("#focus")).toBe(FOCUS_TAB);
    expect(tabFromHash(tabHash(FOCUS_TAB))).toBe(FOCUS_TAB);
    expect(tabFromHash("")).toBeUndefined();
    expect(tabFromHash("#token=abc")).toBeUndefined();
  });
});

describe("tabs storage", () => {
  beforeEach(() => localStorage.clear());

  it("GH-359 pinned tabs survive a reload; garbage gives none", () => {
    expect(loadPinned()).toEqual([]);
    savePinned(["x", "y"]);
    expect(loadPinned()).toEqual(["x", "y"]);
    localStorage.setItem("claude-ui.pinned-tabs", "{oops");
    expect(loadPinned()).toEqual([]);
    localStorage.setItem("claude-ui.pinned-tabs", JSON.stringify(["x", 3, "x"]));
    expect(loadPinned()).toEqual(["x"]);
  });

  it("open tabs and their order survive a reload", () => {
    saveTabs(["b", NEW_TAB, "a"]);
    expect(loadTabs()).toEqual(["b", NEW_TAB, "a"]);
  });

  it("garbage in storage gives no tabs", () => {
    expect(loadTabs()).toEqual([]);
    localStorage.setItem("claude-ui.tabs", "{");
    expect(loadTabs()).toEqual([]);
    localStorage.setItem("claude-ui.tabs", JSON.stringify({ a: 1 }));
    expect(loadTabs()).toEqual([]);
    localStorage.setItem("claude-ui.tabs", JSON.stringify(["a", 3, "a"]));
    expect(loadTabs()).toEqual(["a"]);
  });
});

describe("tab groups by project", () => {
  const cwds: Record<string, string> = { a1: "/a", b1: "/b", a2: "/a", c1: "/c", b2: "/b" };
  const cwdOf = (id: string) => cwds[id];
  const flat = (t: string[]) => [...groupTabs(t, cwdOf).values()].flat();

  it("loading an interleaved list regroups in first-seen project order", () => {
    expect(flat(["a1", "b1", "a2", "c1", "b2"])).toEqual(["a1", "a2", "b1", "b2", "c1"]);
  });

  it("a new tab of a project lands at the end of its group", () => {
    expect(flat(openTab(["a1", "b1", "c1"], "a2"))).toEqual(["a1", "a2", "b1", "c1"]);
  });

  it("keysFinal: needs the session list and every tab resolved; the new-session tab is always final", () => {
    const known = new Set(["a", "b"]);
    const has = (id: string) => known.has(id);
    expect(keysFinal(["a", "b"], true, has)).toBe(true);
    expect(keysFinal(["a", NEW_TAB, "b"], true, has)).toBe(true);
    expect(keysFinal([], true, has)).toBe(true);
    expect(keysFinal(["a", "b"], false, has)).toBe(false); // list not loaded yet
    expect(keysFinal(["a", "c"], true, has)).toBe(false); // c not resolved yet
    const plan = "plan:0f8e7d6c-1234-4abc-8def-0123456789ab"; // a pane tab waits for its owner session
    expect(keysFinal([plan], true, () => false)).toBe(false);
    expect(keysFinal([plan], true, (id) => id === plan.slice(5))).toBe(true);
    expect(keysFinal([plan], true, () => false, new Set([plan.slice(5)]))).toBe(true);
  });

  it("keysFinal: a tab whose subscribe failed counts as resolved, so it cannot hide the group chips forever (GH-201)", () => {
    const has = (id: string) => id === "a";
    expect(keysFinal(["a", "c"], true, has, new Set(["c"]))).toBe(true);
    expect(keysFinal(["a", "c", "d"], true, has, new Set(["c"]))).toBe(false);
    expect(keysFinal(["a", "c"], false, has, new Set(["c"]))).toBe(false);
  });

  it("moveTabIn reorders inside a group and ignores a move into another group", () => {
    const t = ["a1", "a2", "b1", "b2", "c1"];
    expect(moveTabIn(t, cwdOf, "a2", "a1")).toEqual(["a2", "a1", "b1", "b2", "c1"]);
    expect(moveTabIn(t, cwdOf, "a1", "b1")).toBe(t);
  });

  it("moveGroup swaps a group with its neighbour, keeps tab order, stops at the ends", () => {
    const t = ["a1", "a2", "b1", "b2", "c1"];
    expect(moveGroup(t, cwdOf, "/b", -1)).toEqual(["b1", "b2", "a1", "a2", "c1"]);
    expect(moveGroup(t, cwdOf, "/a", 1)).toEqual(["b1", "b2", "a1", "a2", "c1"]);
    expect(moveGroup(t, cwdOf, "/a", -1)).toEqual(t);
  });

  it("group moves from an interleaved stored order use the grouped order", () => {
    const t = ["a1", "b1", "a2"];
    expect(moveGroup(t, cwdOf, "/a", 1)).toEqual(["b1", "a1", "a2"]);
    expect(moveGroupTo(["a1", "b1", "a2", "c1"], cwdOf, "/c", "/a")).toEqual(["c1", "a1", "a2", "b1"]);
    expect(moveGroupTo(["a1", "b1", "a2", "c1"], cwdOf, "/a", "/c")).toEqual(["b1", "c1", "a1", "a2"]);
    expect(moveGroupTo(t, cwdOf, "/x", "/a")).toEqual(["a1", "a2", "b1"]);
  });

  it("the worktree set starts from the old key until it has its own", () => {
    saveCollapsed(new Set(["/a", "/a/wt"]), "project");
    expect([...loadCollapsed("worktree")]).toEqual(["/a", "/a/wt"]);
    saveCollapsed(new Set(["/a/wt"]), "worktree");
    saveCollapsed(new Set(), "project");
    expect([...loadCollapsed("worktree")]).toEqual(["/a/wt"]);
  });

  it("collapsed groups are kept per grouping mode; by project keeps the old key", () => {
    saveCollapsed(new Set(["/a"]), "project");
    saveCollapsed(new Set(["/a/wt"]), "worktree");
    expect([...loadCollapsed("project")]).toEqual(["/a"]);
    expect([...loadCollapsed("worktree")]).toEqual(["/a/wt"]);
    expect(localStorage.getItem("claude-ui.tab-groups-collapsed")).toBe('["/a"]');
    localStorage.setItem("claude-ui.tab-groups-collapsed", "oops");
    expect(loadCollapsed().size).toBe(0);
  });

  it("with one key for every tab (no grouping) any tab moves anywhere", () => {
    expect(moveTabIn(["a1", "b1", "a2"], () => "", "a2", "a1")).toEqual(["a2", "a1", "b1"]);
    const t = ["a1", "b1", "a2"];
    expect([...groupTabs(t, () => "").values()].flat()).toEqual(t);
  });

  it("closeMany: an active tab in the group moves to the first tab after it, else the last before it, else none", () => {
    const tabs = ["a1", "a2", "b1", "b2"];
    expect(closeMany(tabs, ["a1", "a2"], "a2")).toEqual({ tabs: ["b1", "b2"], active: "b1" });
    expect(closeMany(tabs, ["b1", "b2"], "b1")).toEqual({ tabs: ["a1", "a2"], active: "a2" });
    expect(closeMany(tabs, tabs, "a1")).toEqual({ tabs: [], active: undefined });
    expect(closeMany(tabs, ["a1", "a2"], "b2")).toEqual({ tabs: ["b1", "b2"], active: "b2" });
    expect(closeMany(tabs, ["zz"], "a1")).toEqual({ tabs, active: "a1" });
    expect(closeMany(tabs, ["a1"], undefined)).toEqual({ tabs: ["a2", "b1", "b2"], active: undefined });
  });

  it("stepNoWrap: the neighbour in order, none past either end or for an unknown tab", () => {
    const order = ["focus", "a", "b"];
    expect(stepNoWrap(order, "focus", 1)).toBe("a");
    expect(stepNoWrap(order, "a", -1)).toBe("focus");
    expect(stepNoWrap(order, "b", 1)).toBeUndefined();
    expect(stepNoWrap(order, "focus", -1)).toBeUndefined();
    expect(stepNoWrap(order, "zz", 1)).toBeUndefined();
    expect(stepNoWrap(order, undefined, 1)).toBeUndefined();
  });
});

describe("GH-359 bulk close targets", () => {
  const tabs = ["a", "b", "c", "d"];
  const none = new Set<string>();
  it("others / right / all keep strip order and skip pinned tabs", async () => {
    const { closeTargets } = await import("./tabs.ts");
    expect(closeTargets(tabs, none, "b", "others")).toEqual(["a", "c", "d"]);
    expect(closeTargets(tabs, none, "b", "right")).toEqual(["c", "d"]);
    expect(closeTargets(tabs, none, "b", "all")).toEqual(tabs);
    expect(closeTargets(tabs, new Set(["c", "a"]), "b", "others")).toEqual(["d"]);
    expect(closeTargets(tabs, new Set(["d"]), "b", "right")).toEqual(["c"]);
    expect(closeTargets(tabs, new Set(["a"]), "b", "all")).toEqual(["b", "c", "d"]);
    expect(closeTargets(tabs, none, "d", "right")).toEqual([]);
  });
  it("otherGroupTargets skips the group and pinned tabs", async () => {
    const { otherGroupTargets } = await import("./tabs.ts");
    const cwd = (id: string) => ({ a: "/x", b: "/y", c: "/x", d: undefined }[id]);
    expect(otherGroupTargets(tabs, none, cwd, "/x")).toEqual(["b", "d"]);
    expect(otherGroupTargets(tabs, new Set(["b"]), cwd, "/x")).toEqual(["d"]);
    expect(otherGroupTargets(tabs, none, cwd, "")).toEqual(["a", "b", "c"]);
  });
});

describe("GH-359 pinned tabs", () => {
  const cwd = (id: string) => ({ a: "/web", b: "/api", c: "/web", d: "/api", e: "/web" })[id];
  it("pinOrder puts pinned tabs first inside each group, stable", async () => {
    const { pinOrder } = await import("./tabs.ts");
    expect(pinOrder(["a", "b", "c", "d"], new Set(["c", "d"]), cwd)).toEqual(["c", "a", "d", "b"]);
    expect(pinOrder(["a", "b", "c", "d"], new Set(), cwd)).toEqual(["a", "c", "b", "d"]);
  });
  it("setPinned: pin goes to the end of the group's pinned block, unpin right after it", async () => {
    const { setPinned } = await import("./tabs.ts");
    let r = setPinned(["a", "c", "e"], [], "e", true, cwd);
    expect(r).toEqual({ tabs: ["e", "a", "c"], pinned: ["e"] });
    r = setPinned(r.tabs, r.pinned, "c", true, cwd);
    expect(r).toEqual({ tabs: ["e", "c", "a"], pinned: ["e", "c"] });
    r = setPinned(r.tabs, r.pinned, "e", false, cwd);
    expect(r).toEqual({ tabs: ["c", "e", "a"], pinned: ["c"] });
    r = setPinned(r.tabs, r.pinned, "c", false, cwd);
    expect(r).toEqual({ tabs: ["c", "e", "a"], pinned: [] });
  });
  it("setPinned keeps other groups where they are", async () => {
    const { setPinned } = await import("./tabs.ts");
    expect(setPinned(["a", "c", "b", "d"], [], "d", true, cwd).tabs).toEqual(["a", "c", "d", "b"]);
  });
  it("moveTabIn refuses a move across the pin boundary", () => {
    const pin = new Set(["a"]);
    expect(moveTabIn(["a", "c", "e"], cwd, "c", "a", pin)).toEqual(["a", "c", "e"]);
    expect(moveTabIn(["a", "c", "e"], cwd, "e", "c", pin)).toEqual(["a", "e", "c"]);
    expect(moveTabIn(["a", "c", "e"], cwd, "c", "a")).toEqual(["c", "a", "e"]);
  });
});

describe("GH-395 pane tabs", () => {
  const U = "0f8e7d6c-1234-4abc-8def-0123456789ab";
  const V = "1a2b3c4d-1234-4abc-8def-0123456789ab";
  const ref = `plan:${U}`;
  it("staleTabs keeps a plan, files or graph tab while its owner is known and drops it with its owner", () => {
    expect(staleTabs([U, ref], new Set([U]))).toEqual([]);
    expect(staleTabs([ref], new Set([U]))).toEqual([]);
    expect(staleTabs([ref, NEW_TAB], new Set([V]))).toEqual([ref]);
    expect(staleTabs([`files:${U}`, `graph:${U}`], new Set([U]))).toEqual([]);
    expect(staleTabs([`files:${U}`], new Set(["x"]))).toEqual([`files:${U}`]);
  });
  it("tabFromHash reads #plan, #files and #graph %3A<uuid> and #plan:<uuid>; tabHash round-trips", () => {
    expect(tabHash(ref)).toBe(`#plan%3A${U}`);
    for (const k of ["plan", "files", "graph"]) {
      expect(tabFromHash(`#${k}%3A${U}`)).toBe(`${k}:${U}`);
      expect(tabFromHash(tabHash(`${k}:${U}`))).toBe(`${k}:${U}`);
    }
    expect(tabFromHash(`#plan:${U}`)).toBe(ref);
    expect(tabFromHash("#plan%3Anope")).toBeUndefined();
    expect(tabFromHash("#%E0%A4%A")).toBeUndefined();
    expect(tabFromHash(`#${U}`)).toBe(U);
  });
  it("insertPaneTab puts the tab right of its owner, else at the end of the owner's group, else at the end; unchanged when open", () => {
    const cwd = (id: string) => ({ [U]: "/a", [V]: "/b", x: "/a", y: "/b", [ref]: "/a" })[id];
    expect(insertPaneTab(["x", U, "y"], ref, cwd)).toEqual(["x", U, ref, "y"]);
    expect(insertPaneTab(["x", "y", V], ref, cwd)).toEqual(["x", ref, "y", V]);
    expect(insertPaneTab(["y", V], ref, cwd)).toEqual(["y", V, ref]);
    const open = ["x", U, ref];
    expect(insertPaneTab(open, ref, cwd)).toBe(open);
  });
});

describe("GH-396 files and graph tabs", () => {
  it("GH-399 a file ref round-trips through the hash; a file ref of an unknown owner is stale", () => {
    const o = "0b5e6f1c-1111-4222-8333-444455556666";
    for (const id of [`file:${o}:/p/a b#c.ts`, `file:${o}:C:\\p\\a.ts`]) expect(tabFromHash(tabHash(id))).toBe(id);
    expect(staleTabs([`file:${o}:/p/a.ts`, o], new Set([o]))).toEqual([]);
    expect(staleTabs([`file:${o}:/p/a.ts`], new Set())).toEqual([`file:${o}:/p/a.ts`]);
  });
});

describe("tab-used", () => {
  beforeEach(() => localStorage.clear());

  describe("GH-378 tab used stamps", () => {
    it("GH-378 seedUsed adds now only for tabs without a stamp and returns the same object when none", () => {
      const u = { a: 1 };
      expect(seedUsed(u, ["a", "b"], 9)).toEqual({ a: 1, b: 9 });
      expect(seedUsed(u, ["a"], 9)).toBe(u);
    });
    it("GH-378 loadUsed ignores junk; saveUsed merges the max per id with what another window stored", () => {
      localStorage.setItem("claude-ui.tab-used", "{nope");
      expect(loadUsed()).toEqual({});
      localStorage.setItem("claude-ui.tab-used", JSON.stringify({ a: 5, b: "x", c: null, d: 7 }));
      expect(loadUsed()).toEqual({ a: 5, d: 7 });
      saveUsed({ a: 3, d: 9 });
      expect(loadUsed()).toEqual({ a: 5, d: 9 });
    });
  });
});

describe("tab-grouping", () => {
  const wt: Record<string, Worktree[]> = {
    "/r/acme": [
      { path: "/r/acme", branch: "master", main: true },
      { path: "/r/acme/.claude/worktrees/a", branch: "ACME-397-registry-adapt", main: false },
      { path: "/r/acme/.claude/worktrees/b", branch: "ACME-400", main: false },
    ],
  };
  const A = "/r/acme/.claude/worktrees/a";
  const B = "/r/acme/.claude/worktrees/b";

  beforeEach(() => localStorage.clear());

  it("by project: a linked worktree session joins its project's group, labelled and colored by the project", () => {
    const g = { key: "/r/acme", label: "acme", color: "/r/acme" };
    expect(tabGroup(A, "project", wt)).toEqual(g);
    expect(tabGroup("/r/acme", "project", wt)).toEqual(g);
    expect(tabGroup("/p/web", "project", wt).key).toBe("/p/web");
    expect(tabGroup("/p/web/", "project", wt).key).toBe("/p/web");
  });

  it("by worktree: two worktrees of one project get distinct keys, the folder name as label and 'project · branch' as detail, both in the project color", () => {
    const a = tabGroup(A, "worktree", wt);
    const b = tabGroup(B, "worktree", wt);
    expect([a.key, b.key]).toEqual([A, B]);
    expect([a.sub, b.sub]).toEqual(["acme · ACME-397-registry-adapt", "acme · ACME-400"]);
    expect([a.label, b.label]).toEqual(["a", "b"]);
    expect([a.color, b.color]).toEqual(["/r/acme", "/r/acme"]);
  });

  it("by worktree: the main checkout shows its branch; a cwd in no worktree list shows its folder name", () => {
    expect(tabGroup("/r/acme", "worktree", wt).sub).toBe("acme · master");
    expect(tabGroup("/p/web", "worktree", wt)).toEqual({ key: "/p/web", label: "web", sub: undefined, color: "/p/web" });
  });

  it("none and unknown cwd give the empty key", () => {
    expect(tabGroup(A, "none", wt).key).toBe("");
    for (const m of ["project", "worktree", "none"] as const) expect(tabGroup(undefined, m, wt).key).toBe("");
  });

  it("the setting defaults to by project, survives a reload, and garbage falls back", () => {
    expect(loadTabGrouping()).toBe("project");
    saveTabGrouping("worktree");
    expect(loadTabGrouping()).toBe("worktree");
    saveTabGrouping("none");
    expect(loadTabGrouping()).toBe("none");
    saveTabGrouping("project");
    expect(localStorage.getItem("claude-ui.tabGrouping")).toBeNull();
    localStorage.setItem("claude-ui.tabGrouping", "bogus");
    expect(loadTabGrouping()).toBe("project");
  });

  it("compact tabs: off by default, kept per browser, and storage failures do not throw", () => {
    expect(loadTabCompact()).toBe(false);
    saveTabCompact(true);
    expect(localStorage.getItem("claude-ui.tabCompact")).toBe("1");
    expect(loadTabCompact()).toBe(true);
    saveTabCompact(false);
    expect(localStorage.getItem("claude-ui.tabCompact")).toBeNull();
    const get = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
    const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
    expect(loadTabCompact()).toBe(false);
    expect(() => saveTabCompact(true)).not.toThrow();
    get.mockRestore();
    set.mockRestore();
  });
});

describe("closed-tabs", () => {
  it("keeps the last 10, newest on top, no duplicates", () => {
    let s = pushClosed([], "a", 0);
    s = pushClosed(s, "b", 1);
    s = pushClosed(s, "a", 2);
    expect(s).toEqual([{ id: "b", at: 1 }, { id: "a", at: 2 }]);
    for (let i = 0; i < 12; i++) s = pushClosed(s, `t${i}`, i);
    expect(s).toHaveLength(MAX_CLOSED);
    expect(s.at(-1)).toEqual({ id: "t11", at: 11 });
  });

  it("pop skips sessions that are gone or open again", () => {
    const s = [{ id: "a", at: 0 }, { id: "b", at: 1 }, { id: "c", at: 2 }];
    const r = popClosed(s, (id) => id !== "c", ["x"]);
    expect(r.tab).toEqual({ id: "b", at: 1 });
    expect(r.rest).toEqual([{ id: "a", at: 0 }]);
    expect(popClosed(s, (id) => id !== "c", ["b"]).tab?.id).toBe("a");
    expect(popClosed(s, () => false, []).tab).toBeUndefined();
  });

  it("restore puts that exact entry back at its place (clamped), drops it from the stack, and ignores an open tab", () => {
    const s = [{ id: "a", at: 0 }, { id: "b", at: 1 }, { id: "c", at: 5 }];
    expect(restoreClosed(s, ["x", "y"], "b")).toEqual({ tabs: ["x", "b", "y"], stack: [{ id: "a", at: 0 }, { id: "c", at: 5 }] });
    expect(restoreClosed(s, ["x", "y"], "c").tabs).toEqual(["x", "y", "c"]);
    expect(restoreClosed(s, ["b"], "b")).toEqual({ tabs: ["b"], stack: s });
    expect(restoreClosed(s, ["x"], "zz")).toEqual({ tabs: ["x"], stack: s });
  });

  it("GH-359 restoreMany puts entries back at their indexes in ascending order, skips open and gone ids, drops restored from the stack", async () => {
    const { restoreMany } = await import("./closed-tabs.ts");
    const stack = [{ id: "x", at: 9 }, { id: "b", at: 1 }, { id: "d", at: 3 }];
    const entries = [{ id: "d", at: 3 }, { id: "b", at: 1 }, { id: "gone", at: 2 }, { id: "open", at: 0 }];
    const r = restoreMany(stack, ["a", "c", "e", "open"], entries, (id) => id !== "gone");
    expect(r.tabs).toEqual(["a", "b", "c", "d", "e", "open"]);
    expect(r.restored).toEqual(["b", "d"]);
    expect(r.stack).toEqual([{ id: "x", at: 9 }]);
    expect(restoreMany([], ["a"], [{ id: "z", at: 40 }], () => true).tabs).toEqual(["a", "z"]);
  });
});

describe("tab-cleanup", () => {
  const NOW = 1_000_000_000_000;
  const f = (id: string, over: Partial<TabFacts> = {}): TabFacts => ({ id, state: "idle", unread: false, draft: false, listed: true, archived: false, worker: false, transcript: true, busy: false, lastUsed: NOW - 10, ...over });
  const ctx = (over: Partial<CleanupContext> = {}): CleanupContext => ({ now: NOW, pinned: new Set(), listLoaded: true, activeId: "act", ...over });

  describe("GH-378 tab cleanup rules", () => {
    it("GH-378 idle matches idle, closed and the New session tab; not error, running or needs_input", () => {
      for (const state of ["idle", "closed"] as const) expect(matchesRule("idle", f("a", { state }), ctx())).toBe(true);
      for (const state of ["error", "running", "needs_input"] as const) expect(matchesRule("idle", f("a", { state }), ctx())).toBe(false);
      expect(matchesRule("idle", f(NEW_TAB, { state: undefined }), ctx())).toBe(true);
      expect(matchesRule("idle", f("a", { state: undefined }), ctx())).toBe(false);
    });

    it("GH-378 finished needs idle + transcript + read + nothing queued; never closed, error or the New session tab", () => {
      expect(matchesRule("finished", f("a"), ctx())).toBe(true);
      expect(matchesRule("finished", f("a", { transcript: false }), ctx())).toBe(false);
      expect(matchesRule("finished", f("a", { unread: true }), ctx())).toBe(false);
      expect(matchesRule("finished", f("a", { busy: true }), ctx())).toBe(false);
      expect(matchesRule("finished", f("a", { state: "closed" }), ctx())).toBe(false);
      expect(matchesRule("finished", f("a", { state: "error" }), ctx())).toBe(false);
      expect(matchesRule("finished", f(NEW_TAB), ctx())).toBe(false);
    });

    it("GH-378 archived matches archived, and unlisted only once the list is loaded", () => {
      expect(matchesRule("archived", f("a", { archived: true }), ctx())).toBe(true);
      expect(matchesRule("archived", f("a", { listed: false }), ctx())).toBe(true);
      expect(matchesRule("archived", f("a", { listed: false }), ctx({ listLoaded: false }))).toBe(false);
      expect(matchesRule("archived", f("a", { archived: true }), ctx({ listLoaded: false }))).toBe(true);
      expect(matchesRule("archived", f(NEW_TAB, { listed: true, archived: true }), ctx())).toBe(false);
    });

    it("GH-378 unused 1h/1d/7d compare now - lastUsed with the threshold; no stamp never matches", () => {
      const h = 3_600_000;
      const at = (ms: number) => f("a", { lastUsed: NOW - ms });
      expect(matchesRule("unused1h", at(h), ctx())).toBe(true);
      expect(matchesRule("unused1h", at(h - 1), ctx())).toBe(false);
      expect(matchesRule("unused1d", at(24 * h), ctx())).toBe(true);
      expect(matchesRule("unused1d", at(23 * h), ctx())).toBe(false);
      expect(matchesRule("unused7d", at(7 * 24 * h), ctx())).toBe(true);
      expect(matchesRule("unused7d", at(6 * 24 * h), ctx())).toBe(false);
      expect(matchesRule("unused1h", f("a", { lastUsed: undefined }), ctx())).toBe(false);
    });

    it("GH-378 workers matches tabs with a coordinator", () => {
      expect(matchesRule("workers", f("a", { worker: true }), ctx())).toBe(true);
      expect(matchesRule("workers", f("a"), ctx())).toBe(false);
      expect(matchesRule("workers", f(NEW_TAB, { worker: true }), ctx())).toBe(false);
    });

    it("GH-378 safety: active, pinned, running, busy, needs input, unread and draft tabs are never targets of any rule", () => {
      const everything = { archived: true, worker: true, lastUsed: 0 };
      const kept = [f("act", everything), f("pin", everything), f("run", { ...everything, state: "running" }), f("busy", { ...everything, busy: true }), f("ask", { ...everything, state: "needs_input" }), f("unr", { ...everything, unread: true }), f("dr", { ...everything, draft: true })];
      const c = ctx({ pinned: new Set(["pin"]) });
      for (const rule of CLEANUP_RULES) expect(cleanupTargets(rule, [...kept, f("free", everything)], c)).toEqual(["free"]);
      for (const rule of CLEANUP_RULES) expect(cleanupTargets(rule, kept, c)).toEqual([]);
    });

    it("GH-378 a tab whose view is still loading is never a target of any rule and shows as 'loading' in the kept line", () => {
      const everything = { archived: true, worker: true, lastUsed: 0, loading: true };
      for (const rule of CLEANUP_RULES) expect(cleanupTargets(rule, [f("l", everything)], ctx())).toEqual([]);
      expect(keepReason(f("l", { loading: true }), ctx())).toBe("loading");
      expect(keepReason(f("l", { loading: true, state: "running" }), ctx())).toBe("loading");
      expect(keepReason(f("p", { loading: true }), ctx({ pinned: new Set(["p"]) }))).toBe("pinned");
      expect(cleanupMenu([f("act"), f("l", { loading: true }), f("r", { state: "running" })], ctx()).kept.text).toBe("2 kept: loading/running");
      expect(autoCloseTargets([f("l", { loading: true, lastUsed: 0 })], ctx(), "1h")).toEqual([]);
    });

    it("GH-378 a tab whose data could not be loaded (failed subscribe, or no record of what this browser saw) is never a target and shows as 'unknown'", () => {
      const everything = { archived: true, worker: true, lastUsed: 0, unknown: true };
      for (const rule of CLEANUP_RULES) expect(cleanupTargets(rule, [f("u", everything)], ctx())).toEqual([]);
      expect(autoCloseTargets([f("u", { unknown: true, lastUsed: 0 })], ctx(), "1h")).toEqual([]);
      expect(cleanupMenu([f("act"), f("u", { unknown: true }), f("l", { loading: true }), f("r", { unread: true })], ctx()).kept.text).toBe("3 kept: loading/unknown/unread");
    });

    it("GH-378 keepReason order: active > pinned > loading > unknown > running > needs_input > unread > draft", () => {
      const c = ctx({ pinned: new Set(["p"]) });
      const all = { state: "running" as const, unread: true, draft: true };
      expect(keepReason(f("act", all), c)).toBe("active");
      expect(keepReason(f("p", all), c)).toBe("pinned");
      expect(keepReason(f("a", { ...all, loading: true, unknown: true }), c)).toBe("loading");
      expect(keepReason(f("a", { ...all, unknown: true }), c)).toBe("unknown");
      expect(keepReason(f("a", all), c)).toBe("running");
      expect(keepReason(f("a", { state: "needs_input", unread: true, draft: true }), c)).toBe("needs_input");
      expect(keepReason(f("a", { unread: true, draft: true }), c)).toBe("unread");
      expect(keepReason(f("a", { draft: true }), c)).toBe("draft");
      expect(keepReason(f("a", { busy: true }), c)).toBe("running");
      expect(keepReason(f("a"), c)).toBeUndefined();
    });

    it("GH-378 cleanupTargets keeps strip order and honours scope", () => {
      const facts = [f("a"), f("b", { state: "running" }), f("c"), f("d")];
      expect(cleanupTargets("idle", facts, ctx())).toEqual(["a", "c", "d"]);
      expect(cleanupTargets("idle", facts, ctx(), new Set(["c", "a", "b"]))).toEqual(["a", "c"]);
    });

    it("GH-378 cleanupMenu lists every rule with its count, 0 included, and the kept line without the active tab", () => {
      const facts = [f("act", { unread: true }), f("p"), f("r", { state: "running" }), f("n", { state: "needs_input" }), f("u", { unread: true }), f("d", { draft: true }), f("w", { worker: true }), f("x", { archived: true })];
      const m = cleanupMenu(facts, ctx({ pinned: new Set(["p"]) }));
      expect(m.items.map((i) => i.rule)).toEqual(CLEANUP_RULES);
      expect(m.items.find((i) => i.rule === "idle")!.count).toBe(2);
      expect(m.items.find((i) => i.rule === "unused1d")!.count).toBe(0);
      expect(m.items.find((i) => i.rule === "workers")!.count).toBe(1);
      expect(m.kept).toEqual({ count: 5, text: "5 kept: pinned/running/needs input/unread/draft" });
      expect(cleanupMenu([f("act"), f("a")], ctx()).kept).toEqual({ count: 0, text: "" });
      expect(cleanupMenu(facts, ctx({ pinned: new Set(["p"]) }), new Set(["r", "d"])).kept.text).toBe("2 kept: running/draft");
    });

    it("GH-378 autoCloseTargets: off closes nothing; 1h/1d close idle tabs older than that, safety applied", () => {
      const h = 3_600_000;
      const facts = [f("old", { lastUsed: NOW - 2 * h }), f("new", { lastUsed: NOW - 10 }), f("oldrun", { state: "running", lastUsed: NOW - 2 * h }), f("olddraft", { draft: true, lastUsed: NOW - 2 * h }), f("older", { lastUsed: NOW - 30 * h }), f("nostamp", { lastUsed: undefined }), f("oldwork", { state: "idle", worker: true, lastUsed: NOW - 2 * h })];
      expect(autoCloseTargets(facts, ctx(), "off")).toEqual([]);
      expect(autoCloseTargets(facts, ctx(), "1h")).toEqual(["old", "older", "oldwork"]);
      expect(autoCloseTargets(facts, ctx(), "1d")).toEqual(["older"]);
    });

    it("GH-378 autoCloseDue throttles to 15 minutes", () => {
      expect(autoCloseDue(NOW, undefined)).toBe(true);
      expect(autoCloseDue(NOW, NOW - AUTO_CLOSE_EVERY_MS + 1)).toBe(false);
      expect(autoCloseDue(NOW, NOW - AUTO_CLOSE_EVERY_MS)).toBe(true);
    });
  });

  describe("GH-378 auto-close setting", () => {
    beforeEach(() => localStorage.clear());
    it("GH-378 loadAutoClose: default off, stored value read, junk → off", () => {
      expect(loadAutoClose()).toBe("off");
      saveAutoClose("1h");
      expect(loadAutoClose()).toBe("1h");
      saveAutoClose("1d");
      expect(loadAutoClose()).toBe("1d");
      localStorage.setItem("claude-ui.tabAutoClose", "weekly");
      expect(loadAutoClose()).toBe("off");
      saveAutoClose("off");
      expect(localStorage.getItem("claude-ui.tabAutoClose")).toBeNull();
    });
  });

  it("GH-378 a tab shown in the other split is kept like the active tab", () => {
    const f = (id: string) => ({ id, state: "idle" as const, unread: false, draft: false, listed: true, archived: false, worker: false, transcript: true, busy: false });
    const c = { activeId: "a", shown: new Set(["a", "b"]), pinned: new Set<string>(), listLoaded: true, now: 0 };
    expect(keepReason(f("b"), c)).toBe("active");
    expect(keepReason(f("c"), c)).toBeUndefined();
  });
});

describe("tab-menu", () => {
  const all = { session: true, pinned: false as boolean | undefined, first: false, last: false, canOthers: true, canRight: true, canAll: true, canReopen: true, hasCwd: true };

  it("GH-359 session tab sections: move, close block, pin, copy and reveal in order with labels", () => {
    expect(tabMenuSections(all).map((s) => s.map((x) => x.label))).toEqual([
      ["Move left", "Move right"],
      ["Close tab", "Close others", "Close to the right", "Close all", "Reopen closed tab"],
      ["Pin tab"],
      ["Copy session ID", "Copy cwd path", "Reveal in sidebar"],
    ]);
    expect(tabMenuSections({ ...all, pinned: true })[2]!.map((x) => x.label)).toEqual(["Unpin tab"]);
    expect(tabMenuSections(all)[1]![1]!.testId).toBe("tab-menu-closeOthers");
  });

  it("GH-401 a session tab with dock offers Move to side / bottom panel after the pin; without dock none; pane and file tabs are unchanged", () => {
    const docked = tabMenuSections({ ...all, dock: true });
    expect(docked.map((s) => s.map((x) => x.label))).toEqual([
      ["Move left", "Move right"],
      ["Close tab", "Close others", "Close to the right", "Close all", "Reopen closed tab"],
      ["Pin tab"],
      ["Move to side panel", "Move to bottom panel"],
      ["Copy session ID", "Copy cwd path", "Reveal in sidebar"],
    ]);
    expect(docked[3]!.map((x) => x.id)).toEqual(["moveSide", "moveBottom"]);
    expect(tabMenuSections(all).flat().map((x) => x.id)).not.toContain("moveSide");
    expect(tabMenuSections({ ...all, session: false, dock: true })).toHaveLength(2);
    const pane = { ...all, pane: { label: "Plan" } };
    expect(tabMenuSections({ ...pane, dock: true })).toEqual(tabMenuSections(pane));
  });

  it("GH-359 pinning is not offered without the pinned flag", () => {
    expect(tabMenuSections({ ...all, pinned: undefined }).flat().map((x) => x.id)).not.toContain("pin");
  });

  it("GH-359 the New session tab has the move and close sections only", () => {
    expect(tabMenuSections({ ...all, session: false })).toHaveLength(2);
  });

  it("GH-359 disabled flags follow the can* and position flags", () => {
    const off = tabMenuSections({ session: true, pinned: false, first: true, last: true, canOthers: false, canRight: false, canAll: false, canReopen: false, hasCwd: false });
    expect(off.flat().filter((x) => x.disabled).map((x) => x.id)).toEqual(["moveLeft", "moveRight", "closeOthers", "closeRight", "closeAll", "reopen", "copyCwd"]);
    expect(tabMenuSections(all).flat().some((x) => x.disabled)).toBe(false);
  });

  it("GH-359 Shift+F10 and the ContextMenu key dispatch contextmenu at the bottom-left; F10 alone and Ctrl+Shift+F10 do not", () => {
    const el = document.createElement("button");
    el.getBoundingClientRect = () => ({ left: 10, bottom: 40 }) as DOMRect;
    const seen = vi.fn();
    el.addEventListener("contextmenu", (ev) => seen((ev as MouseEvent).clientX, (ev as MouseEvent).clientY));
    const key = (init: Partial<KeyboardEvent>) => ({ key: "", shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, preventDefault: vi.fn(), stopPropagation: vi.fn(), ...init }) as unknown as KeyboardEvent<HTMLElement>;
    expect(openContextMenuFromKey(key({ key: "F10", shiftKey: true }), el)).toBe(true);
    expect(openContextMenuFromKey(key({ key: "ContextMenu" }), el)).toBe(true);
    expect(seen.mock.calls).toEqual([[10, 40], [10, 40]]);
    expect(openContextMenuFromKey(key({ key: "F10" }), el)).toBe(false);
    expect(openContextMenuFromKey(key({ key: "F10", shiftKey: true, ctrlKey: true }), el)).toBe(false);
    expect(seen).toHaveBeenCalledTimes(2);
  });

  it("GH-356 the split section is last, disabled without a second session, and absent without the split flag or on the New session tab", () => {
    const last = (x: Parameters<typeof tabMenuSections>[0]) => tabMenuSections(x).at(-1)!;
    expect(last({ ...all, split: { can: true } }).map((x) => [x.label, x.testId, x.disabled])).toEqual([
      ["Split right", "tab-menu-splitRight", false],
      ["Split down", "tab-menu-splitDown", false],
    ]);
    expect(last({ ...all, split: { can: false } }).map((x) => x.disabled)).toEqual([true, true]);
    expect(last(all).map((x) => x.id)).toEqual(["copyId", "copyCwd", "reveal"]);
    expect(tabMenuSections({ ...all, session: false, split: { can: true } })).toHaveLength(2);
  });

  it("GH-395 a pane tab menu has move, close, pin, Move Plan to side/bottom panel, Go to session and split items that follow split.can, no copy/reveal", () => {
    const sections = tabMenuSections({ ...all, pane: { label: "Plan" }, split: { can: true } });
    expect(sections.map((x) => x.map((e) => e.label))).toEqual([
      ["Move left", "Move right"],
      ["Close tab", "Close others", "Close to the right", "Close all", "Reopen closed tab"],
      ["Pin tab"],
      ["Move Plan to side panel", "Move Plan to bottom panel"],
      ["Go to session"],
      ["Split right", "Split down"],
    ]);
    const flat = sections.flat();
    expect(flat.map((e) => e.id)).not.toContain("copyId");
    expect(flat.map((e) => e.id)).not.toContain("reveal");
    expect(flat.filter((e) => e.disabled)).toEqual([]);
    const off = tabMenuSections({ ...all, pane: { label: "Plan" }, split: { can: false } }).flat();
    expect(off.filter((e) => e.disabled).map((e) => e.id)).toEqual(["splitRight", "splitDown"]);
    expect(flat.find((e) => e.id === "moveSide")!.testId).toBe("tab-menu-moveSide");
    expect(flat.find((e) => e.id === "goToSession")!.testId).toBe("tab-menu-goToSession");
  });

  it("GH-396 a Git graph tab menu says Move Git graph to side / bottom panel and has Split right, Split down and the reason disabled", () => {
    const sections = tabMenuSections({ ...all, pane: { label: "Git graph" }, split: { can: false, whole: true } });
    const flat = sections.flat();
    expect(flat.map((e) => e.label)).toContain("Move Git graph to side panel");
    expect(flat.map((e) => e.label)).toContain("Move Git graph to bottom panel");
    expect(sections.at(-1)!.map((e) => e.id)).toEqual(["splitRight", "splitDown", "splitNote"]);
    expect(sections.at(-1)!.every((e) => e.disabled)).toBe(true);
    const note = flat.find((e) => e.id === "splitNote")!;
    expect(note.label).toBe("Git graph needs the whole area");
    expect(note.testId).toBe("tab-menu-splitNote");
  });

  it("GH-399 an item tab: no move to a dock, Move to Files, copy paths and Reveal in Files, then Go to session and split", () => {
    const sections = tabMenuSections({ ...all, pinned: undefined, pane: { label: "File", item: "file" }, split: { can: true } });
    expect(sections.map((s) => s.map((x) => x.id))).toEqual([
      ["moveLeft", "moveRight"],
      ["close", "closeOthers", "closeRight", "closeAll", "reopen"],
      ["moveToFiles", "copyPath", "copyRel", "revealInFiles"],
      ["goToSession"],
      ["splitRight", "splitDown"],
    ]);
    const flat = sections.flat();
    expect(flat.find((e) => e.id === "moveToFiles")!.label).toBe("Move to Files");
    expect(flat.map((e) => e.id)).not.toContain("moveSide");
    expect(tabMenuSections({ ...all, pane: { label: "File", item: "file" }, split: { can: true } })[2]!.map((e) => e.id)).toEqual(["pin"]);
  });

  it("GH-400 an artifact tab: no dock moves, no file entries; Go to session and split stay; GH-176 one Move to Artifacts row", () => {
    const sections = tabMenuSections({ ...all, pinned: undefined, pane: { label: "Artifact", item: "artifact" }, split: { can: true } });
    const ids = sections.flat().map((e) => e.id);
    for (const gone of ["moveSide", "moveBottom", "moveToFiles", "copyPath", "copyRel", "revealInFiles"]) expect(ids).not.toContain(gone);
    expect(ids).toEqual(expect.arrayContaining(["goToSession", "splitRight", "splitDown", "close"]));
    expect(sections.flat().filter((e) => e.id === "moveToArtifacts")).toEqual([expect.objectContaining({ label: "Move to Artifacts", testId: "tab-menu-moveToArtifacts" })]);
  });

  it("GH-612 a file tab gets the open-in-app section after its file section, and no other tab does", () => {
    const external = [{ id: "ext:reveal" as const, how: "reveal" as const, label: "Reveal in Finder", testId: "ext-menu-reveal" }];
    const ids = (s: Parameters<typeof tabMenuSections>[0]) => tabMenuSections(s).map((x) => x.map((e) => e.id));
    expect(ids({ ...all, pane: { label: "File", item: "file" }, external })).toContainEqual(["ext:reveal"]);
    expect(ids({ ...all, pane: { label: "Files" }, external }).flat()).not.toContain("ext:reveal");
  });

  it("GH-646 the full label of an open-in-app entry reaches the tab menu as its title", () => {
    const external = [{ id: "ext:custom" as const, how: "custom" as const, label: "Open in A Long Name", title: "Open in A Long Name", testId: "ext-menu-custom" }];
    expect(tabMenuSections({ ...all, pane: { label: "File", item: "file" }, external }).flat().find((e) => e.id === "ext:custom")?.title).toBe("Open in A Long Name");
  });
});
