// Consolidated pure-logic helper tests (repos, smooth, sha256, context-menu-key, ansi, launch-queue, rewind, list-delta, timeline, shells, labels).
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GitCommit, GitRepo, HistoryEntry, Part } from "@claude-ui/protocol";
import { parseAnsi } from "./ansi.ts";
import { swallowKeyFollowup } from "./context-menu-key.ts";
import { iconSrc, projectLabel, setLabels, sideLabel, withLabel } from "./labels.ts";
import { applyLaunch } from "./launch-queue.ts";
import { applyListReply } from "./list-delta.ts";
import { defaultRepo, repoDir } from "./repos.ts";
import { rewindOptions } from "./rewind.ts";
import { sha256Hex } from "./sha256.ts";
import { shellsOf } from "./shells.ts";
import { nextRevealLength } from "./smooth.ts";
import { applyEvent, emptySession } from "./store.ts";
import { projectName } from "./tabs.ts";
import { previousOf, timelineRows, visibleRows } from "./timeline.ts";

describe("repos", () => {
  it("repoDir spells the top from the cwd", () => {
    expect(repoDir("/p/ws", "")).toBe("/p/ws");
    expect(repoDir("/p/ws", "api")).toBe("/p/ws/api");
    expect(repoDir("/m/pa", "..")).toBe("/m");
    expect(repoDir("/m/pa", "../x/y")).toBe("/m/x/y");
    expect(repoDir("C:\\w", "a/b")).toBe("C:\\w\\a\\b");
  });

  it("defaultRepo is the first entry not outside the roots", () => {
    const r = (path: string, outsideRoots?: true): GitRepo => ({ path, rel: path, kind: "nested", ...(outsideRoots && { outsideRoots }) });
    expect(defaultRepo([r("/a", true), r("/b"), r("/c")])?.path).toBe("/b");
    expect(defaultRepo([r("/a", true)])).toBeUndefined();
    expect(defaultRepo([])).toBeUndefined();
  });
});

describe("nextRevealLength", () => {
  it("reveals at a steady minimum pace for a small backlog", () => {
    expect(nextRevealLength(0, 10, 16)).toBe(2); // 120 chars/s * 16ms ≈ 1.9 → 2
  });

  it("catches up faster when the backlog is large, never overshooting", () => {
    const n = nextRevealLength(0, 1000, 16);
    expect(n).toBeGreaterThan(20);
    expect(nextRevealLength(995, 1000, 1000)).toBe(1000);
  });

  it("reveals at least one char per frame and nothing when caught up", () => {
    expect(nextRevealLength(5, 6, 1)).toBe(6);
    expect(nextRevealLength(6, 6, 16)).toBe(6);
  });
});

describe("sha256Hex", () => {
  const ref = (x: string) => createHash("sha256").update(x).digest("hex");

  it("matches node:crypto for ascii, empty, multi-byte and a 1 MB string", () => {
    const samples = [
      "",
      "abc",
      "a".repeat(55),
      "a".repeat(56),
      "a".repeat(64),
      "session-id-1234",
      "héllo wörld ✦ 日本語 😀",
      "x".repeat(1_000_000),
    ];
    for (const s of samples) expect(sha256Hex(s)).toBe(ref(s));
  });
});

describe("swallowKeyFollowup", () => {
  const event = (isTrusted: boolean) => {
    const e = { nativeEvent: { isTrusted }, preventDefault: vi.fn(), preventBaseUIHandler: vi.fn() };
    return e as unknown as Parameters<typeof swallowKeyFollowup>[0] & typeof e;
  };

  it("swallows a trusted contextmenu within the window after the key opened the menu", () => {
    const e = event(true);
    swallowKeyFollowup(e, { current: performance.now() });
    expect(e.preventDefault).toHaveBeenCalled();
    expect(e.preventBaseUIHandler).toHaveBeenCalled();
  });

  it("lets a later one, an untrusted one (the key's own dispatch) and one without a key press through", () => {
    for (const [trusted, at] of [[true, performance.now() - 5000], [false, performance.now()], [true, -Infinity]] as const) {
      const e = event(trusted);
      swallowKeyFollowup(e, { current: at });
      expect(e.preventDefault).not.toHaveBeenCalled();
    }
  });
});

describe("parseAnsi", () => {
  it("splits colored text and resets", () => {
    expect(parseAnsi("a\x1b[31mred\x1b[0mb")).toEqual([
      { text: "a", style: {} },
      { text: "red", style: { color: "#cd3131" } },
      { text: "b", style: {} },
    ]);
  });

  it("combines bold, bright, background, 256 and truecolor", () => {
    expect(parseAnsi("\x1b[1;92;44mx")[0]?.style).toEqual({ fontWeight: "bold", color: "#23d18b", backgroundColor: "#2472c8" });
    expect(parseAnsi("\x1b[38;5;196mx")[0]?.style).toEqual({ color: "rgb(255,0,0)" });
    expect(parseAnsi("\x1b[48;2;1;2;3mx")[0]?.style).toEqual({ backgroundColor: "rgb(1,2,3)" });
    expect(parseAnsi("\x1b[31m\x1b[39mx")[0]?.style).toEqual({});
  });

  it("drops non-color escapes and keeps plain text as is", () => {
    expect(parseAnsi("\x1b[2K\x1b]0;title\x07ok")).toEqual([{ text: "ok", style: {} }]);
    expect(parseAnsi("plain\ntext")).toEqual([{ text: "plain\ntext", style: {} }]);
  });
});

describe("launch queue (claude-ui open into the open app window)", () => {
  const loc = () => ({ origin: "http://127.0.0.1:4744", hash: "#old" });

  it("sets the hash of a same-origin launch URL: pairing token and session deep link", () => {
    const l = loc();
    expect(applyLaunch({ targetURL: "http://127.0.0.1:4744/#token=abc" }, l, "")).toBe(true);
    expect(l.hash).toBe("#token=abc");
    expect(applyLaunch({ targetURL: "http://127.0.0.1:4744/#sess-2" }, l, "")).toBe(true);
    expect(l.hash).toBe("#sess-2");
  });

  it("ignores the token this browser already holds (no reload of a paired window), applies another one", () => {
    const l = loc();
    expect(applyLaunch({ targetURL: "http://127.0.0.1:4744/#token=abc" }, l, "abc")).toBe(false);
    expect(l.hash).toBe("#old");
    expect(applyLaunch({ targetURL: "http://127.0.0.1:4744/#token=new" }, l, "abc")).toBe(true);
  });

  it("ignores another origin, no fragment, the same fragment and a missing URL", () => {
    const l = loc();
    for (const targetURL of ["http://evil.example/#x", "http://127.0.0.1:4744/", "http://127.0.0.1:4744/#old", undefined]) expect(applyLaunch({ targetURL }, l, "")).toBe(false);
    expect(l.hash).toBe("#old");
  });
});

describe("rewindOptions", () => {
  const preview = (filesChanged: string[], conversation: boolean) => ({ filesChanged, insertions: 1, deletions: 0, conversation });

  it("offers the three /rewind modes when the checkpoint has tracked file changes", () => {
    expect(rewindOptions(preview(["/r/a.ts"], true)).map((o) => o.mode)).toEqual(["both", "conversation", "code"]);
  });

  it("hides code options when the checkpoint has no tracked file changes", () => {
    expect(rewindOptions(preview([], true)).map((o) => o.mode)).toEqual(["conversation"]);
  });

  it("offers only code for the first prompt, nothing when it changed no files", () => {
    expect(rewindOptions(preview(["/r/a.ts"], false)).map((o) => o.mode)).toEqual(["code"]);
    expect(rewindOptions(preview([], false))).toEqual([]);
  });

  it("offers only the modes the engine lists", () => {
    expect(rewindOptions({ ...preview(["/r/a.ts"], true), modes: ["both"] }).map((o) => o.mode)).toEqual(["both"]);
    expect(rewindOptions({ ...preview([], true), modes: ["conversation"] }).map((o) => o.mode)).toEqual(["conversation"]);
  });
});

describe("applyListReply", () => {
  const row = (id: string, title = id) => ({ id, title });

  it("takes the sessions of a whole reply", () => {
    expect(applyListReply([row("old")], { sessions: [row("a"), row("b")] })).toEqual([row("a"), row("b")]);
    expect(applyListReply(undefined, { sessions: [row("a")] })).toEqual([row("a")]);
  });

  it("updates a changed row, adds a new one and orders by ids", () => {
    const base = [row("a"), row("b"), row("c")];
    expect(applyListReply(base, { delta: true, ids: ["c", "a", "d", "b"], sessions: [row("a", "renamed"), row("d")] })).toEqual([row("c"), row("a", "renamed"), row("d"), row("b")]);
  });

  it("drops a row whose id is no longer listed", () => {
    expect(applyListReply([row("a"), row("b")], { delta: true, ids: ["b"], sessions: [] })).toEqual([row("b")]);
  });

  it("gives undefined when a listed id has no known row or there is no base", () => {
    expect(applyListReply([row("a")], { delta: true, ids: ["a", "x"], sessions: [] })).toBeUndefined();
    expect(applyListReply(undefined, { delta: true, ids: [], sessions: [] })).toBeUndefined();
    expect(applyListReply([row("a")], { delta: true, sessions: [] })).toBeUndefined();
  });
});

describe("timeline", () => {
  const e = (id: string, time: number): HistoryEntry => ({ id, time, reason: "save", size: 1 });
  const c = (hash: string, time: number): GitCommit => ({ hash, parents: [], author: "a", email: "a@example.com", time, subject: hash, refs: [] });

  it("merges both sources newest first (commit seconds against entry milliseconds)", () => {
    const rows = timelineRows([e("e1", 5_000), e("e2", 9_000)], [c("c1", 7), c("c2", 2)]);
    expect(rows.map((r) => r.key)).toEqual(["h:e2", "g:c1", "h:e1", "g:c2"]);
  });

  it("the filter hides one source", () => {
    const rows = timelineRows([e("e1", 5_000)], [c("c1", 7)]);
    expect(visibleRows(rows, { history: true, git: false }).map((r) => r.source)).toEqual(["history"]);
    expect(visibleRows(rows, { history: false, git: true }).map((r) => r.source)).toEqual(["git"]);
    expect(visibleRows(rows, { history: false, git: false })).toEqual([]);
  });

  it("previous is the next older row of the same source, also when the filter hides the rows between", () => {
    const rows = timelineRows([e("e1", 5_000), e("e2", 9_000)], [c("c1", 7), c("c2", 2)]);
    expect(previousOf(rows, rows[0]!)?.key).toBe("h:e1");
    expect(previousOf(rows, rows[1]!)?.key).toBe("g:c2");
    expect(previousOf(rows, rows[2]!)).toBeUndefined();
    expect(previousOf(rows, rows[3]!)).toBeUndefined();
  });
});

describe("shellsOf", () => {
  const bash = (id: string, input: object, status: "running" | "done" | "stopped", shell?: "foreground" | "background"): Part => ({ type: "tool_call", id, toolUseId: id, tool: "Bash", input, status, shell });
  const view = (...parts: Part[]) => parts.reduce((v, part, i) => applyEvent(v, { type: "event", sessionId: "s", seq: i + 1, part }), emptySession());

  it("shellsOf lists background shells of any status, running first, newest first; not foreground or plain Bash", () => {
    const v = view(
      bash("old", { command: "a", run_in_background: true }, "done"),
      bash("run1", { command: "b", run_in_background: true }, "running"),
      bash("plain", { command: "c" }, "running"),
      bash("fg", { command: "d" }, "running", "foreground"),
      bash("moved", { command: "e" }, "stopped", "background"),
      bash("run2", { command: "f" }, "running", "background"),
    );
    expect(shellsOf(v).map((c) => c.id)).toEqual(["run2", "run1", "moved", "old"]);
  });

  it("shellsOf lists a background shell started inside a subagent run", () => {
    const v = view({ ...bash("sub1", { command: "npm run dev", run_in_background: true }, "running"), parentId: "agent1" } as Part, bash("fg", { command: "ls" }, "done"));
    expect(shellsOf(v).map((c) => c.id)).toEqual(["sub1"]);
  });

  it("shellsOf lists a ! command moved to the background with its output; not a foreground one (GH-485)", () => {
    const b = (id: string, shell?: "background"): Part => ({ type: "bash", id, command: `cmd-${id}`, stdout: "a", stderr: "", status: "running", ...(shell && { shell }) });
    const v = view(b("fg"), b("bg", "background"));
    expect(shellsOf(v)).toMatchObject([{ toolUseId: "bg", input: { command: "cmd-bg" }, status: "running", text: "a" }]);
  });
});

describe("labels", () => {
  afterEach(() => setLabels(undefined));

  it("withLabel adds, replaces, trims and removes", () => {
    const a = withLabel({}, "/p", { name: "  App  ", icon: "🚀" });
    expect(a).toEqual({ "/p": { name: "App", icon: "🚀" } });
    expect(withLabel(a, "/p", { name: "B" })).toEqual({ "/p": { name: "B" } });
    expect(withLabel(a, "/p", undefined)).toEqual({});
    expect(withLabel(a, "/p", { name: "  " })).toEqual({});
    expect(a).toEqual({ "/p": { name: "App", icon: "🚀" } });
  });

  it("projectName is the folder name until a label names the project", () => {
    expect(projectName("/work/app")).toBe("app");
    setLabels({ projects: { "/work/app": { name: "Shop" } }, sides: { local: { icon: "💻" } } });
    expect(projectName("/work/app")).toBe("Shop");
    expect(projectName("/work/other")).toBe("other");
    expect(projectLabel("/work/app")?.name).toBe("Shop");
    expect(sideLabel("local")?.icon).toBe("💻");
  });

  it("iconSrc gives only raster data URLs as image source", () => {
    expect(iconSrc("data:image/png;base64,AAAA")).toBe("data:image/png;base64,AAAA");
    expect(iconSrc("data:image/svg+xml;base64,AAAA")).toBeUndefined();
    expect(iconSrc("javascript:alert(1)")).toBeUndefined();
    expect(iconSrc("🚀")).toBeUndefined();
    expect(iconSrc(undefined)).toBeUndefined();
  });
});
