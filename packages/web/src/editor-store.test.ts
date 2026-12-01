// @vitest-environment jsdom
import { EditorState } from "@codemirror/state";
import { expect, it, vi, describe, afterEach, beforeEach } from "vitest";
import type { connect } from "./client.ts";
import { createEditorStore } from "./editor-store.ts";
import { emptySaved, type Saved } from "./editor-persist.ts";

type Client = ReturnType<typeof connect>;

function setup(files: Record<string, string> = { "/p/a.ts": "a\nb\nc", "/p/b.ts": "bb", "/p/c.md": "# c", "/o/x.ts": "x" }, delay: Record<string, Promise<unknown>> = {}) {
  const request = vi.fn(async (m: { type: string; path?: string; content?: string }) => {
    if (m.type === "fs.read") {
      await delay[m.path!];
      return { content: files[m.path!] ?? "", mtime: 1 };
    }
    if (m.type === "fs.write") return { mtime: 2 };
    return {};
  });
  const client = { request } as unknown as Client;
  return { store: createEditorStore(() => client), request };
}

it("open() makes a preview tab active; the next preview open replaces it in place", async () => {
  const { store } = setup();
  await store.open("/p/a.ts", { cwd: "/p" });
  expect(Object.keys(store.get().tabs)).toEqual(["/p/a.ts"]);
  expect(store.get().activePath).toBe("/p/a.ts");
  expect(store.get().tabs["/p/a.ts"]!.preview).toBe(true);
  await store.open("/p/b.ts", { cwd: "/p" });
  expect(Object.keys(store.get().tabs)).toEqual(["/p/b.ts"]);
  await store.open("/p/c.md", { cwd: "/p", preview: false });
  await store.open("/p/a.ts", { cwd: "/p" });
  expect(Object.keys(store.get().tabs)).toEqual(["/p/a.ts", "/p/c.md"]);
  expect(store.get().tabs["/p/c.md"]!.preview).toBeUndefined();
});

it("a late reply of an older preview open does not take the preview slot or the focus", async () => {
  let release!: () => void;
  const slow = new Promise<void>((r) => (release = r));
  const { store } = setup(undefined, { "/p/a.ts": slow });
  const first = store.open("/p/a.ts", { cwd: "/p" });
  await store.open("/p/b.ts", { cwd: "/p" });
  release();
  await first;
  expect(store.get().activePath).toBe("/p/b.ts");
  expect(Object.keys(store.get().tabs)).toEqual(["/p/b.ts"]);
});

it("open with a line sets goto for that path; a markdown file opened at a line sets sourceOnly", async () => {
  const { store } = setup();
  await store.open("/p/a.ts", { cwd: "/p", line: 2 });
  expect(store.get().goto).toMatchObject({ path: "/p/a.ts", line: 2 });
  const key = store.get().goto!.key;
  await store.open("/p/a.ts", { cwd: "/p", line: 2 });
  expect(store.get().goto!.key).toBe(key + 1);
  await store.open("/p/c.md", { cwd: "/p", line: 1 });
  expect(store.get().sourceOnly).toBe("/p/c.md");
  await store.open("/p/c.md", { cwd: "/p" });
  expect(store.get().sourceOnly).toBeUndefined();
  store.clearGoto();
  expect(store.get().goto).toBeUndefined();
});

it("a file outside cwd opened with outside: true is a tab with outside set; the preview scope includes it", async () => {
  const { store } = setup();
  await store.open("/o/x.ts", { cwd: "/p", outside: true });
  expect(store.get().tabs["/o/x.ts"]!.outside).toBe(true);
  await store.open("/p/a.ts", { cwd: "/p", outside: false });
  // The outside file held the one preview slot of the dialog's scope: the next preview replaces it.
  expect(Object.keys(store.get().tabs)).toEqual(["/p/a.ts"]);
});

it("park/takeParked returns the parked state only while its document equals the draft; close, move and delete drop it", async () => {
  const { store } = setup();
  await store.open("/p/a.ts", { cwd: "/p", preview: false });
  await store.open("/p/b.ts", { cwd: "/p", preview: false });
  const park = (p: string, doc: string) => store.park(p, EditorState.create({ doc }));
  park("/p/a.ts", "a\nb\nc");
  expect(store.takeParked("/p/a.ts")?.doc.toString()).toBe("a\nb\nc");
  expect(store.takeParked("/p/a.ts")).toBeUndefined();
  park("/p/a.ts", "stale");
  expect(store.takeParked("/p/a.ts")).toBeUndefined();
  park("/p/a.ts", "a\nb\nc");
  store.moved("/p/a.ts", "/p/z.ts");
  expect(store.takeParked("/p/a.ts")).toBeUndefined();
  expect(store.takeParked("/p/z.ts")?.doc.toString()).toBe("a\nb\nc");
  park("/p/b.ts", "bb");
  store.close("/p/b.ts");
  expect(store.takeParked("/p/b.ts")).toBeUndefined();
  // A view that unmounts after its tab closed does not leave a state behind.
  park("/p/b.ts", "bb");
  expect(store.takeParked("/p/b.ts")).toBeUndefined();
});

it("close() of a dirty tab asks; Cancel keeps it", async () => {
  const { store } = setup();
  await store.open("/p/a.ts", { cwd: "/p", preview: false });
  store.update("/p/a.ts", (t) => ({ ...t, draft: "x" }));
  const confirmFn = vi.fn(() => false);
  vi.stubGlobal("confirm", confirmFn);
  store.close("/p/a.ts");
  expect(confirmFn).toHaveBeenCalledWith("Discard unsaved changes to a.ts?");
  expect(store.get().tabs["/p/a.ts"]).toBeDefined();
  confirmFn.mockReturnValue(true);
  store.close("/p/a.ts");
  expect(store.get().tabs["/p/a.ts"]).toBeUndefined();
  vi.unstubAllGlobals();
});

it("save writes the draft, clears dirty and bumps the git nudge", async () => {
  const { store, request } = setup();
  await store.open("/p/a.ts", { cwd: "/p", preview: false });
  store.update("/p/a.ts", (t) => ({ ...t, draft: "new" }));
  const nudge = store.get().gitNudge;
  await store.save("/p/a.ts");
  expect(request).toHaveBeenCalledWith({ type: "fs.write", path: "/p/a.ts", content: "new", baseMtime: 1 });
  expect(store.get().tabs["/p/a.ts"]!.disk).toBe("new");
  expect(store.get().gitNudge).toBe(nudge + 1);
});

it("GH-399 toItem pins, keeps the draft and the parked state, and Files' active moves to its next tab", async () => {
  const { store } = setup();
  await store.open("/p/a.ts", { cwd: "/p", preview: false });
  await store.open("/p/b.ts", { cwd: "/p", preview: false });
  store.update("/p/b.ts", (t) => ({ ...t, draft: "edited" }));
  const st = EditorState.create({ doc: "edited" });
  store.park("/p/b.ts", st);
  store.toItem("/p/b.ts");
  expect(store.get().tabs["/p/b.ts"]).toMatchObject({ item: true, draft: "edited" });
  expect(store.get().tabs["/p/b.ts"]!.preview).toBeUndefined();
  expect(store.get().activePath).toBe("/p/a.ts");
  expect(store.takeParked("/p/b.ts")).toBe(st);
});

it("GH-399 toFiles clears item and makes the tab Files' active one", async () => {
  const { store } = setup();
  await store.open("/p/a.ts", { cwd: "/p", preview: false, item: true });
  store.toFiles("/p/a.ts");
  expect(store.get().tabs["/p/a.ts"]!.item).toBeUndefined();
  expect(store.get().activePath).toBe("/p/a.ts");
});

it("GH-399 open({item}) creates a pinned item tab and never takes the preview slot", async () => {
  const { store } = setup();
  await store.open("/p/a.ts", { cwd: "/p" });
  await store.open("/p/b.ts", { cwd: "/p", item: true });
  expect(store.get().tabs["/p/b.ts"]).toMatchObject({ item: true });
  expect(store.get().tabs["/p/b.ts"]!.preview).toBeUndefined();
  expect(store.get().tabs["/p/a.ts"]!.preview).toBe(true);
  await store.open("/p/c.md", { cwd: "/p" });
  expect(Object.keys(store.get().tabs)).toEqual(["/p/c.md", "/p/b.ts"]);
});

it("GH-399 discard drops tabs without asking, also dirty ones", async () => {
  const { store } = setup();
  const ask = vi.spyOn(globalThis, "confirm").mockReturnValue(false);
  await store.open("/p/a.ts", { cwd: "/p", preview: false });
  await store.open("/p/b.ts", { cwd: "/p", preview: false });
  store.update("/p/a.ts", (t) => ({ ...t, draft: "x" }));
  store.discard(["/p/a.ts", "/p/b.ts"]);
  expect(Object.keys(store.get().tabs)).toEqual([]);
  expect(ask).not.toHaveBeenCalled();
  ask.mockRestore();
});

describe("editor-store-restore", () => {
  type Client = ReturnType<typeof connect>;
  type Msg = { type: string; path?: string; content?: string; baseMtime?: number };

  const err = (code: string, message = code) => Object.assign(new Error(message), { code });
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup(saved: Partial<Saved>, files: Record<string, { content: string; mtime: number }>, createFails?: string) {
    const disk = { ...files };
    const request = vi.fn(async (m: Msg) => {
      if (m.type === "fs.read") {
        const f = disk[m.path!];
        if (!f) throw err("not_found", `file is gone: ${m.path}`);
        return f;
      }
      if (m.type === "fs.create") {
        if (createFails) throw err(createFails);
        disk[m.path!] = { content: "", mtime: 1 };
        return { path: m.path };
      }
      if (m.type === "fs.write") {
        disk[m.path!] = { content: m.content!, mtime: 9 };
        return { mtime: 9 };
      }
      return {};
    });
    const write = vi.fn();
    let client: Client | undefined = { request } as unknown as Client;
    const store = createEditorStore(() => client, { load: () => ({ ...emptySaved(), ...saved }), write });
    return { store, request, write, disconnect: () => (client = undefined), connect: () => (client = { request } as unknown as Client), disk };
  }

  const lastWrite = (write: ReturnType<typeof vi.fn>): Saved => write.mock.calls.at(-1)![0];

  it("restore rebuilds tabs in saved order with active, preview and item flags", async () => {
    const { store } = setup(
      { tabs: [{ path: "/p/b" }, { path: "/p/a", preview: true }, { path: "/p/i", item: true }], active: "/p/a", recent: ["/p/a", "/p/b"] },
      { "/p/a": { content: "A", mtime: 1 }, "/p/b": { content: "B", mtime: 1 }, "/p/i": { content: "I", mtime: 1 } },
    );
    await store.restore();
    expect(Object.keys(store.get().tabs)).toEqual(["/p/b", "/p/a", "/p/i"]);
    expect(store.get().activePath).toBe("/p/a");
    expect(store.get().tabs["/p/a"]!.preview).toBe(true);
    expect(store.get().tabs["/p/i"]!.item).toBe(true);
    expect(store.get().recent).toEqual(["/p/a", "/p/b"]);
  });

  it("a clean missing file is dropped, a dirty one becomes a gone tab with its draft, an item without draft is left to its file tab", async () => {
    const { store } = setup(
      { tabs: [{ path: "/p/clean" }, { path: "/p/dirty" }, { path: "/p/item", item: true }, { path: "/p/ok" }], drafts: { "/p/dirty": { draft: "mine", mtime: 1 } } },
      { "/p/ok": { content: "ok", mtime: 1 } },
    );
    await store.restore();
    expect(Object.keys(store.get().tabs)).toEqual(["/p/dirty", "/p/ok"]);
    expect(store.get().tabs["/p/dirty"]).toMatchObject({ gone: true, draft: "mine", error: "Deleted on disk. Save creates it again." });
  });

  it("open() of a pending path before restore takes its draft; restore keeps that tab", async () => {
    const { store } = setup({ tabs: [{ path: "/p/a", item: true }, { path: "/p/b" }], drafts: { "/p/a": { draft: "mine", mtime: 1 } } }, { "/p/a": { content: "A", mtime: 1 }, "/p/b": { content: "B", mtime: 1 } });
    await store.open("/p/a", { cwd: "/p", item: true });
    expect(store.get().tabs["/p/a"]).toMatchObject({ draft: "mine", disk: "A" });
    await store.restore();
    expect(store.get().tabs["/p/a"]!.draft).toBe("mine");
    expect(Object.keys(store.get().tabs)).toContain("/p/b");
  });

  it("a write before restore finishes never erases saved drafts: no write before restore; a write after a partial restore merges the pending entries", async () => {
    const { store, write, disconnect, connect } = setup(
      { tabs: [{ path: "/p/a" }, { path: "/p/b" }], active: "/p/b", drafts: { "/p/b": { draft: "mine", mtime: 1 } } },
      { "/p/a": { content: "A", mtime: 1 }, "/p/b": { content: "B", mtime: 1 } },
    );
    await store.open("/p/a", { cwd: "/p", preview: false });
    store.update("/p/a", (t) => ({ ...t, draft: "typed" }));
    await vi.advanceTimersByTimeAsync(1000);
    window.dispatchEvent(new Event("pagehide"));
    expect(write).not.toHaveBeenCalled();
    // restore interrupted by a disconnect: /p/b stays pending and survives a later write
    disconnect();
    await store.restore();
    connect();
    store.update("/p/a", (t) => ({ ...t, draft: "typed more" }));
    await vi.advanceTimersByTimeAsync(400);
    const w = lastWrite(write);
    expect(w.tabs.map((t) => t.path)).toEqual(["/p/a", "/p/b"]);
    expect(w.drafts["/p/b"]).toEqual({ draft: "mine", mtime: 1 });
    expect(w.drafts["/p/a"]!.draft).toBe("typed more");
    expect(w.active).toBe("/p/a");
    // second restore (next connected) reads the pending entry
    await store.restore();
    expect(store.get().tabs["/p/b"]).toMatchObject({ draft: "mine" });
  });

  it("after restore every change is written, debounced, and flushed on pagehide", async () => {
    const { store, write } = setup({ tabs: [{ path: "/p/a" }] }, { "/p/a": { content: "A", mtime: 1 } });
    await store.restore();
    await vi.advanceTimersByTimeAsync(400);
    write.mockClear();
    store.update("/p/a", (t) => ({ ...t, draft: "1" }));
    store.update("/p/a", (t) => ({ ...t, draft: "12" }));
    expect(write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(write).toHaveBeenCalledTimes(1);
    expect(lastWrite(write).drafts["/p/a"]!.draft).toBe("12");
    store.update("/p/a", (t) => ({ ...t, draft: "123" }));
    window.dispatchEvent(new Event("pagehide"));
    expect(lastWrite(write).drafts["/p/a"]!.draft).toBe("123");
  });

  it("restore is idempotent", async () => {
    const { store, request } = setup({ tabs: [{ path: "/p/a" }] }, { "/p/a": { content: "A", mtime: 1 } });
    await Promise.all([store.restore(), store.restore()]);
    await store.restore();
    expect(request.mock.calls.filter(([m]) => m.type === "fs.read")).toHaveLength(1);
  });

  it("a disconnect during restore keeps the entry pending for the next connected", async () => {
    const { store, disconnect, connect } = setup({ tabs: [{ path: "/p/a" }] }, { "/p/a": { content: "A", mtime: 1 } });
    disconnect();
    await store.restore();
    expect(store.get().tabs).toEqual({});
    connect();
    await store.restore();
    expect(Object.keys(store.get().tabs)).toEqual(["/p/a"]);
  });

  it("recent moves the new active path to the front and closed paths leave the written list", async () => {
    const { store, write } = setup({ tabs: [{ path: "/p/a" }, { path: "/p/b" }], active: "/p/a", recent: ["/p/a", "/p/b"] }, { "/p/a": { content: "A", mtime: 1 }, "/p/b": { content: "B", mtime: 1 } });
    await store.restore();
    store.setActive("/p/b");
    expect(store.get().recent).toEqual(["/p/b", "/p/a"]);
    store.discard(["/p/a"]);
    await vi.advanceTimersByTimeAsync(400);
    expect(lastWrite(write).recent).toEqual(["/p/b"]);
  });

  it("save of a gone tab creates the file, then writes without baseMtime", async () => {
    const { store, request, disk } = setup({ tabs: [{ path: "/p/a" }], drafts: { "/p/a": { draft: "mine", mtime: 1 } } }, {});
    await store.restore();
    await store.save("/p/a");
    const types = request.mock.calls.map(([m]) => m.type).filter((t) => t.startsWith("fs.c") || t === "fs.write");
    expect(types).toEqual(["fs.create", "fs.write"]);
    expect(request.mock.calls.find(([m]) => m.type === "fs.write")![0].baseMtime).toBeUndefined();
    expect(disk["/p/a"]!.content).toBe("mine");
    expect(store.get().tabs["/p/a"]).toMatchObject({ disk: "mine", draft: "mine", gone: undefined, error: undefined });
  });

  it("save of a gone tab whose file came back shows a conflict and does not write", async () => {
    const { store, request } = setup({ tabs: [{ path: "/p/a" }], drafts: { "/p/a": { draft: "mine", mtime: 1 } } }, {});
    await store.restore();
    request.mockImplementation(async (m: Msg) => {
      if (m.type === "fs.create") throw err("exists");
      if (m.type === "fs.read") return { content: "back", mtime: 4 };
      return {};
    });
    await store.save("/p/a");
    await vi.advanceTimersByTimeAsync(0);
    expect(request.mock.calls.some(([m]) => m.type === "fs.write")).toBe(false);
    expect(store.get().tabs["/p/a"]).toMatchObject({ draft: "mine", conflict: { content: "back", mtime: 4 } });
  });

  it("two reloads keep a conflict; save never writes while in conflict (a plain save would send the newer mtime as base)", async () => {
    const disk = { "/p/a": { content: "theirs", mtime: 2 } };
    let written: Saved | undefined;
    const first = setup({ tabs: [{ path: "/p/a" }], drafts: { "/p/a": { draft: "mine", mtime: 1 } } }, disk);
    await first.store.restore();
    expect(first.store.get().tabs["/p/a"]).toMatchObject({ draft: "mine", disk: "theirs", conflict: { content: "theirs", mtime: 2 } });
    first.store.update("/p/a", (t) => ({ ...t }));
    await vi.advanceTimersByTimeAsync(400);
    written = lastWrite(first.write);
    expect(written.drafts["/p/a"]).toEqual({ draft: "mine", mtime: 2, conflict: true });
    const second = setup(written, disk);
    await second.store.restore();
    expect(second.store.get().tabs["/p/a"]).toMatchObject({ draft: "mine", conflict: { content: "theirs", mtime: 2 } });
    await second.store.save("/p/a");
    expect(second.request.mock.calls.some(([m]) => m.type === "fs.write")).toBe(false);
  });

  it("open() of a pending draft whose file is gone keeps a gone tab with the draft, and the next write keeps the draft", async () => {
    const { store, write } = setup({ tabs: [{ path: "/p/a", item: true }], drafts: { "/p/a": { draft: "mine", mtime: 1 } } }, {});
    await store.open("/p/a", { cwd: "/p", item: true });
    expect(store.get().tabs["/p/a"]).toMatchObject({ gone: true, draft: "mine", item: true });
    await store.restore();
    await vi.advanceTimersByTimeAsync(400);
    expect(lastWrite(write).drafts["/p/a"]!.draft).toBe("mine");
  });

  it("open() of a pending draft during a disconnect puts the entry back; the next open or restore still has the draft", async () => {
    const { store, write, disconnect, connect } = setup({ tabs: [{ path: "/p/a", item: true }], drafts: { "/p/a": { draft: "mine", mtime: 1 } } }, { "/p/a": { content: "A", mtime: 1 } });
    disconnect();
    await store.open("/p/a", { cwd: "/p", item: true });
    expect(store.get().tabs["/p/a"]).toBeUndefined();
    connect();
    await store.restore();
    expect(store.get().tabs["/p/a"]).toMatchObject({ draft: "mine", disk: "A" });
    await vi.advanceTimersByTimeAsync(400);
    expect(lastWrite(write).drafts["/p/a"]!.draft).toBe("mine");
  });

  it("after forget() (unpair) pagehide and timers write nothing", async () => {
    const { store, write } = setup({ tabs: [{ path: "/p/a" }] }, { "/p/a": { content: "A", mtime: 1 } });
    await store.restore();
    store.update("/p/a", (t) => ({ ...t, draft: "x" }));
    store.forget();
    window.dispatchEvent(new Event("pagehide"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(write).not.toHaveBeenCalled();
  });

  it("a drafts write that fails sets draftsNotKept; a later good write clears it", async () => {
    const { store, write } = setup({ tabs: [{ path: "/p/a" }] }, { "/p/a": { content: "A", mtime: 1 } });
    await store.restore();
    write.mockReturnValue(false);
    store.update("/p/a", (t) => ({ ...t, draft: "x" }));
    await vi.advanceTimersByTimeAsync(400);
    expect(store.get().draftsNotKept).toBe(true);
    write.mockReturnValue(true);
    store.update("/p/a", (t) => ({ ...t, draft: "xy" }));
    await vi.advanceTimersByTimeAsync(400);
    expect(store.get().draftsNotKept).toBeFalsy();
  });

  it("a draft of a path that is no longer allowed says so, not 'Deleted on disk'", async () => {
    const { store, request } = setup({ tabs: [{ path: "/p/a" }], drafts: { "/p/a": { draft: "mine", mtime: 1 } } }, {});
    request.mockImplementation(async () => {
      throw err("path_not_allowed", "refused path: /p/a");
    });
    await store.restore();
    expect(store.get().tabs["/p/a"]).toMatchObject({ gone: true, draft: "mine", error: "refused path: /p/a" });
  });

  it("a write during the pending read of open() keeps the saved draft", async () => {
    const { store, write, request, disconnect, connect } = setup({ tabs: [{ path: "/p/a", item: true }], drafts: { "/p/a": { draft: "mine", mtime: 1 } } }, { "/p/a": { content: "A", mtime: 1 }, "/p/c": { content: "C", mtime: 1 } });
    disconnect();
    await store.restore(); // restored, /p/a stays pending
    connect();
    await store.open("/p/c", { cwd: "/p", preview: false });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const base = request.getMockImplementation()!;
    request.mockImplementation(async (m: Msg) => {
      if (m.type === "fs.read" && m.path === "/p/a") await gate;
      return base(m);
    });
    const opening = store.open("/p/a", { cwd: "/p", item: true });
    store.update("/p/c", (t) => ({ ...t, draft: "typed" }));
    await vi.advanceTimersByTimeAsync(400);
    expect(lastWrite(write).drafts["/p/a"]).toEqual({ draft: "mine", mtime: 1 });
    release();
    await opening;
    expect(store.get().tabs["/p/a"]).toMatchObject({ draft: "mine" });
  });
});
