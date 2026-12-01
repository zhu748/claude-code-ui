import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, utimesSync, writeFileSync, chmodSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi, afterEach } from "vitest";
import { type HistoryReason, rewordArgv, tagCreateArgv, tagDeleteArgv, tagDeleteRemoteArgv } from "@claude-ui/protocol";
import { gitCommitAction, gitCommitMenu, gitReword, writeConfig, gitTag, gitTagCreate, gitTagSigning } from "../src/git-write.ts";
import { gitDiff } from "../src/git.ts";
import { setGitRunner, threadRunner } from "../src/git-runner.ts";
import { gitTagDelete, gitTagRemote } from "../src/git-remote.ts";

vi.setConfig({ testTimeout: process.platform === "win32" ? 120_000 : 60_000 });
const run = (cwd: string, ...args: string[]) => {
  const env = { ...process.env };
  delete env.GIT_DIR;
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.editor=true", ...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
};
const put = (dir: string, f: string, text: string) => writeFileSync(join(dir, f), text);
const read = (dir: string, f: string) => readFileSync(join(dir, f), "utf8");
const head = (dir: string, rev = "HEAD") => run(dir, "rev-parse", rev);
/** main: a.txt "1", then "2", then "3" (commits c1..c3); branch `other` from c1 adds b.txt. */
function repo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gca-")));
  const dir = join(root, "r");
  mkdirSync(dir);
  run(dir, "init", "-q", "-b", "main");
  for (const n of ["1", "2", "3"]) {
    put(dir, "a.txt", `${n}\n`);
    run(dir, "add", "-A");
    run(dir, "commit", "-q", "-m", `c${n}`);
  }
  run(dir, "branch", "other", "HEAD~2");
  const seen: { path: string; reason: HistoryReason; text: string }[] = [];
  return { root, dir, o: { allowed: (p: string) => p.startsWith(root), snapshot: (p: string, reason: HistoryReason, c?: string) => void seen.push({ path: p, reason, text: c ?? readFileSync(p, "utf8") }) }, seen };
}
type R = ReturnType<typeof repo>;
const menu = async (r: R, hash: string, hard = false) => (await gitCommitMenu(r.dir, { ...r.o, hash, hard: hard || undefined }))!;
/** The menu, then the write the UI would send. */
async function act(r: R, action: "undo" | "revert" | "cherryPick" | "reset", hash: string, mode?: "soft" | "mixed" | "hard", over: Record<string, unknown> = {}) {
  const m = await menu(r, hash, mode === "hard");
  const argv = action === "reset" ? m.reset![mode!] : m[action];
  return gitCommitAction(r.dir, action, { ...r.o, hash, headRef: m.headRef, headHash: m.headHash, argv, mode, dirty: m.dirty, ...over });
}
const other = (r: R) => head(r.dir, "other");

describe("undo", () => {
  it("moves HEAD to the parent and keeps the changes staged", async () => {
    const r = repo();
    const parent = head(r.dir, "HEAD~1");
    await act(r, "undo", head(r.dir));
    expect(head(r.dir)).toBe(parent);
    expect(run(r.dir, "diff", "--cached", "--name-only")).toBe("a.txt");
    expect(read(r.dir, "a.txt")).toBe("3\n");
  });
  it("is available without an upstream, refused for another commit, and refused once pushed", async () => {
    const r = repo();
    expect((await menu(r, head(r.dir))).undo).toBeDefined();
    expect((await menu(r, head(r.dir, "HEAD~1"))).why?.undo).toBe("Only the current commit");
    const bare = join(r.root, "o.git");
    run(r.root, "init", "-q", "--bare", bare);
    run(r.dir, "remote", "add", "origin", bare);
    run(r.dir, "push", "-q", "-u", "origin", "main");
    expect((await menu(r, head(r.dir))).why?.undo).toBe("Already pushed to origin/main");
    await expect(act(r, "undo", head(r.dir))).rejects.toMatchObject({ code: "bad_request" });
  });
  it("is refused for the first commit", async () => {
    const r = repo();
    run(r.dir, "checkout", "-q", "--orphan", "x");
    put(r.dir, "z", "z");
    run(r.dir, "add", "-A");
    run(r.dir, "commit", "-q", "-m", "z");
    expect((await menu(r, head(r.dir))).why?.undo).toBe("This is the first commit");
  });
});

describe("revert", () => {
  it("adds a commit that undoes the change", async () => {
    const r = repo();
    await act(r, "revert", head(r.dir));
    expect(read(r.dir, "a.txt")).toBe("2\n");
    expect(run(r.dir, "log", "-1", "--format=%s")).toMatch(/^Revert "c3"/);
  });
  it("refuses a merge commit and a commit not on the branch", async () => {
    const r = repo();
    run(r.dir, "checkout", "-q", "other");
    put(r.dir, "b.txt", "b");
    run(r.dir, "add", "-A");
    run(r.dir, "commit", "-q", "-m", "b");
    run(r.dir, "checkout", "-q", "main");
    run(r.dir, "merge", "-q", "--no-ff", "-m", "m", "other");
    const m = head(r.dir);
    expect((await menu(r, m)).why?.revert).toMatch(/^Merge commit/);
    expect((await menu(r, m)).why?.cherryPick).toMatch(/^Merge commit/);
    await expect(act(r, "revert", m, undefined, { argv: ["revert", m] })).rejects.toMatchObject({ code: "bad_request" });
    run(r.dir, "branch", "side", "HEAD~1");
    run(r.dir, "checkout", "-q", "side");
    run(r.dir, "commit", "-q", "--allow-empty", "-m", "s");
    run(r.dir, "checkout", "-q", "main");
    expect((await menu(r, head(r.dir, "side"))).why?.revert).toBe("Not on main");
  });
});

describe("cherry-pick", () => {
  it("applies a commit of another branch, also one checked out in a linked worktree", async () => {
    const r = repo();
    run(r.dir, "checkout", "-q", "other");
    put(r.dir, "b.txt", "b\n");
    run(r.dir, "add", "-A");
    run(r.dir, "commit", "-q", "-m", "b");
    run(r.dir, "checkout", "-q", "main");
    const wt = join(r.root, "wt");
    run(r.dir, "worktree", "add", "-q", wt, "other");
    await act(r, "cherryPick", other(r));
    expect(read(r.dir, "b.txt")).toBe("b\n");
  });
  it("is refused for a commit already on HEAD", async () => {
    const r = repo();
    expect((await menu(r, head(r.dir))).why?.cherryPick).toBe("Already on main");
    expect((await menu(r, head(r.dir, "HEAD~1"))).why?.cherryPick).toBe("Already on main");
  });
});

describe("conflicts", () => {
  it("a conflicting revert and cherry-pick stop with the operation", async () => {
    const r = repo();
    const rev = await act(r, "revert", head(r.dir, "HEAD~1"));
    expect(rev!.operation).toEqual({ kind: "revert", conflicted: ["a.txt"] });
    run(r.dir, "revert", "--abort");
    run(r.dir, "checkout", "-q", "other");
    put(r.dir, "a.txt", "x\n");
    run(r.dir, "commit", "-qam", "x");
    run(r.dir, "checkout", "-q", "main");
    const cp = await act(r, "cherryPick", other(r));
    expect(cp!.operation).toEqual({ kind: "cherry-pick", conflicted: ["a.txt"] });
    expect((await menu(r, head(r.dir))).why?.reset).toBe("Resolve the conflicts first");
  });
});

describe("reset", () => {
  it("soft keeps the index, mixed unstages, hard cleans", async () => {
    const r = repo();
    const c1 = head(r.dir, "HEAD~2");
    await act(r, "reset", c1, "soft");
    expect(head(r.dir)).toBe(c1);
    expect(run(r.dir, "diff", "--cached", "--name-only")).toBe("a.txt");
    await act(r, "reset", c1, "mixed");
    expect(run(r.dir, "diff", "--cached", "--name-only")).toBe("");
    expect(run(r.dir, "diff", "--name-only")).toBe("a.txt");
    await act(r, "reset", c1, "hard");
    expect(read(r.dir, "a.txt")).toBe("1\n");
    expect(run(r.dir, "status", "--porcelain")).toBe("");
  });
  it("hard previews and snapshots each lost file (modified tracked and overwritten untracked) with reason reset; soft and mixed snapshot nothing", async () => {
    const r = repo();
    run(r.dir, "checkout", "-q", "other");
    put(r.dir, "n.txt", "n\n");
    run(r.dir, "add", "-A");
    run(r.dir, "commit", "-q", "-m", "n");
    run(r.dir, "checkout", "-q", "main");
    put(r.dir, "a.txt", "dirty\n");
    put(r.dir, "n.txt", "mine\n");
    await act(r, "reset", head(r.dir, "HEAD~1"), "soft");
    await act(r, "reset", head(r.dir, "HEAD"), "mixed");
    expect(r.seen).toEqual([]);
    const m = await menu(r, other(r), true);
    expect(m.lose).toEqual(["a.txt", "n.txt"]);
    expect(m.loseCount).toBe(2);
    await act(r, "reset", other(r), "hard");
    expect(read(r.dir, "n.txt")).toBe("n\n");
    expect(r.seen.map((s) => ({ ...s, path: s.path.slice(r.dir.length + 1) })).sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: "a.txt", reason: "reset", text: "dirty\n" },
      { path: "n.txt", reason: "reset", text: "mine\n" },
    ]);
  });
  it("hard is stale after a lost file changes, after HEAD moved, and for another command", async () => {
    const r = repo();
    put(r.dir, "a.txt", "dirty\n");
    const c1 = head(r.dir, "HEAD~2");
    const m = await menu(r, c1, true);
    const send = (over: Record<string, unknown>) => gitCommitAction(r.dir, "reset", { ...r.o, hash: c1, headRef: m.headRef, headHash: m.headHash, argv: m.reset!.hard, mode: "hard", dirty: m.dirty, ...over });
    await expect(send({ headHash: c1 })).rejects.toMatchObject({ code: "stale" });
    await expect(send({ argv: m.reset!.mixed })).rejects.toMatchObject({ code: "stale" });
    await expect(send({ dirty: undefined })).rejects.toMatchObject({ code: "bad_request" });
    put(r.dir, "a.txt", "dirty again\n");
    utimesSync(join(r.dir, "a.txt"), new Date(), new Date(Date.now() + 5000));
    await expect(send({})).rejects.toMatchObject({ code: "stale", message: expect.stringContaining("Files changed since the dialog opened") });
    expect(read(r.dir, "a.txt")).toBe("dirty again\n");
  });
});

describe("reset hard preview size", () => {
  it("lists every lost file when the names total more than 8000 characters, and a late edit of the first is stale", async () => {
    const r = repo();
    const names = Array.from({ length: 300 }, (_, i) => `${"d".repeat(40)}${String(i).padStart(3, "0")}.txt`);
    for (const n of names) put(r.dir, n, "x\n");
    run(r.dir, "add", "-A");
    run(r.dir, "commit", "-q", "-m", "many");
    for (const n of names) put(r.dir, n, "y\n");
    const c1 = head(r.dir, "HEAD~1");
    const m = await menu(r, c1, true);
    expect(m.loseCount).toBe(300);
    expect(m.lose![0]).toBe(names[0]);
    put(r.dir, names[0]!, "edited after the preview\n");
    await expect(gitCommitAction(r.dir, "reset", { ...r.o, hash: c1, headRef: m.headRef, headHash: m.headHash, argv: m.reset!.hard, mode: "hard", dirty: m.dirty })).rejects.toMatchObject({ code: "stale" });
  });
});

describe("blocked states", () => {
  it("detached HEAD", async () => {
    const r = repo();
    run(r.dir, "checkout", "-q", "--detach");
    const m = await menu(r, head(r.dir));
    expect(m.why).toEqual({ undo: "HEAD is detached", revert: "HEAD is detached", cherryPick: "HEAD is detached", reset: "HEAD is detached", reword: "HEAD is detached" });
    expect(m.reset).toBeUndefined();
  });
  it("an operation in progress without conflicts", async () => {
    const r = repo();
    run(r.dir, "checkout", "-q", "other");
    put(r.dir, "b.txt", "b\n");
    run(r.dir, "add", "-A");
    run(r.dir, "commit", "-q", "-m", "b");
    run(r.dir, "checkout", "-q", "main");
    run(r.dir, "merge", "-q", "--no-commit", "--no-ff", "other");
    expect((await menu(r, head(r.dir))).why?.reset).toBe("Finish or abort the merge first");
  });
  it("an unknown or bad hash", async () => {
    const r = repo();
    await expect(gitCommitMenu(r.dir, { ...r.o, hash: "x" })).rejects.toMatchObject({ code: "bad_request" });
    await expect(gitCommitMenu(r.dir, { ...r.o, hash: "0".repeat(40) })).rejects.toMatchObject({ code: "bad_request" });
  });
});

describe("git-reword", () => {
vi.setConfig({ testTimeout: process.platform === "win32" ? 120_000 : 60_000 });
const run = (cwd: string, ...args: string[]) => {
  const env = { ...process.env };
  delete env.GIT_DIR;
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.editor=true", ...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
};
const put = (dir: string, f: string, text: string) => writeFileSync(join(dir, f), text);
const head = (dir: string, rev = "HEAD") => run(dir, "rev-parse", rev);
const signTimeout = writeConfig.signTimeout;
afterEach(() => {
  writeConfig.signTimeout = signTimeout;
  delete process.env.GIT_SEQUENCE_EDITOR;
});

/** main: c1 adds a.txt, c2 adds b.txt, c3 adds c.txt. */
function repo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "grw-")));
  const dir = join(root, "r");
  mkdirSync(dir);
  run(dir, "init", "-q", "-b", "main");
  for (const [f, n] of [["a.txt", "c1"], ["b.txt", "c2"], ["c.txt", "c3"]] as const) {
    put(dir, f, `${n}\n`);
    run(dir, "add", "-A");
    run(dir, "commit", "-q", "-m", n);
  }
  return { root, dir, o: { allowed: (p: string) => p.startsWith(root) } };
}
type R = ReturnType<typeof repo>;
const menu = async (r: R, hash: string) => (await gitCommitMenu(r.dir, { ...r.o, hash }))!;
/** The menu, then the write the dialog would send. */
async function reword(r: R, hash: string, message: string, over: Record<string, unknown> = {}) {
  const m = await menu(r, hash);
  const argv = rewordArgv(m.reword ?? "amend", hash, message, m.parent);
  return gitReword(r.dir, { ...r.o, hash, message, headRef: m.headRef, headHash: m.headHash, argv, ...over });
}
const subjects = (dir: string) => run(dir, "log", "--format=%s", "--reverse").split("\n");
/** Git state a failed reword must leave as it was. */
const state = (dir: string) => ({ head: head(dir), index: run(dir, "write-tree"), status: run(dir, "status", "--porcelain=v2", "--branch"), log: run(dir, "log", "--format=%H %s") });
const noOperation = (dir: string) => {
  expect(() => execFileSync("test", ["-e", join(dir, ".git", "rebase-merge")])).toThrow();
  expect(() => execFileSync("test", ["-e", join(dir, ".git", "rebase-apply")])).toThrow();
};

describe("commitMenu reword", () => {
  it("HEAD amends, an older commit rebases with its parent, a root commit rebases without parent", async () => {
    const r = repo();
    const m3 = await menu(r, head(r.dir));
    expect(m3).toMatchObject({ reword: "amend", parent: head(r.dir, "HEAD~1") });
    expect(m3.why?.reword).toBeUndefined();
    expect(await menu(r, head(r.dir, "HEAD~1"))).toMatchObject({ reword: "rebase", parent: head(r.dir, "HEAD~2") });
    const root = await menu(r, head(r.dir, "HEAD~2"));
    expect(root.reword).toBe("rebase");
    expect(root.parent).toBeUndefined();
  });
  it("a merge commit is refused", async () => {
    const r = repo();
    run(r.dir, "checkout", "-q", "-b", "side", "HEAD~2");
    put(r.dir, "s.txt", "s\n");
    run(r.dir, "add", "-A");
    run(r.dir, "commit", "-q", "-m", "s");
    run(r.dir, "checkout", "-q", "main");
    run(r.dir, "merge", "-q", "--no-ff", "-m", "merge", "side");
    expect(await menu(r, head(r.dir))).toMatchObject({ why: { reword: "Merge commit: edit its message in a terminal" } });
  });
  it("a pushed commit is refused (any remote-tracking ref)", async () => {
    const r = repo();
    const bare = join(r.root, "o.git");
    run(r.root, "init", "-q", "--bare", bare);
    run(r.dir, "remote", "add", "origin", bare);
    run(r.dir, "push", "-q", "origin", "main");
    expect((await menu(r, head(r.dir, "HEAD~1"))).why?.reword).toBe("Already pushed to origin/main");
    expect((await menu(r, head(r.dir))).why?.reword).toBe("Already pushed to origin/main");
    put(r.dir, "d.txt", "d\n");
    run(r.dir, "add", "-A");
    run(r.dir, "commit", "-q", "-m", "c4");
    expect((await menu(r, head(r.dir))).reword).toBe("amend");
  });
  it("the pushed reason names the branch's upstream first", async () => {
    const r = repo();
    const bare = join(r.root, "o.git");
    run(r.root, "init", "-q", "--bare", bare);
    run(r.dir, "remote", "add", "origin", bare);
    run(r.dir, "push", "-q", "origin", "main", "main:aaa-other");
    run(r.dir, "fetch", "-q", "origin");
    run(r.dir, "branch", "-q", "--set-upstream-to=origin/main");
    expect((await menu(r, head(r.dir, "HEAD~1"))).why?.reword).toBe("Already pushed to origin/main");
  });
  it("a merge commit after it is refused", async () => {
    const r = repo();
    const first = head(r.dir, "HEAD~2");
    run(r.dir, "checkout", "-q", "-b", "side", "HEAD");
    put(r.dir, "s.txt", "s\n");
    run(r.dir, "add", "-A");
    run(r.dir, "commit", "-q", "-m", "s");
    run(r.dir, "checkout", "-q", "main");
    put(r.dir, "m.txt", "m\n");
    run(r.dir, "add", "-A");
    run(r.dir, "commit", "-q", "-m", "m");
    run(r.dir, "merge", "-q", "--no-ff", "-m", "merge", "side");
    expect((await menu(r, first)).why?.reword).toBe("A merge commit follows it: edit its message in a terminal");
  });
  it("a fixup!, squash! or amend! commit after it is refused", async () => {
    for (const prefix of ["fixup!", "squash!", "amend!"]) {
      const r = repo();
      const first = head(r.dir, "HEAD~2");
      run(r.dir, "commit", "-q", "--allow-empty", "-m", `${prefix} c1`);
      expect((await menu(r, first)).why?.reword).toBe("A fixup!/squash!/amend! commit follows it: edit its message in a terminal");
    }
  });
  it("a fixup! commit at HEAD is found behind a long history (subject list longer than the run buffer)", async () => {
    const r = repo();
    const first = head(r.dir, "HEAD~2");
    for (let i = 0; i < 300; i++) run(r.dir, "commit", "-q", "--allow-empty", "-m", `later commit number ${i} with a long enough subject line`);
    run(r.dir, "commit", "-q", "--allow-empty", "-m", "fixup! c2");
    expect((await menu(r, first)).why?.reword).toBe("A fixup!/squash!/amend! commit follows it: edit its message in a terminal");
  }, 60_000);
  it("a commit that is not on the current branch is refused", async () => {
    const r = repo();
    run(r.dir, "checkout", "-q", "-b", "side", "HEAD~1");
    expect((await menu(r, head(r.dir, "main"))).why?.reword).toBe("Not on side");
  });
  it("a detached HEAD is blocked", async () => {
    const r = repo();
    run(r.dir, "checkout", "-q", "--detach");
    expect((await menu(r, head(r.dir))).why?.reword).toBe("HEAD is detached");
  });
  it("signs follows commit.gpgSign", async () => {
    const r = repo();
    expect((await menu(r, head(r.dir))).signs).toBeUndefined();
    run(r.dir, "config", "commit.gpgSign", "true");
    expect((await menu(r, head(r.dir))).signs).toBe(true);
  });
});

describe("gitReword amend", () => {
  it("changes the message, keeps staged changes staged and the author", async () => {
    const r = repo();
    const before = head(r.dir);
    put(r.dir, "staged.txt", "s\n");
    run(r.dir, "add", "staged.txt");
    const w = await reword(r, before, "new subject\n\nbody # kept");
    expect(w?.refs).toBeTruthy();
    expect(run(r.dir, "log", "-1", "--format=%B")).toBe("new subject\n\nbody # kept");
    expect(head(r.dir)).not.toBe(before);
    expect(run(r.dir, "diff", "--cached", "--name-only")).toBe("staged.txt");
    expect(run(r.dir, "show", "-s", "--format=%an %ae", "HEAD")).toBe("t t@t");
    expect(run(r.dir, "rev-parse", "HEAD^{tree}")).toBe(run(r.dir, "rev-parse", `${before}^{tree}`));
  });
  it("works for an empty HEAD commit", async () => {
    const r = repo();
    run(r.dir, "commit", "-q", "--allow-empty", "-m", "empty");
    await reword(r, head(r.dir), "still empty");
    expect(run(r.dir, "log", "-1", "--format=%s")).toBe("still empty");
  });
});

describe("gitReword rebase", () => {
  it("rewords an older commit, keeps later messages, trees and author dates", async () => {
    const r = repo();
    const trees = run(r.dir, "log", "--format=%T", "--reverse").split("\n");
    const dates = run(r.dir, "log", "--format=%aI", "--reverse").split("\n");
    await reword(r, head(r.dir, "HEAD~1"), "c2 renamed");
    expect(subjects(r.dir)).toEqual(["c1", "c2 renamed", "c3"]);
    expect(run(r.dir, "log", "--format=%T", "--reverse").split("\n")).toEqual(trees);
    expect(run(r.dir, "log", "--format=%aI", "--reverse").split("\n")).toEqual(dates);
    noOperation(r.dir);
  });
  it("rewords the root commit", async () => {
    const r = repo();
    await reword(r, head(r.dir, "HEAD~2"), "first!");
    expect(subjects(r.dir)).toEqual(["first!", "c2", "c3"]);
  });
  it("keeps an empty older commit", async () => {
    const r = repo();
    run(r.dir, "commit", "-q", "--allow-empty", "-m", "empty");
    put(r.dir, "e.txt", "e\n");
    run(r.dir, "add", "-A");
    run(r.dir, "commit", "-q", "-m", "after");
    await reword(r, head(r.dir, "HEAD~1"), "empty renamed");
    expect(subjects(r.dir)).toEqual(["c1", "c2", "c3", "empty renamed", "after"]);
  });
  it("local changes survive (a staged change comes back unstaged)", async () => {
    const r = repo();
    put(r.dir, "a.txt", "edited\n");
    put(r.dir, "n.txt", "n\n");
    run(r.dir, "add", "n.txt");
    await reword(r, head(r.dir, "HEAD~1"), "c2 renamed");
    expect(readFileSync(join(r.dir, "a.txt"), "utf8")).toBe("edited\n");
    expect(readFileSync(join(r.dir, "n.txt"), "utf8")).toBe("n\n");
    expect(run(r.dir, "status", "--porcelain")).toContain("a.txt");
    expect(run(r.dir, "status", "--porcelain")).toContain("n.txt");
  });
  it("GIT_SEQUENCE_EDITOR=false in the daemon env does not break it", async () => {
    const r = repo();
    process.env.GIT_SEQUENCE_EDITOR = "false";
    await reword(r, head(r.dir, "HEAD~1"), "c2 renamed");
    expect(subjects(r.dir)).toEqual(["c1", "c2 renamed", "c3"]);
  });
  it("a rebase that fails to start leaves the repository as before (temporary commit dropped)", async () => {
    const r = repo();
    put(r.dir, "staged.txt", "s\n");
    run(r.dir, "add", "staged.txt");
    const hook = join(r.dir, ".git", "hooks", "pre-rebase");
    writeFileSync(hook, "#!/bin/sh\necho no rebase today >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    const before = state(r.dir);
    await expect(reword(r, head(r.dir, "HEAD~1"), "c2 renamed")).rejects.toMatchObject({ code: "git_failed", message: expect.stringContaining("no rebase today") });
    expect(state(r.dir)).toEqual(before);
    expect(run(r.dir, "log", "--format=%s")).not.toContain("amend!");
    expect(run(r.dir, "stash", "list")).toBe("");
    noOperation(r.dir);
  });
  it("a refused rebase whose clean-up fails keeps the local changes in the stash list and the error says so", async () => {
    const r = repo();
    put(r.dir, "staged.txt", "precious\n");
    run(r.dir, "add", "staged.txt");
    const before = run(r.dir, "status", "--porcelain");
    // Another git process holds the branch when the hook refuses: the reset that drops the temporary commit fails.
    const lock = join(r.dir, ".git", "refs", "heads", "main.lock");
    const hook = join(r.dir, ".git", "hooks", "pre-rebase");
    writeFileSync(hook, `#!/bin/sh\ntouch "${lock}"\necho no rebase today >&2\nexit 1\n`);
    chmodSync(hook, 0o755);
    const e = await reword(r, head(r.dir, "HEAD~1"), "c2 renamed").catch((x: Error) => x);
    expect(e).toMatchObject({ code: "git_failed", message: expect.stringContaining("no rebase today") });
    rmSync(lock); // The other process let go; both gits' ways back work from here.
    const where = /stash list \(autostash \w+\): git stash apply --index (\w+)/.exec((e as Error).message);
    if (where) {
      // git ≤ 2.45 leaves the autostash of a refused rebase behind: the daemon stored it in the stash list, and only the
      // locked branch kept it from being put back.
      expect(run(r.dir, "stash", "list", "--format=%H")).toBe(where![1]);
      // The user's way back, once the other process let go.
      run(r.dir, "stash", "apply", "--index", where![1]);
      expect(run(r.dir, "status", "--porcelain")).toBe(before);
      expect(readFileSync(join(r.dir, "staged.txt"), "utf8")).toBe("precious\n");
    } else {
      // git ≥ 2.46 applies the autostash of a refused rebase itself: the local changes are back in the working tree,
      // and nothing of the reword is left (no stash entry, HEAD unmoved).
      expect(run(r.dir, "status", "--porcelain")).toBe(before);
      expect(readFileSync(join(r.dir, "staged.txt"), "utf8")).toBe("precious\n");
      expect(run(r.dir, "stash", "list", "--format=%H")).toBe("");
      noOperation(r.dir);
    }
  });
});

describe("gitReword refusals", () => {
  it("HEAD moved: stale", async () => {
    const r = repo();
    const m = await menu(r, head(r.dir, "HEAD~1"));
    run(r.dir, "commit", "-q", "--allow-empty", "-m", "c4");
    const message = "x";
    await expect(gitReword(r.dir, { ...r.o, hash: head(r.dir, "HEAD~2"), message, headRef: m.headRef, headHash: m.headHash, argv: rewordArgv("rebase", head(r.dir, "HEAD~2"), message, m.parent) })).rejects.toMatchObject({ code: "stale", message: "HEAD moved since the menu opened: reopen it" });
  });
  it("argv mismatch: stale", async () => {
    const r = repo();
    await expect(reword(r, head(r.dir), "x", { argv: rewordArgv("amend", head(r.dir), "other") })).rejects.toMatchObject({ code: "stale", message: "The command changed since the dialog opened" });
    await expect(reword(r, head(r.dir), "x", { argv: [["commit", "--amend", "-m", "x"]] })).rejects.toMatchObject({ code: "stale" });
  });
  it("blank, too long, NUL, bad shape: bad_request", async () => {
    const r = repo();
    for (const message of ["", "  \n", "x".repeat(10_001), "a\0b", 5]) await expect(reword(r, head(r.dir), message as string)).rejects.toMatchObject({ code: "bad_request" });
    await expect(reword(r, head(r.dir), "x", { argv: "no" })).rejects.toMatchObject({ code: "bad_request" });
    await expect(reword(r, head(r.dir), "x", { argv: [[], [], []] })).rejects.toMatchObject({ code: "bad_request" });
    await expect(reword(r, "nothash", "x")).rejects.toMatchObject({ code: "bad_request" });
  });
  it("a refused commit gives bad_request with the reason", async () => {
    const r = repo();
    run(r.dir, "checkout", "-q", "-b", "side", "HEAD~1");
    const m = await menu(r, head(r.dir, "main"));
    await expect(gitReword(r.dir, { ...r.o, hash: head(r.dir, "main"), message: "x", headRef: m.headRef, headHash: m.headHash, argv: rewordArgv("amend", head(r.dir, "main"), "x") })).rejects.toMatchObject({ code: "bad_request", message: "Not on side" });
  });
  it("outside the roots: cwd_not_allowed; not a repository: null", async () => {
    const r = repo();
    const req = { hash: head(r.dir), message: "x", headRef: "refs/heads/main", headHash: head(r.dir), argv: [["x"]] };
    await expect(gitReword(r.dir, { ...req, allowed: () => false })).rejects.toMatchObject({ code: "cwd_not_allowed" });
    expect(await gitReword(r.root, { ...req, allowed: () => true })).toBeNull();
  });
});

describe("gitDiff base commit", () => {
  it("lists modified, untracked, deleted and renamed files against an older commit", async () => {
    const r = repo();
    const first = head(r.dir, "HEAD~2");
    put(r.dir, "a.txt", "changed\n");
    run(r.dir, "rm", "-q", "b.txt");
    run(r.dir, "mv", "c.txt", "d.txt");
    put(r.dir, "new.txt", "new\n");
    const d = (await gitDiff(r.dir, { base: "commit", ref: first, ...r.o }))!;
    expect(d.base).toBe(first);
    expect(d.ref).toBeUndefined();
    expect(d.branches).toBeUndefined();
    const by = Object.fromEntries(d.files.map((f) => [f.path, f]));
    expect(by["a.txt"]).toMatchObject({ status: "M" });
    expect(by["b.txt"]).toBeUndefined();
    expect(by["d.txt"]).toMatchObject({ status: "A" });
    expect(by["new.txt"]).toMatchObject({ status: "A", untracked: true });
  });
  it("shows a rename against an older commit and not a file that commit lacked", async () => {
    const r = repo();
    run(r.dir, "mv", "a.txt", "z.txt");
    run(r.dir, "rm", "-q", "-f", "b.txt");
    const d = (await gitDiff(r.dir, { base: "commit", ref: head(r.dir, "HEAD~2"), ...r.o }))!;
    expect(d.files.map((f) => [f.status, f.path])).toEqual(expect.arrayContaining([["R", "z.txt"]]));
    expect(d.files.some((f) => f.path === "b.txt")).toBe(false);
  });
  it("a bad hash and an unknown commit are bad_request", async () => {
    const r = repo();
    for (const ref of [undefined, "main", "abc", "x".repeat(40)]) await expect(gitDiff(r.dir, { base: "commit", ref, ...r.o })).rejects.toMatchObject({ code: "bad_request", message: "Invalid commit hash" });
    await expect(gitDiff(r.dir, { base: "commit", ref: "0".repeat(40), ...r.o })).rejects.toMatchObject({ code: "bad_request", message: "Unknown commit" });
  });
});

// ---- Signing: a signer that waits for a passphrase never leaves the edit hanging ----

function signer(r: R, body: string) {
  const prog = join(r.root, "fake-gpg.sh");
  writeFileSync(prog, `#!/bin/sh\n${body}\n`);
  chmodSync(prog, 0o755);
  run(r.dir, "config", "gpg.program", prog);
  run(r.dir, "config", "user.signingKey", "ABCD1234");
  run(r.dir, "config", "commit.gpgSign", "true");
}
const HANG = "exec sleep 600";
const lockFree = (dir: string) => expect(() => execFileSync("test", ["-e", join(dir, ".git", "index.lock")])).toThrow();
const SIGNING = "signing did not finish: gpg passphrase prompt?";

describe.skipIf(process.platform === "win32")("gitReword signing", () => {
  it("amend: a hanging signer ends at the signing timeout, the repository is as before", async () => {
    const r = repo();
    signer(r, HANG);
    put(r.dir, "staged.txt", "s\n");
    run(r.dir, "add", "staged.txt");
    const before = state(r.dir);
    writeConfig.signTimeout = 400;
    await expect(reword(r, head(r.dir), "new")).rejects.toMatchObject({ code: "git_failed", message: SIGNING });
    expect(state(r.dir)).toEqual(before);
    lockFree(r.dir);
  });
  it("rebase: a hanging signer in the temporary commit ends at the timeout, nothing left", async () => {
    const r = repo();
    signer(r, HANG);
    const before = state(r.dir);
    writeConfig.signTimeout = 400;
    await expect(reword(r, head(r.dir, "HEAD~1"), "new")).rejects.toMatchObject({ code: "git_failed", message: SIGNING });
    expect(state(r.dir)).toEqual(before);
    noOperation(r.dir);
  });
  it("rebase: a signer that works for the temporary commit and hangs in the rebase leaves the repository as before", async () => {
    const r = repo();
    const flag = join(r.root, "signed-once");
    // First call signs (writes a fake signature), later calls hang.
    signer(r, `if [ -e "${flag}" ]; then exec sleep 600; fi\ntouch "${flag}"\necho '[GNUPG:] SIG_CREATED ' >&2\necho fake-signature`);
    const before = state(r.dir);
    writeConfig.signTimeout = 1500;
    await expect(reword(r, head(r.dir, "HEAD~1"), "new")).rejects.toMatchObject({ code: "git_failed" });
    expect(state(r.dir)).toEqual(before);
    expect(run(r.dir, "log", "--format=%s")).not.toContain("amend!");
    noOperation(r.dir);
    lockFree(r.dir);
  });
  it("an abort signal cancels: code cancelled, repository as before, lock free", async () => {
    const r = repo();
    const started = join(r.root, "signer-started");
    signer(r, `touch "${started}"\n${HANG}`);
    const before = state(r.dir);
    const ctl = new AbortController();
    const p = reword(r, head(r.dir, "HEAD~1"), "new", { signal: ctl.signal });
    const seen = expect(p).rejects.toMatchObject({ code: "cancelled" });
    // Aborts while the signer hangs, not before git reached it; a reword that failed first fails here, not as an unhandled rejection later.
    await Promise.race([vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 10_000 }), seen]);
    ctl.abort();
    await seen;
    expect(state(r.dir)).toEqual(before);
    noOperation(r.dir);
    // The lock is free again.
    run(r.dir, "config", "commit.gpgSign", "false");
    await reword(r, head(r.dir), "after cancel");
  });
  it("a signer that fails gets the signing error with git's output, repository as before", async () => {
    const r = repo();
    signer(r, 'echo "gpg: signing failed: No pinentry" >&2\nexit 2');
    const before = state(r.dir);
    await expect(reword(r, head(r.dir), "new")).rejects.toMatchObject({ code: "git_failed", message: expect.stringMatching(/^signing did not finish: gpg passphrase prompt\?\n[\s\S]*No pinentry/) });
    await expect(reword(r, head(r.dir, "HEAD~1"), "new")).rejects.toMatchObject({ code: "git_failed", message: expect.stringMatching(/^signing did not finish/) });
    expect(state(r.dir)).toEqual(before);
    noOperation(r.dir);
  });
  it("gpg.format=ssh names the ssh key", async () => {
    const r = repo();
    signer(r, HANG);
    run(r.dir, "config", "gpg.format", "ssh");
    run(r.dir, "config", "gpg.ssh.program", join(r.root, "fake-gpg.sh"));
    writeConfig.signTimeout = 400;
    await expect(reword(r, head(r.dir), "new")).rejects.toMatchObject({ message: "signing did not finish: ssh key passphrase prompt?" });
  });
});
});

describe("git-tag", () => {
vi.setConfig({ testTimeout: process.platform === "win32" ? 120_000 : 60_000 });
const run = (cwd: string, ...args: string[]) => {
  const env = { ...process.env };
  delete env.GIT_DIR;
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
};
const tryRun = (cwd: string, ...args: string[]) => {
  try {
    return run(cwd, ...args);
  } catch {
    return "";
  }
};
vi.stubEnv("GIT_COMMITTER_NAME", "t");
vi.stubEnv("GIT_COMMITTER_EMAIL", "t@t");
vi.stubEnv("GIT_AUTHOR_NAME", "t");
vi.stubEnv("GIT_AUTHOR_EMAIL", "t@t");
const signTimeout = writeConfig.signTimeout;
afterEach(() => {
  setGitRunner(undefined);
  writeConfig.signTimeout = signTimeout;
});

/** A repo `a` with two commits, a bare origin inside the roots, and `outside.git` beside the roots. */
function repo() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "gtag-")));
  const root = join(base, "root");
  const outside = join(base, "outside.git");
  run(base, "init", "-q", "--bare", outside);
  run(base, "init", "-q", "-b", "main", root);
  run(root, "init", "-q", "--bare", "-b", "main", "o.git");
  const a = join(root, "a");
  run(root, "init", "-q", "-b", "main", a);
  run(a, "commit", "-q", "--allow-empty", "-m", "c1");
  run(a, "commit", "-q", "--allow-empty", "-m", "c2");
  run(a, "remote", "add", "origin", join(root, "o.git"));
  const allowed = (p: string) => p.startsWith(root);
  return { a, root, outside, o: { allowed }, c1: run(a, "rev-parse", "HEAD~1"), c2: run(a, "rev-parse", "HEAD") };
}
type R = ReturnType<typeof repo>;
const create = (r: R, name: string, hash = r.c2, message?: string, over: Record<string, unknown> = {}) =>
  gitTagCreate(r.a, { hash, name, message, argv: tagCreateArgv(name, hash, message), ...r.o, ...over });
/** Pushes tag `name` to origin and returns the delete request the dialog would send. */
function remoteTag(r: R, name: string) {
  run(r.a, "tag", name, r.c1);
  run(r.a, "push", "-q", "origin", `refs/tags/${name}`);
  const hash = run(r.a, "rev-parse", `refs/tags/${name}`);
  return { hash, req: { name, hash, argv: tagDeleteArgv(name), remotes: [{ remote: "origin", hash, argv: tagDeleteRemoteArgv("origin", name, hash) }], ...r.o } };
}

describe("gitTagCreate", () => {
  it("creates a lightweight tag", async () => {
    const r = repo();
    const w = await create(r, "v1");
    expect(w?.refs).toBeTruthy();
    expect(run(r.a, "cat-file", "-t", "refs/tags/v1")).toBe("commit");
    expect(run(r.a, "rev-parse", "v1")).toBe(r.c2);
  });
  it("creates an annotated tag with the message", async () => {
    const r = repo();
    await create(r, "v2", r.c1, "release two\n\nbody");
    expect(run(r.a, "cat-file", "-t", "refs/tags/v2")).toBe("tag");
    expect(run(r.a, "tag", "-n9", "-l", "v2")).toContain("release two");
    expect(run(r.a, "rev-parse", "v2^{commit}")).toBe(r.c1);
  });
  it("refuses an invalid name, an existing name and an unknown commit", async () => {
    const r = repo();
    for (const name of ["", "-x", "a b", "a..b", "x\0y", "x".repeat(256), "x.lock", 5]) await expect(create(r, name as string)).rejects.toMatchObject({ code: "bad_request", message: "Not a valid tag name" });
    await create(r, "v1");
    await expect(create(r, "v1")).rejects.toMatchObject({ code: "bad_request", message: "Tag v1 already exists" });
    await expect(create(r, "v3", "0".repeat(40))).rejects.toMatchObject({ code: "bad_request", message: "Unknown commit" });
    await expect(create(r, "v3", "HEAD")).rejects.toMatchObject({ code: "bad_request", message: "Unknown commit" });
    await expect(create(r, "v3", r.c2, "x".repeat(10_001))).rejects.toMatchObject({ code: "bad_request" });
    expect(run(r.a, "tag", "-l")).toBe("v1");
  });
  it("answers stale when the argv differs from the builder", async () => {
    const r = repo();
    await expect(create(r, "v1", r.c2, undefined, { argv: ["tag", "-f", "v1", r.c2] })).rejects.toMatchObject({ code: "stale", message: "The command changed since the dialog opened" });
    await expect(create(r, "v1", r.c2, "m", { argv: tagCreateArgv("v1", r.c2) })).rejects.toMatchObject({ code: "stale" });
    expect(run(r.a, "tag", "-l")).toBe("");
  });
  it("is busy while another write runs, and works during an unfinished merge", async () => {
    const r = repo();
    setGitRunner((o) => (o.args.includes("tag") ? new Promise((x) => setTimeout(x, 400)).then(() => threadRunner(o)) : threadRunner(o)));
    const first = create(r, "v1");
    await new Promise((x) => setTimeout(x, 100));
    await expect(create(r, "v2")).rejects.toMatchObject({ code: "busy" });
    await first;
    setGitRunner(undefined);
    run(r.a, "checkout", "-q", "-b", "side", r.c1);
    run(r.a, "commit", "-q", "--allow-empty", "-m", "side");
    run(r.a, "checkout", "-q", "main");
    run(r.a, "merge", "-q", "--no-commit", "--no-ff", "side");
    await create(r, "v3");
    expect(run(r.a, "tag", "-l", "v3")).toBe("v3");
  });
});

describe("gitTag", () => {
  it("reads a lightweight and an annotated tag and the remotes", async () => {
    const r = repo();
    await create(r, "light");
    await create(r, "note", r.c1, "m");
    run(r.a, "remote", "add", "second", join(r.root, "o.git"));
    const light = await gitTag(r.a, { name: "light", ...r.o });
    expect(light).toEqual({ name: "light", hash: r.c2, commit: r.c2, annotated: false, remotes: expect.arrayContaining(["origin", "second"]) });
    const note = await gitTag(r.a, { name: "note", ...r.o });
    expect(note).toMatchObject({ annotated: true, commit: r.c1, hash: run(r.a, "rev-parse", "refs/tags/note") });
    expect(note!.hash).not.toBe(r.c1);
    expect(note!.remotes).toHaveLength(2);
  });
  it("refuses an unknown tag", async () => {
    const r = repo();
    await expect(gitTag(r.a, { name: "nope", ...r.o })).rejects.toMatchObject({ code: "bad_request", message: "Unknown tag" });
  });
});

describe("gitTagRemote", () => {
  it("reports the remote's hash of a present tag, and none for an absent one", async () => {
    const r = repo();
    const { hash } = remoteTag(r, "v1");
    expect(await gitTagRemote(r.a, { name: "v1", remote: "origin", ...r.o })).toEqual({ remote: "origin", hash });
    run(r.a, "tag", "local-only", r.c2);
    expect(await gitTagRemote(r.a, { name: "local-only", remote: "origin", ...r.o })).toEqual({ remote: "origin" });
  });
  it("refuses a remote outside the roots and a remote that is not configured", async () => {
    const r = repo();
    run(r.a, "remote", "add", "out", r.outside);
    await expect(gitTagRemote(r.a, { name: "v1", remote: "out", ...r.o })).rejects.toMatchObject({ code: "remote_not_allowed" });
    await expect(gitTagRemote(r.a, { name: "v1", remote: "ghost", ...r.o })).rejects.toMatchObject({ code: "bad_request" });
  });
});

describe("gitTagDelete", () => {
  const localOnly = (r: R, name: string) => {
    run(r.a, "tag", name, r.c1);
    return { name, hash: run(r.a, "rev-parse", `refs/tags/${name}`), argv: tagDeleteArgv(name), ...r.o };
  };
  it("deletes a local tag only", async () => {
    const r = repo();
    const { hash } = remoteTag(r, "v1");
    const w = await gitTagDelete(r.a, { name: "v1", hash, argv: tagDeleteArgv("v1"), ...r.o });
    expect(w?.refs).toBeTruthy();
    expect(tryRun(r.a, "tag", "-l", "v1")).toBe("");
    expect(run(join(r.root, "o.git"), "tag", "-l", "v1")).toBe("v1");
  });
  it("deletes on the remote first, then locally", async () => {
    const r = repo();
    const { req } = remoteTag(r, "v1");
    const w = await gitTagDelete(r.a, req);
    expect(w?.output).toContain("v1");
    expect(run(join(r.root, "o.git"), "tag", "-l")).toBe("");
    expect(run(r.a, "tag", "-l")).toBe("");
  });
  it("answers stale and keeps the local tag when the remote tag moved", async () => {
    const r = repo();
    const { req } = remoteTag(r, "v1");
    run(r.a, "push", "-q", "--force", "origin", `${r.c2}:refs/tags/v1`);
    await expect(gitTagDelete(r.a, req)).rejects.toMatchObject({ code: "stale", message: expect.stringContaining("origin changed the tag since the dialog opened; reopen it") });
    expect(run(r.a, "tag", "-l", "v1")).toBe("v1");
    expect(run(join(r.root, "o.git"), "tag", "-l", "v1")).toBe("v1");
  });
  it("answers stale when the local tag moved", async () => {
    const r = repo();
    const t = localOnly(r, "v1");
    run(r.a, "tag", "-f", "v1", r.c2);
    await expect(gitTagDelete(r.a, t)).rejects.toMatchObject({ code: "stale", message: "Tag v1 moved since the dialog opened: reopen it" });
    expect(run(r.a, "rev-parse", "v1")).toBe(r.c2);
  });
  it("answers stale when an argv differs from the builder", async () => {
    const r = repo();
    const t = localOnly(r, "v1");
    await expect(gitTagDelete(r.a, { ...t, argv: ["tag", "-D", "v1"] })).rejects.toMatchObject({ code: "stale" });
    const { req } = remoteTag(r, "v2");
    await expect(gitTagDelete(r.a, { ...req, remotes: [{ ...req.remotes[0]!, argv: ["push", "origin", "--delete", "refs/tags/v2"] }] })).rejects.toMatchObject({ code: "stale" });
    expect(run(r.a, "tag", "-l").split("\n").sort()).toEqual(["v1", "v2"]);
    expect(run(join(r.root, "o.git"), "tag", "-l", "v2")).toBe("v2");
  });
  it("refuses a remote outside the roots before deleting anything", async () => {
    const r = repo();
    const { req } = remoteTag(r, "v1");
    run(r.a, "remote", "add", "out", r.outside);
    const hash = req.hash;
    const remotes = [...req.remotes, { remote: "out", hash, argv: tagDeleteRemoteArgv("out", "v1", hash) }];
    await expect(gitTagDelete(r.a, { ...req, remotes })).rejects.toMatchObject({ code: "remote_not_allowed" });
    expect(run(join(r.root, "o.git"), "tag", "-l", "v1")).toBe("v1");
    expect(run(r.a, "tag", "-l", "v1")).toBe("v1");
  });
  it("is busy while another write runs", async () => {
    const r = repo();
    const t = localOnly(r, "v1");
    setGitRunner((o) => (o.args.includes("tag") && o.args.includes("-d") ? new Promise((x) => setTimeout(x, 400)).then(() => threadRunner(o)) : threadRunner(o)));
    const first = gitTagDelete(r.a, t);
    await new Promise((x) => setTimeout(x, 100));
    await expect(create(r, "v2")).rejects.toMatchObject({ code: "busy" });
    await first;
  });
});

// ---- Signing: a signer that waits for a passphrase never leaves a create hanging until the write timeout ----

/** Makes git call a fake `gpg.program` (a shell script) in repo `r`: it hangs (a passphrase prompt nobody answers) or fails. */
function signer(r: R, body: string) {
  const prog = join(r.root, "fake-gpg.sh");
  writeFileSync(prog, `#!/bin/sh\n${body}\n`);
  chmodSync(prog, 0o755);
  run(r.a, "config", "gpg.program", prog);
  run(r.a, "config", "user.signingKey", "ABCD1234");
}
const HANG = "exec sleep 600";
const sign = (r: R, name: string, message: string | undefined, sign: boolean | undefined, over: Record<string, unknown> = {}) =>
  gitTagCreate(r.a, { hash: r.c2, name, message, sign, argv: tagCreateArgv(name, r.c2, message, sign), ...r.o, ...over });

describe.skipIf(process.platform === "win32")("gitTagCreate signing", () => {
  it("a signed create whose signer hangs ends at the signing timeout with the signing error, and creates nothing", async () => {
    const r = repo();
    signer(r, HANG);
    writeConfig.signTimeout = 400;
    const t0 = Date.now();
    await expect(sign(r, "v1", "m", true)).rejects.toMatchObject({ code: "git_failed", message: "signing did not finish: gpg passphrase prompt?" });
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(run(r.a, "tag", "-l")).toBe("");
  });
  it("tag.gpgSign=true without an explicit sign (a stale dialog) is signed too: same short timeout", async () => {
    const r = repo();
    signer(r, HANG);
    run(r.a, "config", "tag.gpgSign", "true");
    writeConfig.signTimeout = 400;
    await expect(sign(r, "v1", "m", undefined)).rejects.toMatchObject({ message: "signing did not finish: gpg passphrase prompt?" });
  });
  it("the ssh format names the ssh key in the error", async () => {
    const r = repo();
    signer(r, HANG);
    run(r.a, "config", "gpg.format", "ssh");
    run(r.a, "config", "gpg.ssh.program", join(r.root, "fake-gpg.sh"));
    writeConfig.signTimeout = 400;
    await expect(sign(r, "v1", "m", true)).rejects.toMatchObject({ message: "signing did not finish: ssh key passphrase prompt?" });
  });
  it("a signer that fails (no pinentry) gets the same error with git's output", async () => {
    const r = repo();
    signer(r, 'echo "gpg: signing failed: No pinentry" >&2\nexit 2');
    await expect(sign(r, "v1", "m", true)).rejects.toMatchObject({ code: "git_failed", message: expect.stringMatching(/^signing did not finish: gpg passphrase prompt\?\n[\s\S]*No pinentry/) });
    expect(run(r.a, "tag", "-l")).toBe("");
  });
  it("an abort signal cancels a signed create: code cancelled, nothing created", async () => {
    const r = repo();
    signer(r, HANG);
    const ctl = new AbortController();
    const p = sign(r, "v1", "m", true, { signal: ctl.signal });
    const seen = expect(p).rejects.toMatchObject({ code: "cancelled" });
    await new Promise((x) => setTimeout(x, 300));
    ctl.abort();
    await seen;
    expect(run(r.a, "tag", "-l")).toBe("");
    // The lock is free again.
    await create(r, "v2");
  });
  it("sign=false overrides tag.gpgSign: the signer is not called and the tag is lightweight", async () => {
    const r = repo();
    signer(r, HANG);
    run(r.a, "config", "tag.gpgSign", "true");
    await sign(r, "v1", undefined, false);
    expect(run(r.a, "cat-file", "-t", "refs/tags/v1")).toBe("commit");
  });
  it("answers stale when sign differs from the argv", async () => {
    const r = repo();
    await expect(sign(r, "v1", "m", true, { argv: tagCreateArgv("v1", r.c2, "m") })).rejects.toMatchObject({ code: "stale" });
    await expect(sign(r, "v1", "m", undefined, { sign: "yes" })).rejects.toMatchObject({ code: "bad_request" });
  });
  it("Remove Tag never calls the signer", async () => {
    const r = repo();
    run(r.a, "tag", "v1", r.c1);
    signer(r, HANG);
    run(r.a, "config", "tag.gpgSign", "true");
    const hash = run(r.a, "rev-parse", "refs/tags/v1");
    await gitTagDelete(r.a, { name: "v1", hash, argv: tagDeleteArgv("v1"), ...r.o });
    expect(run(r.a, "tag", "-l")).toBe("");
  });
});

describe("gitTagSigning", () => {
  it("reads tag.gpgSign, gpg.format and user.signingKey; defaults: off, openpgp, no key", async () => {
    const r = repo();
    expect(await gitTagSigning(r.a, r.o)).toEqual({ gpgSign: false, format: "openpgp" });
    run(r.a, "config", "tag.gpgSign", "true");
    run(r.a, "config", "gpg.format", "ssh");
    run(r.a, "config", "user.signingKey", "~/.ssh/id_ed25519.pub");
    expect(await gitTagSigning(r.a, r.o)).toEqual({ gpgSign: true, format: "ssh", key: "~/.ssh/id_ed25519.pub" });
  });
  it("an unknown gpg.format reads as openpgp; gpg.sign alone does not sign tags", async () => {
    const r = repo();
    run(r.a, "config", "gpg.format", "weird");
    run(r.a, "config", "commit.gpgSign", "true");
    expect(await gitTagSigning(r.a, r.o)).toEqual({ gpgSign: false, format: "openpgp" });
  });
});
});
