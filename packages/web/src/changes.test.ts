import { describe, expect, it, afterEach } from "vitest";
import type { Part, ToolStatus } from "@claude-ui/protocol";
import { applyEvent, emptySession, type SessionView } from "./store.ts";
import { baseline, callStats, fileStats, sessionChanges } from "./changes.ts";
import { loadDiffMode, repoRoot, saveDiffMode } from "./diff-mode.ts";
import { parseDiffFromFile } from "@pierre/diffs";
import { lineStats } from "./diff-stats.ts";
import { gitRows } from "./git-changes.ts";

function view(parts: Part[]): SessionView {
  return parts.reduce((s, part, i) => applyEvent(s, { type: "event", sessionId: "s", seq: i + 1, part }), emptySession());
}
const call = (id: string, tool: string, input: object, status: ToolStatus = "done", parentId?: string): Part => ({
  type: "tool_call",
  id,
  toolUseId: id,
  tool,
  input,
  status,
  ...(parentId ? { parentId } : {}),
});
const result = (id: string, output: string, original?: string | null): Part => ({
  type: "tool_result",
  id: `${id}:result`,
  toolUseId: id,
  output,
  isError: false,
  ...(original !== undefined ? { original } : {}),
});
const edit = (file_path: string, old_string: string, new_string: string, replace_all?: boolean) => ({ file_path, old_string, new_string, replace_all });

describe("sessionChanges", () => {
  it("lists files of successful Edit/Write calls in first-change order, subagent calls included", () => {
    const s = view([
      call("e1", "Edit", edit("/p/b.ts", "x", "y")),
      call("r1", "Read", { file_path: "/p/c.ts" }),
      call("w1", "Write", { file_path: "/p/a.ts", content: "a\n" }, "done", "agent1"),
      call("e2", "Edit", edit("/p/b.ts", "y", "z")),
      call("e3", "Edit", edit("/p/d.ts", "x", "y"), "error"),
      call("e4", "Edit", edit("/p/e.ts", "x", "y"), "denied"),
      call("e5", "Edit", edit("/p/f.ts", "x", "y"), "running"),
    ]);
    expect(sessionChanges(s).map((c) => [c.path, c.calls.map((x) => x.id)])).toEqual([
      ["/p/b.ts", ["e1", "e2"]],
      ["/p/a.ts", ["w1"]],
    ]);
  });

  it("takes the original file from the daemon's tool_result", () => {
    const s = view([call("e1", "Edit", edit("/p/b.ts", "x", "y")), result("e1", "ok", "x\n"), call("w1", "Write", { file_path: "/p/n.ts", content: "" }), result("w1", "ok", null)]);
    expect(sessionChanges(s).map((c) => c.original)).toEqual(["x\n", null]);
  });

  it("ignores a later call's original: after a daemon restart the first new edit's original is the file after the earlier edits", () => {
    // e1 restored from the transcript (no original), e2 live after the restart: its original already contains e1.
    const c = sessionChanges(view([call("e1", "Edit", edit("/f", "a = 1", "a = 2")), call("e2", "Edit", edit("/f", "b = 1", "b = 2")), result("e2", "ok", "a = 2\nb = 1\n")]))[0]!;
    expect(c.original).toBeUndefined();
    const before = baseline("a = 2\nb = 2\n", c)!;
    expect(before).toBe("a = 1\nb = 1\n");
    expect(fileStats(before, "a = 2\nb = 2\n", "f")).toEqual({ added: 2, removed: 2 });
  });
});

describe("baseline", () => {
  const changes = (parts: Part[]) => sessionChanges(view(parts))[0]!;

  it("is the daemon's original when known; null (created) is empty", () => {
    expect(baseline("y\n", changes([call("e1", "Edit", edit("/f", "x", "y")), result("e1", "ok", "x\n")]))).toBe("x\n");
    expect(baseline("new\n", changes([call("w1", "Write", { file_path: "/f", content: "new\n" }), result("w1", "ok", null)]))).toBe("");
  });

  it("undoes the edits backwards from the disk content without an original", () => {
    const c = changes([call("e1", "Edit", edit("/f", "b = 2", "b = 3")), call("e2", "Edit", edit("/f", "a = 1", "a = $&")), call("e3", "Edit", edit("/f", "q", "r", false))]);
    expect(baseline("a = $&\nb = 3\nr\n", c)).toBe("a = 1\nb = 2\nq\n");
  });

  it("is empty for a created file, undefined when undoing is ambiguous", () => {
    expect(baseline("n\n", changes([call("w1", "Write", { file_path: "/f", content: "n\n" }), result("w1", "File created successfully at: /f")]))).toBe("");
    expect(baseline("n\n", changes([call("w1", "Write", { file_path: "/f", content: "n\n" }), result("w1", "The file /f has been updated successfully.")]))).toBeUndefined();
    expect(baseline("y y\n", changes([call("e1", "Edit", edit("/f", "x", "y"))]))).toBeUndefined();
    expect(baseline("a\n", changes([call("e1", "Edit", edit("/f", "gone\n", ""))]))).toBeUndefined();
    expect(baseline("edited elsewhere\n", changes([call("e1", "Edit", edit("/f", "x", "y"))]))).toBeUndefined();
    // Overlapping matches: "ab" with b → aa is "aaa"; "aa" sits at 0 and 1, undoing at 0 would give "ba".
    expect(baseline("aaa", changes([call("e1", "Edit", edit("/f", "b", "aa"))]))).toBeUndefined();
    // A Write after the first call: the file before it is unknown.
    expect(baseline("n\n", changes([call("e1", "Edit", edit("/f", "x", "y")), call("w1", "Write", { file_path: "/f", content: "n\n" }), result("w1", "File created successfully at: /f")]))).toBeUndefined();
  });

  it("is undefined for a replace_all edit: the disk cannot tell the replaced text from the same text that was there before", () => {
    // File "y\nx\n", Edit x → y replace_all, disk "y\ny\n": undoing every y would give "x\nx\n", not the true "y\nx\n".
    expect(baseline("y\ny\n", changes([call("e1", "Edit", edit("/f", "x", "y", true))]))).toBeUndefined();
  });
});

describe("stats", () => {
  it("counts added and removed lines of the whole-file diff, or of the calls", () => {
    expect(fileStats("a\nb\n", "a\nc\nd\n", "f")).toEqual({ added: 2, removed: 1 });
    const c = sessionChanges(view([call("e1", "Edit", edit("/f", "x", "y\nz")), call("w1", "Write", { file_path: "/f", content: "1\n2\n" })]))[0]!;
    expect(callStats(c)).toEqual({ added: 4, removed: 1 });
  });
});

describe("textFailure", () => {
  it("counts UTF-8 bytes, not characters: a multi-byte file near 2 MiB limit triggers too_large", async () => {
    const { textFailure } = await import("./files.ts");
    // 2 MiB = 2,097,152 bytes. Chinese characters are 3 bytes each in UTF-8.
    // 699,051 characters * 3 bytes = 2,097,153 bytes (1 byte over limit)
    const tooLarge = "中".repeat(699_051);
    expect(textFailure(tooLarge)).toEqual({ text: expect.stringContaining("too large"), notice: true, hint: expect.any(String) });
    // Just under the limit: 699,050 * 3 = 2,097,150 bytes
    const ok = "中".repeat(699_050);
    expect(textFailure(ok)).toBeUndefined();
  });
});

describe("sessionChanges with aux", () => {
  it("lists edits from aux before loaded ones, without duplicates", () => {
    const loaded = view([call("e2", "Edit", { file_path: "/b.ts", old_string: "a", new_string: "b" }), result("e2", "ok")]);
    const aux = [
      { part: call("e1", "Edit", { file_path: "/a.ts", old_string: "a", new_string: "b" }), pos: 1 },
      { part: result("e1", "ok", "orig"), pos: 2 },
      { part: loaded.parts.get("e2")!, pos: 3 },
    ];
    const changes = sessionChanges({ ...loaded, older: { before: "u", pos: 5 }, aux });
    expect(changes.map((c) => c.path)).toEqual(["/a.ts", "/b.ts"]);
    expect(changes[0]!.original).toBe("orig");
  });
});

describe("diff-mode", () => {
  afterEach(() => {
    localStorage.clear();
  });

  it("loadDiffMode defaults to uncommitted and keeps a saved mode; an unknown stored value reads as uncommitted", () => {
    expect(loadDiffMode()).toBe("uncommitted");
    saveDiffMode("session");
    expect(loadDiffMode()).toBe("session");
    localStorage.setItem("claude-ui.diffMode", "nonsense");
    expect(loadDiffMode()).toBe("uncommitted");
  });

  it("repoRoot drops the prefix segments from cwd: POSIX, Windows with backslashes, empty prefix", () => {
    expect(repoRoot("/r/s/t", "s/t/")).toBe("/r");
    expect(repoRoot("C:\\r\\s", "s/")).toBe("C:\\r");
    expect(repoRoot("/r", "")).toBe("/r");
    expect(repoRoot("/r/s/", "s/")).toBe("/r");
  });
});

describe("diff-stats", () => {
  const pierre = (a: string, b: string) => {
    const { hunks } = parseDiffFromFile({ name: "f.ts", contents: a }, { name: "f.ts", contents: b });
    return { added: hunks.reduce((n, h) => n + h.additionLines, 0), removed: hunks.reduce((n, h) => n + h.deletionLines, 0) };
  };

  it.each([
    ["", "a\nb\n"],
    ["a\nb\n", ""],
    ["a\nb\nc\n", "a\nB\nc\n"],
    ["a\nb\nc", "a\nb\nc\n"],
    ["x\n", "x\n"],
    ["1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n", "1\n2\n3\n4\nfive\n6\n7\n8\n9\n10\n11\n"],
    ["+plus\n-minus\n", "-minus\n+plus\n"],
  ])("lineStats(%j, %j) equals the diffs library's counts", (a, b) => {
    expect(lineStats("f.ts", a, b)).toEqual(pierre(a, b));
  });
});

describe("git-changes", () => {
  it("gitRows makes absolute paths under the repository root, kinds from status, stats only when known", () => {
    const rows = gitRows(
      {
        prefix: "s/",
        base: "b",
        files: [
          { status: "M", path: "a.ts", added: 1, removed: 2 },
          { status: "R", path: "n.ts", oldPath: "o.ts", added: 0, removed: 0 },
          { status: "A", path: "img.png" },
          { status: "A", path: "s/u.ts", untracked: true, added: 3, removed: 0 },
          { status: "D", path: "gone.ts", added: 0, removed: 4 },
        ],
      },
      "/r/s",
    );
    expect(rows).toEqual([
      { path: "/r/a.ts", rel: "a.ts", kind: "M", stats: { added: 1, removed: 2 } },
      { path: "/r/n.ts", rel: "n.ts", oldPath: "o.ts", kind: "R", stats: { added: 0, removed: 0 } },
      { path: "/r/img.png", rel: "img.png", kind: "A" },
      { path: "/r/s/u.ts", rel: "s/u.ts", kind: "A", stats: { added: 3, removed: 0 }, untracked: true },
      { path: "/r/gone.ts", rel: "gone.ts", kind: "D", stats: { added: 0, removed: 4 } },
    ]);
    expect(gitRows({ prefix: "", files: [{ status: "M", path: "x/y.ts" }] }, "C:\\p")[0]!.path).toBe("C:\\p\\x\\y.ts");
  });

  it("gitEol turns the disk's CRLF into the repository's LF so unchanged lines do not differ; a CRLF repository keeps its CRLF", async () => {
    const { gitEol } = await import("./git-changes.ts");
    expect(gitEol("a\nb\n", "a\r\nb\r\nc\r\n")).toBe("a\nb\nc\n");
    expect(gitEol("", "x\r\n")).toBe("x\n");
    expect(gitEol("a\r\nb\r\n", "a\r\nb\r\nc\r\n")).toBe("a\r\nb\r\nc\r\n");
  });

  it("gitRows keeps the submodule marker and sets no stats", () => {
    const from = "c".repeat(40);
    expect(gitRows({ prefix: "", base: "b", files: [{ status: "M", path: "libs/lib", submodule: { from } }] }, "/p")).toEqual([{ path: "/p/libs/lib", rel: "libs/lib", kind: "M", submodule: { from } }]);
  });

  const inner = { path: "/r/tools/inner", rel: "tools/inner", kind: "nested" as const, parent: "/r", branch: "main" };

  it("gitRows turns an untracked folder of a listed nested repository into a nested row without stats or untracked", () => {
    const d = { prefix: "", base: "b", files: [{ status: "A" as const, path: "tools/inner/", untracked: true }, { status: "A" as const, path: "n.ts", untracked: true, added: 1, removed: 0 }] };
    expect(gitRows(d, "/p", { top: "/r", repos: [inner] })).toEqual([
      { path: "/p/tools/inner", rel: "tools/inner", kind: "A", nested: inner },
      { path: "/p/n.ts", rel: "n.ts", kind: "A", stats: { added: 1, removed: 0 }, untracked: true },
    ]);
  });

  it("gitRows keeps an untracked folder that is not a listed nested repository, or whose parent is another repository", () => {
    const d = { prefix: "", base: "b", files: [{ status: "A" as const, path: "tools/inner/", untracked: true }] };
    expect(gitRows(d, "/p", { top: "/r", repos: [] })).toEqual([{ path: "/p/tools/inner/", rel: "tools/inner/", kind: "A", untracked: true }]);
    expect(gitRows(d, "/p", { top: "/r", repos: [{ ...inner, parent: "/other" }] })[0]!.nested).toBeUndefined();
    expect(gitRows(d, "/p")[0]!.nested).toBeUndefined();
  });

  it("gitRows matches a nested repository on Windows without case or separator differences", () => {
    const win = { path: "C:\\R\\tools\\inner", rel: "tools/inner", kind: "nested" as const, parent: "c:/r" };
    const d = { prefix: "", base: "b", files: [{ status: "A" as const, path: "Tools/Inner/", untracked: true }] };
    expect(gitRows(d, "C:\\p", { top: "C:\\r", repos: [win] })[0]!.nested).toBe(win);
  });

  it("createLimiter runs at most N jobs at once across callers and skips queued jobs that are no longer live", async () => {
    const { createLimiter } = await import("./git-changes.ts");
    const limit = createLimiter(2);
    const rel: (() => void)[] = [];
    const ran: number[] = [];
    let live = true;
    const job = (i: number) => async () => void (ran.push(i), await new Promise<void>((r) => rel.push(r)));
    const all = [limit(() => live, job(1)), limit(() => live, job(2)), limit(() => live, job(3)), limit(() => true, job(4))];
    expect(ran).toEqual([1, 2]);
    live = false;
    rel[0]!();
    await new Promise((r) => setTimeout(r, 0));
    expect(ran).toEqual([1, 2, 4]);
    rel.forEach((r) => r());
    await Promise.all(all);
  });
});
