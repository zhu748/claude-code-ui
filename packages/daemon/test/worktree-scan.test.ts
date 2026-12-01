import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, statSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { markWorktreeStale, parseStatusV2, removeWorktree, worktreeStatus, cachedStatuses, markRepoStale, createWorktree, listBranches, pullRequestBranches } from "../src/git.ts";
import { setGitRunner, threadRunner, type GitRunOptions } from "../src/git-runner.ts";
import { gitSub } from "../src/perf.ts";
import type { AddressInfo } from "node:net";
import WebSocket from "ws";
import { TOKEN_PROTOCOL_PREFIX, WS_PROTOCOL, type ServerMessage, type WorktreeStatusResult } from "@claude-ui/protocol";
import { createSecrets } from "../src/secrets.ts";
import { createSettings } from "../src/settings.ts";
import { createProjects } from "../src/projects.ts";
import { createDaemon } from "../src/server.ts";
import { fakeQuery } from "./fake-query.ts";
import { EventEmitter } from "node:events";
import { fakeJira, type FakeJira } from "./fake-jira.ts";

describe("worktree-scan", () => {
// Windows, full suite: this file's git-heavy tests (repositories with worktrees and remotes: up to 24 s alone) take 3-4x that with every core busy (60-106 s seen); the global 60 s is not enough, 180 s is.
if (process.platform === "win32") vi.setConfig({ testTimeout: 180_000 });

afterEach(() => setGitRunner(undefined));

const C = ["-c", "user.name=t", "-c", "user.email=t@t"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", [...C, ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const gitOk = (cwd: string, ...args: string[]) => {
  try {
    return git(cwd, ...args);
  } catch {
    return "";
  }
};
const commit = (cwd: string, file: string, text = file) => {
  writeFileSync(join(cwd, file), text);
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", file);
};
const allowed = () => true;

/** root/o.git (bare), root/r cloned from it with main pushed, origin/HEAD set; `.gitignore` ignores *.log. */
function repo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wts-")));
  git(root, "init", "-q", "--bare", "-b", "main", "o.git");
  git(root, "clone", "-q", "o.git", "r");
  const main = join(root, "r");
  git(main, "checkout", "-q", "-b", "main");
  commit(main, ".gitignore", "*.log\n");
  commit(main, "a.txt", "one\n");
  git(main, "push", "-q", "-u", "origin", "main");
  git(main, "remote", "set-head", "origin", "main");
  return { root, main };
}
/** `<main>/.claude/worktrees/<name>` on a new branch `name`; `created` marks it a Created branch. */
function wt(main: string, name: string, o: { created?: boolean; detached?: boolean } = {}) {
  const path = join(main, ".claude", "worktrees", name);
  mkdirSync(join(main, ".claude", "worktrees"), { recursive: true });
  if (o.detached) git(main, "worktree", "add", "-q", "--detach", path);
  else git(main, "worktree", "add", "-q", "-b", name, path);
  if (o.created) git(main, "config", `branch.${name}.claudeUiCreated`, "true");
  return path;
}
const has = (main: string, branch: string) => gitOk(main, "rev-parse", "--verify", "-q", `refs/heads/${branch}`) !== "";
/** Squash-merges `branch` into main and pushes. */
function squash(main: string, branch: string) {
  git(main, "merge", "--squash", branch);
  git(main, "commit", "-qm", `squash ${branch}`);
  git(main, "push", "-q", "origin", "main");
}
const spy = () => {
  const calls: GitRunOptions[] = [];
  setGitRunner((o) => (calls.push(o), threadRunner(o)));
  return calls;
};

describe("parseStatusV2", () => {
  it("parseStatusV2: headers, renames with orig path, unmerged, untracked, ignored dirs not counted, cap", () => {
    const hdr = "# branch.oid abc\0# branch.head main\0# branch.upstream origin/main\0# branch.ab +1 -0\0";
    const out = `${hdr}1 .M N... 100644 100644 100644 h1 h2 a.txt\0` + `2 R. N... 100644 100644 100644 h1 h2 R100 new.txt\0old.txt\0` + `u UU N... 100644 100644 100644 100644 h1 h2 h3 conflict.txt\0` + "? new file\0! x.log\0! build/\0";
    expect(parseStatusV2(out)).toEqual({ detached: false, uncommitted: 4, untracked: 1, ignored: 1 });
    expect(parseStatusV2("# branch.oid abc\0# branch.head (detached)\0")).toEqual({ detached: true, uncommitted: 0, untracked: 0, ignored: 0 });
    // The old name of a rename is a field of its own and is never read as an entry.
    expect(parseStatusV2("2 R. N... 100644 100644 100644 h1 h2 R100 new\0? old\0")).toMatchObject({ uncommitted: 1, untracked: 0 });
    expect(parseStatusV2("")).toEqual({ detached: false, uncommitted: 0, untracked: 0, ignored: 0 });
    const many = parseStatusV2(Array.from({ length: 1500 }, (_, i) => `? f${i}`).join("\0") + "\0" + Array.from({ length: 1500 }, (_, i) => `! g${i}.log`).join("\0"));
    expect(many).toMatchObject({ uncommitted: 1000, untracked: 1000, ignored: 1000 });
  });
});

describe("preview status", () => {
  it("preview runs at most 3 git processes per worktree and the repo-wide reads once", async () => {
    const { main } = repo();
    const created = wt(main, "created-work", { created: true });
    commit(created, "c.txt");
    writeFileSync(join(created, "dirty.txt"), "x"); // uncommitted: no merge-tree
    writeFileSync(join(created, "x.log"), "ignored");
    const kept = wt(main, "kept");
    git(kept, "push", "-q", "-u", "origin", "kept");
    const detached = wt(main, "detached", { detached: true });
    const clean = wt(main, "clean-created", { created: true });
    const paths = [created, kept, detached, clean];

    const calls = spy();
    const first = await Promise.all(paths.map((p) => worktreeStatus(main, p, allowed)));
    const round1 = calls.splice(0);
    const sequential: Awaited<ReturnType<typeof worktreeStatus>>[] = [];
    for (const p of paths) sequential.push(await worktreeStatus(main, p, allowed));
    const round2 = calls.splice(0);
    const subs = (cs: GitRunOptions[], cwd?: string) => cs.filter((c) => !cwd || c.cwd === cwd).map((c) => gitSub(c.args));
    // Repo-wide reads: once for both rounds (the stamp did not change).
    for (const s of ["worktree", "config", "for-each-ref"]) expect(subs([...round1, ...round2]).filter((x) => x === s), s).toHaveLength(1);
    for (const cs of [round1, round2]) {
      expect(subs(cs)).not.toContain("log");
      expect(subs(cs)).not.toContain("symbolic-ref");
      expect(cs.some((c) => c.args.includes("--ignored=matching"))).toBe(false);
      // At most 3 processes per worktree; merge-tree is the only extra and none of these worktrees is clean with commits ahead.
      for (const p of paths) expect(subs(cs, p).length, p).toBeLessThanOrEqual(3);
    }
    expect(first.map((s) => s.branch)).toEqual(["created-work", "kept", expect.any(String), "clean-created"]);
    expect(first[0]).toMatchObject({ uncommitted: 1, untracked: 1, ahead: 1, createdBranch: true, safety: "has_work" });
    expect(first[0]!.ignored).toBeUndefined();
    expect(first[1]).toMatchObject({ safety: "safe", branchMerged: true });
    expect(first[1]!.createdBranch).toBeUndefined();
    expect(first[2]).toMatchObject({ safety: "safe" });
    expect(first[3]).toMatchObject({ safety: "safe", createdBranch: true });
    expect(sequential.map((s) => s.safety)).toEqual(first.map((s) => s.safety));
    // headTime comes from the reflog's file time.
    for (const s of first) expect(Date.now() - s.headTime!).toBeLessThan(120_000);
  });

  it("preview runs at most 3 git processes for one worktree: status, and rev-list for commits and ahead", async () => {
    const { main } = repo();
    const created = wt(main, "one", { created: true });
    commit(created, "c.txt");
    writeFileSync(join(created, "d.txt"), "d");
    await worktreeStatus(main, created, allowed); // facts warm
    markWorktreeStale(created); // a cached result would run no process
    const calls = spy();
    await worktreeStatus(main, created, allowed);
    expect(calls.filter((c) => c.cwd === created).map((c) => gitSub(c.args))).toEqual(["status", "rev-list", "rev-list"]);
    const kept = wt(main, "kept2");
    await worktreeStatus(main, kept, allowed);
    markWorktreeStale(kept);
    calls.length = 0;
    await worktreeStatus(main, kept, allowed);
    expect(calls.filter((c) => c.cwd === kept).map((c) => gitSub(c.args))).toEqual(["status", "rev-list"]);
  });

  it("a changed ref or config is seen by the next status: the repo-wide facts follow their stamp", async () => {
    const { main } = repo();
    const path = wt(main, "late");
    expect((await worktreeStatus(main, path, allowed)).createdBranch).toBeUndefined();
    git(main, "config", "branch.late.claudeUiCreated", "true");
    expect((await worktreeStatus(main, path, allowed)).createdBranch).toBe(true);
  });
});

describe("lock flag", () => {
  it("a worktree locked or unlocked after a status read is seen by the next status (the lock is in the facts stamp)", async () => {
    const { main } = repo();
    const path = wt(main, "lk");
    expect((await worktreeStatus(main, path, allowed)).blocked).toBeUndefined();
    git(main, "worktree", "lock", path);
    expect((await worktreeStatus(main, path, allowed)).blocked).toBe("locked");
    git(main, "worktree", "unlock", path);
    expect((await worktreeStatus(main, path, allowed)).blocked).toBeUndefined();
  });
});

describe("merged another way", () => {
  it("squash-merged clean worktree is safe with mergedInto; changed base lines keep it has_work; an uncommitted file keeps it has_work", async () => {
    const { main } = repo();
    const path = wt(main, "feat", { created: true });
    commit(path, "f.txt", "x\n");
    expect(await worktreeStatus(main, path, allowed)).toMatchObject({ ahead: 1, safety: "has_work" });
    squash(main, "feat");
    const merged = await worktreeStatus(main, path, allowed);
    expect(merged).toMatchObject({ safety: "safe", ahead: 1, mergedInto: "origin/main", uncommitted: 0 });
    // The same line changed on the base afterwards: the merge no longer equals the base.
    commit(main, "f.txt", "y\n");
    git(main, "push", "-q", "origin", "main");
    const changed = await worktreeStatus(main, path, allowed);
    expect(changed.safety).toBe("has_work");
    expect(changed.mergedInto).toBeUndefined();
    // Back to merged, then an untracked file.
    git(main, "reset", "-q", "--hard", "HEAD~1");
    git(main, "push", "-q", "-f", "origin", "main");
    expect((await worktreeStatus(main, path, allowed)).safety).toBe("safe");
    writeFileSync(join(path, "new.txt"), "n");
    markWorktreeStale(path); // an untracked file is in no fingerprint
    expect(await worktreeStatus(main, path, allowed)).toMatchObject({ safety: "has_work", uncommitted: 1 });
  });

  it("without origin/HEAD the squash merge on origin's main still counts: the base falls back to origin/main, then to the local main", async () => {
    const { root, main } = repo();
    git(main, "remote", "set-head", "origin", "-d");
    git(main, "config", "remote.origin.followRemoteHEAD", "never"); // git 2.48+ would create origin/HEAD again on fetch
    expect(gitOk(main, "rev-parse", "--verify", "-q", "refs/remotes/origin/HEAD")).toBe("");
    const path = wt(main, "nohead");
    commit(path, "n.txt", "n\n");
    // Squash-merged on the server by someone else; the local main stays behind.
    git(root, "clone", "-q", "o.git", "s");
    const s = join(root, "s");
    git(main, "push", "-q", "origin", "nohead:tmp-src"); // another name: no same-name remote branch saves the commit
    git(s, "fetch", "-q", "origin");
    git(s, "merge", "--squash", "origin/tmp-src");
    git(s, "commit", "-qm", "squash nohead");
    git(s, "push", "-q", "origin", "HEAD:main", ":tmp-src");
    git(main, "fetch", "-q", "--prune", "origin");
    expect(await worktreeStatus(main, path, allowed)).toMatchObject({ safety: "safe", mergedInto: "origin/main" });
    // No remote at all: the local main is the base.
    git(main, "remote", "remove", "origin");
    const local = wt(main, "localonly");
    commit(local, "l.txt", "l\n");
    git(main, "merge", "--squash", "localonly");
    git(main, "commit", "-qm", "squash localonly");
    expect(await worktreeStatus(main, local, allowed)).toMatchObject({ safety: "safe", mergedInto: "main" });
  });

  it("rebase-merged worktree (cherry-picked commits) is safe", async () => {
    const { main } = repo();
    const path = wt(main, "pick");
    commit(path, "p.txt", "p\n");
    commit(main, "m.txt", "m\n"); // another parent: the pick is a new commit, not the same one
    git(main, "cherry-pick", git(path, "rev-parse", "HEAD"));
    git(main, "push", "-q", "origin", "main");
    expect(await worktreeStatus(main, path, allowed)).toMatchObject({ safety: "safe", mergedInto: "origin/main", branchMerged: true });
  });

  it("merge-tree failure counts as not merged", async () => {
    const { main } = repo();
    const path = wt(main, "old");
    commit(path, "o.txt", "o\n");
    commit(main, "m.txt", "m\n"); // another parent: the pick is a new commit, not the same one
    git(main, "cherry-pick", git(path, "rev-parse", "HEAD"));
    git(main, "push", "-q", "origin", "main");
    setGitRunner((o) => (o.args.includes("merge-tree") ? Promise.reject(Object.assign(new Error("usage"), { code: 129, stderr: "usage: git merge-tree", killed: false })) : threadRunner(o)));
    const st = await worktreeStatus(main, path, allowed);
    expect(st.safety).toBe("has_work");
    expect(st.mergedInto).toBeUndefined();
    expect(st.branchMerged).toBe(false);
  });

  it("upstreamGone after the remote branch was deleted and pruned; safety unchanged", async () => {
    const { main } = repo();
    const path = wt(main, "gone");
    git(path, "push", "-q", "-u", "origin", "gone");
    const before = await worktreeStatus(main, path, allowed);
    expect(before.upstreamGone).toBeUndefined();
    git(main, "push", "-q", "origin", "--delete", "gone");
    git(main, "fetch", "-q", "--prune", "origin");
    const after = await worktreeStatus(main, path, allowed);
    expect(after.upstreamGone).toBe(true);
    expect(after.safety).toBe(before.safety);
  });
});

describe("removal", () => {
  it("an old tab's expect.ignored 0 is refused with a message that names the counts and the reload", async () => {
    const { main } = repo();
    const path = wt(main, "oldtab");
    writeFileSync(join(path, "a.log"), "1");
    await expect(removeWorktree(main, path, allowed, { expect: { uncommitted: 0, ahead: 0, ignored: 0 } })).rejects.toThrow(/1 ignored files \(counted 0 ignored files; reload the page/);
    expect(existsSync(path)).toBe(true);
  });

  it.each([
    ["a tracked edit", (path: string) => writeFileSync(join(path, "a.txt"), "edited\n")],
    ["an untracked file", (path: string) => writeFileSync(join(path, "notes.txt"), "n\n")],
    ["a commit", (path: string) => commit(path, "c.txt", "c\n")],
    ["a tracked edit and an untracked file", (path: string) => (writeFileSync(join(path, "a.txt"), "edited\n"), writeFileSync(join(path, "notes.txt"), "n\n"))],
  ])("work added after the check (%s) refuses the removal, deletes nothing and keeps the branch", async (_name, change) => {
    const { main } = repo();
    const path = wt(main, "wt-safe", { created: true });
    const listed = await worktreeStatus(main, path, allowed);
    expect(listed).toMatchObject({ uncommitted: 0, ahead: 0, safety: "safe" });
    change(path);
    await expect(removeWorktree(main, path, allowed, { deleteBranch: true, expectSafe: true, expect: { uncommitted: 0, ahead: 0, ignored: 0 } })).rejects.toMatchObject({ code: "stale" });
    expect(statSync(path).isDirectory()).toBe(true);
    expect(existsSync(join(path, "a.txt"))).toBe(true);
    expect(has(main, "wt-safe")).toBe(true);
    expect(gitOk(main, "worktree", "list")).toContain("wt-safe");
  });

  it("commits that cancel out (add, then delete) are not merged: has_work, no mergedInto, a Created branch is not Safe, deleteBranch keeps a kept one", async () => {
    const { main } = repo();
    const created = wt(main, "net0", { created: true });
    commit(created, "secret.txt", "work\n");
    git(created, "rm", "-q", "secret.txt");
    git(created, "commit", "-qm", "undo");
    const kept = wt(main, "net0k");
    commit(kept, "secret2.txt", "work\n");
    git(kept, "rm", "-q", "secret2.txt");
    git(kept, "commit", "-qm", "undo");
    for (const p of [created, kept]) {
      const st = await worktreeStatus(main, p, allowed);
      expect(st).toMatchObject({ ahead: 2, safety: "has_work" });
      expect(st.mergedInto).toBeUndefined();
    }
    expect((await removeWorktree(main, kept, allowed, { deleteBranch: true })).branchKept).toBeTruthy();
    expect(has(main, "net0k")).toBe(true);
  });

  it("deleteBranch on a squash-merged kept branch deletes it with -D; an unmerged kept branch keeps it with -d (branchKept)", async () => {
    const { main } = repo();
    const merged = wt(main, "sq");
    commit(merged, "s.txt", "s\n");
    squash(main, "sq");
    const unmerged = wt(main, "um");
    commit(unmerged, "u.txt", "u\n");
    const calls = spy();
    const r1 = await removeWorktree(main, merged, allowed, { deleteBranch: true });
    expect(r1.branchKept).toBeUndefined();
    expect(has(main, "sq")).toBe(false);
    const r2 = await removeWorktree(main, unmerged, allowed, { deleteBranch: true });
    expect(r2.branchKept).toBeTruthy();
    expect(has(main, "um")).toBe(true);
    const del = calls.filter((c) => gitSub(c.args) === "branch").map((c) => c.args.filter((a) => a === "-D" || a === "-d")[0]);
    expect(del).toEqual(["-D", "-d"]);
  });

  it("removal full check counts ignored files, refuses stale only on expect.ignored when given, and reports ignoredDeleted", async () => {
    const { main } = repo();
    const path = wt(main, "ign");
    writeFileSync(join(path, "a.log"), "1");
    writeFileSync(join(path, "b.log"), "2");
    const preview = await worktreeStatus(main, path, allowed);
    expect(preview.ignored).toBeUndefined();
    await expect(removeWorktree(main, path, allowed, { expect: { uncommitted: 0, ahead: 0, ignored: 1 } })).rejects.toMatchObject({ code: "stale" });
    expect(statSync(path).isDirectory()).toBe(true);
    // Without `ignored` in expect the ignored files do not refuse; the count comes back.
    const r = await removeWorktree(main, path, allowed, { expect: { uncommitted: 0, ahead: 0 } });
    expect(r.ignoredDeleted).toBe(2);
    expect(gitOk(main, "worktree", "list")).not.toContain("ign");
  });
});
});

describe("worktree-scan-server", () => {
// Windows, full suite: this file's git-heavy tests (a scan of 20 worktrees: 32 s alone) take 3-4x that with every core busy (60-106 s seen); the global 60 s is not enough, 180 s is.
if (process.platform === "win32") vi.setConfig({ testTimeout: 180_000 });

const token = "t0ken-for-tests_abcdefghijklmnopqrstuvwxyz0";
const webRoot = mkdtempSync(join(tmpdir(), "web-"));

function client(p: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${p}/ws`, [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${token}`], { origin: `http://127.0.0.1:${p}` });
  const inbox: ServerMessage[] = [];
  const raw: string[] = [];
  ws.on("message", (d) => (raw.push(String(d)), inbox.push(JSON.parse(String(d)))));
  const waitFor = (pred: (m: ServerMessage) => boolean) =>
    new Promise<ServerMessage>((resolve) => {
      const t = setInterval(() => {
        const m = inbox.find(pred);
        if (m) clearInterval(t), resolve(m);
      }, 5);
    });
  const request = async (msg: object) => {
    const reqId = Math.random().toString(36);
    ws.send(JSON.stringify({ ...msg, reqId }));
    return (await waitFor((m) => (m.type === "reply" || m.type === "error") && m.reqId === reqId)) as { type: string; code?: string; message?: string; result?: any };
  };
  return new Promise<{ request: typeof request; waitFor: typeof waitFor; raw: string[] }>((resolve, reject) => {
    ws.once("error", reject);
    ws.once("open", () => resolve({ request, waitFor, raw }));
  });
}

let closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
});
async function daemon(o: { root: string; repo?: string; secretsFile?: string; settingsFile?: string }) {
  const projects = createProjects();
  if (o.repo) projects.open(o.repo);
  const d = createDaemon({
    webRoot,
    token,
    roots: [o.root],
    query: fakeQuery as never,
    projects,
    appSettings: createSettings({ file: o.settingsFile }),
    secrets: createSecrets({ file: o.secretsFile }),
    history: { listSessions: (async () => []) as never, getSessionInfo: (async () => undefined) as never, getSessionMessages: (async () => []) as never },
  });
  await new Promise<void>((r) => d.listen(0, "127.0.0.1", r));
  closers.push(() => d.close());
  return (d.address() as AddressInfo).port;
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
function plain(root: string, name: string) {
  const dir = join(root, name);
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "commit", "-q", "--allow-empty", "-m", "one");
  return dir;
}
/** root/repo with `n` worktrees, and `others` small repos b0.. for git.status requests. */
function fixture(n: number, others: number) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wtscan-")));
  const repo = plain(root, "repo");
  const paths = Array.from({ length: n }, (_, i) => {
    const p = join(repo, ".claude", "worktrees", `w${i}`);
    git(repo, "worktree", "add", "-q", "-b", `w${i}`, p);
    return p;
  });
  const bs = Array.from({ length: others }, (_, i) => plain(root, `b${i}`));
  return { root, repo, paths, bs };
}
/** Every git call waits for `release()`; `started` lists the calls that got a slot. */
function gate() {
  let release!: () => void;
  const open = new Promise<void>((r) => (release = r));
  const started: GitRunOptions[] = [];
  setGitRunner(async (o) => (started.push(o), await open, threadRunner(o)));
  return { release, started };
}
const until = async (pred: () => boolean) => {
  for (let i = 0; i < 400 && !pred(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(pred()).toBe(true);
};
const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));
afterEachGate();
function afterEachGate() {
  afterEach(() => setGitRunner(undefined));
}

describe("worktree.status with a scan id", () => {
  it("worktree.cancel drops queued scan requests: their git never starts and they reply cancelled", async () => {
    const { root, repo, paths, bs } = fixture(3, 4);
    const c = await client(await daemon({ root, repo }));
    const g = gate();
    // The four slots are held by status bar requests.
    const bar = bs.map((b) => c.request({ type: "git.status", cwd: b }));
    await until(() => g.started.length >= 4);
    const scans = paths.map((path) => c.request({ type: "worktree.status", cwd: repo, path, scan: "s1" }));
    await settle();
    expect(await c.request({ type: "worktree.cancel", scan: "s1" })).toMatchObject({ type: "reply", result: {} });
    g.release();
    const replies = await Promise.all(scans);
    expect(replies.map((r) => [r.type, r.code])).toEqual([["error", "cancelled"], ["error", "cancelled"], ["error", "cancelled"]]);
    await Promise.all(bar);
    await settle();
    expect(g.started.filter((o) => paths.includes(o.cwd) && gitSub(o.args) === "status")).toEqual([]);
    // A later scan with another id is served.
    expect(await c.request({ type: "worktree.status", cwd: repo, path: paths[0], scan: "s2" })).toMatchObject({ type: "reply", result: { safety: "safe" } });
    expect(await c.request({ type: "worktree.status", cwd: repo, path: paths[0], scan: 5 })).toMatchObject({ code: "bad_request" });
    expect(await c.request({ type: "worktree.cancel", scan: 5 })).toMatchObject({ code: "bad_request" });
  });

  it("a scan request that arrives after its worktree.cancel is cancelled too: the id is not re-created", async () => {
    const { root, repo, paths } = fixture(1, 0);
    const c = await client(await daemon({ root, repo }));
    const seen: GitRunOptions[] = [];
    setGitRunner((o) => (seen.push(o), threadRunner(o)));
    expect(await c.request({ type: "worktree.cancel", scan: "late" })).toMatchObject({ result: {} });
    expect(await c.request({ type: "worktree.status", cwd: repo, path: paths[0], scan: "late" })).toMatchObject({ type: "error", code: "cancelled" });
    expect(seen.filter((o) => o.cwd === paths[0])).toEqual([]);
  });

  it("the repo-wide facts read of a scan runs in the normal tier: it starts before a later status bar request", async () => {
    const { root, repo, paths, bs } = fixture(1, 5);
    const c = await client(await daemon({ root, repo }));
    const g = gate();
    const bar = bs.slice(0, 4).map((b) => c.request({ type: "git.status", cwd: b }));
    await until(() => g.started.length >= 4);
    const scan = c.request({ type: "worktree.status", cwd: repo, path: paths[0], scan: "s1" });
    await settle();
    const extra = c.request({ type: "git.status", cwd: bs[4] });
    await settle();
    g.release();
    await Promise.all([...bar, scan, extra]);
    expect(g.started[4]!.cwd).toBe(repo);
  });

  it("a scan's worktree.status waits behind git.status", async () => {
    const { root, repo, paths, bs } = fixture(1, 5);
    const c = await client(await daemon({ root, repo }));
    const g = gate();
    const bar = bs.slice(0, 4).map((b) => c.request({ type: "git.status", cwd: b }));
    await until(() => g.started.length >= 4);
    const scan = c.request({ type: "worktree.status", cwd: repo, path: paths[0], scan: "s" });
    await settle();
    // Sent after the scan, so it is behind it in arrival order.
    const late = c.request({ type: "git.status", cwd: bs[4] });
    await settle();
    g.release();
    expect((await scan).type).toBe("reply");
    await Promise.all([...bar, late]);
    const first = (pred: (o: GitRunOptions) => boolean) => g.started.findIndex(pred);
    expect(first((o) => o.cwd === bs[4])).toBeGreaterThan(-1);
    // The worktree's own git status is low tier (the repo-wide facts read before it is not, see below).
    expect(first((o) => o.cwd === bs[4])).toBeLessThan(first((o) => o.cwd === paths[0] && gitSub(o.args) === "status"));
  });
});

describe("git.fetch defaultRemote", () => {
  it("fetches only the default branch's remote, pruning; a non-boolean is refused", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "wtscan-f-")));
    git(root, "init", "-q", "--bare", "-b", "main", "o.git");
    git(root, "clone", "-q", "o.git", "r");
    const repo = join(root, "r");
    git(repo, "commit", "-q", "--allow-empty", "-m", "one");
    git(repo, "push", "-q", "-u", "origin", "HEAD:main");
    const c = await client(await daemon({ root, repo }));
    expect(await c.request({ type: "git.fetch", cwd: repo, defaultRemote: "yes" })).toMatchObject({ code: "bad_request" });
    expect(await c.request({ type: "git.fetch", cwd: repo, defaultRemote: true })).toMatchObject({ type: "reply", result: { remote: { refs: expect.any(String) } } });
    git(repo, "remote", "remove", "origin");
    expect(await c.request({ type: "git.fetch", cwd: repo, defaultRemote: true })).toMatchObject({ code: "bad_request" });
  });
});

describe("git.fetch with an unreachable origin", () => {
  it("the fetch replies an error and worktree.status of the worktrees still resolves", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "wtscan-u-")));
    git(root, "init", "-q", "--bare", "-b", "main", "o.git");
    git(root, "clone", "-q", "o.git", "r");
    const repo = join(root, "r");
    git(repo, "commit", "-q", "--allow-empty", "-m", "one");
    git(repo, "push", "-q", "-u", "origin", "HEAD:main");
    const wt = join(repo, ".claude", "worktrees", "wt-clean");
    git(repo, "worktree", "add", "-q", "-b", "wt-clean", wt);
    rmSync(join(root, "o.git"), { recursive: true });
    const c = await client(await daemon({ root, repo }));
    expect(await c.request({ type: "git.fetch", cwd: repo, defaultRemote: true })).toMatchObject({ type: "error" });
    expect(await c.request({ type: "worktree.status", cwd: repo, path: wt, scan: "s" })).toMatchObject({ type: "reply", result: { safety: "safe" } });
  });
});

describe("worktree.cached and turn-end marks (GH-463)", () => {
  type R = { type: string; code?: string; result?: any };
  it("worktree.cached replies the last statuses with running and blocked merged", async () => {
    const { root, repo, paths } = fixture(2, 0);
    const c = await client(await daemon({ root, repo }));
    expect(((await c.request({ type: "worktree.cached", cwd: repo, paths })) as R).result.statuses).toEqual({});
    await c.request({ type: "worktree.status", cwd: repo, path: paths[0] });
    const calls: GitRunOptions[] = [];
    setGitRunner((o) => (calls.push(o), threadRunner(o)));
    const r = (await c.request({ type: "worktree.cached", cwd: repo, paths: [...paths, "/outside/x", 5 as never] })) as R;
    expect(calls).toEqual([]);
    expect(Object.keys(r.result.statuses)).toEqual([paths[0]]);
    expect(r.result.statuses[paths[0]!]).toMatchObject({ safety: "safe", running: 0, checkedAt: expect.any(Number) });
    expect(r.result.statuses[paths[0]!].stale).toBeUndefined();
    expect(await c.request({ type: "worktree.cached", cwd: repo, paths: "x" })).toMatchObject({ code: "bad_request" });
    expect(await c.request({ type: "worktree.cached", cwd: repo, paths: Array(501).fill(paths[0]) })).toMatchObject({ code: "bad_request" });
  });

  it("a session turn ending in a worktree marks it stale", async () => {
    const { root, repo, paths } = fixture(2, 0);
    const c = await client(await daemon({ root, repo }));
    const created = (await c.request({ type: "session.create", cwd: paths[0] })) as R;
    await c.request({ type: "worktree.status", cwd: repo, path: paths[0] });
    await c.request({ type: "worktree.status", cwd: repo, path: paths[1] });
    const stale = async (p: string) => (((await c.request({ type: "worktree.cached", cwd: repo, paths: [p] })) as R).result.statuses[p] ?? {}).stale;
    expect(await stale(paths[0]!)).toBeUndefined();
    await c.request({ type: "session.prompt", sessionId: created.result.session.id, text: "hi" });
    let s: unknown;
    await until(() => (stale(paths[0]!).then((v) => (s = v)), s === true));
    // Only the worktree of the session.
    expect(await stale(paths[1]!)).toBeUndefined();
  });

  it("a plain tracked-file edit and a new file after a Safe check show in every worktree.status (dialog and scan); the cache is display only; remove with expectSafe refuses the cached Safe", async () => {
    const { root, repo, paths } = fixture(1, 0);
    const c = await client(await daemon({ root, repo }));
    const p = paths[0]!;
    writeFileSync(join(p, ".gitkeep"), "1");
    git(p, "add", ".");
    git(p, "commit", "-qm", "t");
    git(repo, "merge", "-q", "--ff-only", "w0"); // the commit is on the base: nothing is ahead
    expect(await c.request({ type: "worktree.status", cwd: repo, path: p })).toMatchObject({ result: { safety: "safe", uncommitted: 0 } });
    // Later, in the IDE: a tracked file edit and a new untracked file (neither moves a ref, the index or the reflog).
    writeFileSync(join(p, ".gitkeep"), "edited");
    writeFileSync(join(p, "notes.md"), "new work");
    // The cache (display only) still says Safe: no stat of the fingerprint moved.
    expect(((await c.request({ type: "worktree.cached", cwd: repo, paths: [p] })) as { result: any }).result.statuses[p]).toMatchObject({ safety: "safe", uncommitted: 0 });
    // A Clean up scan reads fresh too, and a removal built on the cached Safe is refused.
    expect(await c.request({ type: "worktree.status", cwd: repo, path: p, scan: "s" })).toMatchObject({ result: { safety: "has_work", uncommitted: 2 } });
    expect(await c.request({ type: "worktree.remove", cwd: repo, path: p, expectSafe: true, expect: { uncommitted: 0, ahead: 0 } })).toMatchObject({ type: "error", code: "stale" });
    expect(existsSync(p)).toBe(true);
    expect(await c.request({ type: "worktree.status", cwd: repo, path: p })).toMatchObject({ result: { safety: "has_work", uncommitted: 2 } });
    // Confirm with the counts the dialog showed before the edit: refused, nothing removed.
    expect(await c.request({ type: "worktree.remove", cwd: repo, path: p, expect: { uncommitted: 0, ahead: 0 } })).toMatchObject({ type: "error", code: "stale" });
    expect(existsSync(p)).toBe(true);
  });

  it("a removal through the daemon marks the other worktrees of the repository stale", async () => {
    const { root, repo, paths } = fixture(2, 0);
    const c = await client(await daemon({ root, repo }));
    await c.request({ type: "worktree.status", cwd: repo, path: paths[0] });
    const cached = async () => ((await c.request({ type: "worktree.cached", cwd: repo, paths: [paths[0]] })) as R).result.statuses[paths[0]!];
    expect(await cached()).not.toHaveProperty("stale");
    expect((await c.request({ type: "worktree.remove", cwd: repo, path: paths[1] })).type).toBe("reply");
    expect(await cached()).toHaveProperty("stale", true);
  });
});

describe("worktree removing flag (GH-462)", () => {
  type R = { type: string; code?: string; result?: any };
  const changes = (raw: string[]) => raw.filter((s) => JSON.parse(s).type === "sessions.changed").length;
  const rowOf = async (c: Awaited<ReturnType<typeof client>>, repo: string, path: string) => ((await c.request({ type: "session.list" })) as R).result.worktrees[repo].find((w: { path: string }) => w.path === path);

  it("session.list lists a worktree removing: true while its removal runs and broadcasts sessions.changed at start and end", async () => {
    const { root, repo, paths } = fixture(1, 0);
    const c = await client(await daemon({ root, repo }));
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    let held = false;
    setGitRunner(async (o) => (o.args.includes("remove") && o.args[0] === "worktree" ? ((held = true), await hold, threadRunner(o)) : threadRunner(o)));
    expect(await rowOf(c, repo, paths[0]!)).not.toHaveProperty("removing");
    const before = changes(c.raw);
    const done = c.request({ type: "worktree.remove", cwd: repo, path: paths[0] });
    await until(() => held);
    await until(() => changes(c.raw) > before);
    expect(await rowOf(c, repo, paths[0]!)).toHaveProperty("removing", true);
    const during = changes(c.raw);
    release();
    expect((await done).type).toBe("reply");
    expect(changes(c.raw)).toBeGreaterThan(during);
    expect(await rowOf(c, repo, paths[0]!)).toBeUndefined();
  });

  it("a failed removal clears the flag and broadcasts again", async () => {
    const { root, repo, paths } = fixture(1, 0);
    const c = await client(await daemon({ root, repo }));
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    let held = false;
    setGitRunner(async (o) => (o.args.includes("remove") && o.args[0] === "worktree" ? ((held = true), await hold, Promise.reject(new Error("boom"))) : threadRunner(o)));
    const before = changes(c.raw);
    const done = c.request({ type: "worktree.remove", cwd: repo, path: paths[0] });
    await until(() => held);
    await until(() => changes(c.raw) > before);
    const during = changes(c.raw);
    release();
    expect((await done).type).toBe("error");
    await until(() => changes(c.raw) > during);
    expect(await rowOf(c, repo, paths[0]!)).not.toHaveProperty("removing");
  });
});
});

describe("worktree-cache", () => {
afterEach(() => setGitRunner(undefined));

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const allowed = () => true;
const tick = () => new Promise((r) => setTimeout(r, 15));
function repo(n = 2) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wtc-")));
  const main = join(root, "r");
  mkdirSync(main);
  git(main, "init", "-q", "-b", "main");
  writeFileSync(join(main, "a.txt"), "one\n");
  git(main, "add", ".");
  git(main, "commit", "-qm", "one");
  const paths = Array.from({ length: n }, (_, i) => {
    const p = join(main, ".claude", "worktrees", `w${i}`);
    git(main, "worktree", "add", "-q", "-b", `w${i}`, p);
    return p;
  });
  return { main, paths };
}
const spy = () => {
  const calls: GitRunOptions[] = [];
  setGitRunner((o) => (calls.push(o), threadRunner(o)));
  return calls;
};
/** Cache first, as a caller of `cachedStatuses` would: a valid entry answers without git, else a fresh read refreshes it. */
const status = async (main: string, p: string): Promise<WorktreeStatusResult> => {
  const hit = (await cachedStatuses([p]))[p];
  return hit && !hit.stale ? hit : worktreeStatus(main, p, allowed);
};

describe("worktree status cache", () => {
  it("an unchanged worktree is served from the cache with no git process", async () => {
    const { main, paths } = repo(1);
    const first = await status(main, paths[0]!);
    const calls = spy();
    await tick();
    const second = await status(main, paths[0]!);
    expect(calls.length).toBe(0);
    expect(second.checkedAt).toBe(first.checkedAt);
  });

  it("an index change recomputes", async () => {
    const { main, paths } = repo(1);
    const first = await status(main, paths[0]!);
    writeFileSync(join(paths[0]!, "n.txt"), "x");
    git(paths[0]!, "add", "n.txt");
    const calls = spy();
    await tick();
    const second = await status(main, paths[0]!);
    expect(calls.length).toBeGreaterThan(0);
    expect(second.checkedAt).toBeGreaterThan(first.checkedAt);
    expect(second.uncommitted).toBe(1);
  });

  it("a ref change in another worktree of the repository recomputes", async () => {
    const { main, paths } = repo(2);
    const first = await status(main, paths[0]!);
    git(paths[1]!, "commit", "-q", "--allow-empty", "-m", "other");
    const calls = spy();
    await tick();
    const second = await status(main, paths[0]!);
    expect(calls.length).toBeGreaterThan(0);
    expect(second.checkedAt).toBeGreaterThan(first.checkedAt);
  });

  it("markWorktreeStale of a subfolder recomputes that worktree only", async () => {
    const { main, paths } = repo(2);
    const [a, b] = [await status(main, paths[0]!), await status(main, paths[1]!)];
    mkdirSync(join(paths[0]!, "sub"));
    markWorktreeStale(join(paths[0]!, "sub"));
    const calls = spy();
    await tick();
    expect((await status(main, paths[1]!)).checkedAt).toBe(b.checkedAt);
    expect(calls.length).toBe(0);
    expect((await status(main, paths[0]!)).checkedAt).toBeGreaterThan(a.checkedAt);
    expect(calls.length).toBeGreaterThan(0);
  });

  it("markRepoStale recomputes every worktree of the repository", async () => {
    const { main, paths } = repo(2);
    const before = [await status(main, paths[0]!), await status(main, paths[1]!)];
    markRepoStale(main);
    await tick();
    expect((await status(main, paths[0]!)).checkedAt).toBeGreaterThan(before[0]!.checkedAt);
    expect((await status(main, paths[1]!)).checkedAt).toBeGreaterThan(before[1]!.checkedAt);
  });

  it("a mark during a read leaves the stored entry stale", async () => {
    const { main, paths } = repo(1);
    let release!: () => void;
    const open = new Promise<void>((r) => (release = r));
    const started: GitRunOptions[] = [];
    setGitRunner(async (o) => (started.push(o), await open, threadRunner(o)));
    const p = status(main, paths[0]!);
    while (!started.length) await tick();
    markWorktreeStale(paths[0]!);
    release();
    const first = await p;
    setGitRunner(undefined);
    await tick();
    expect((await status(main, paths[0]!)).checkedAt).toBeGreaterThan(first.checkedAt);
  });

  it("known gap: a new untracked file alone is served from the cache", async () => {
    const { main, paths } = repo(1);
    const first = await status(main, paths[0]!);
    writeFileSync(join(paths[0]!, "note.txt"), "x");
    const calls = spy();
    const second = await status(main, paths[0]!);
    expect(calls.length).toBe(0);
    expect(second.untracked).toBe(0);
    expect(second.checkedAt).toBe(first.checkedAt);
  });

  it("cachedStatuses returns entries with stale for changed or marked ones, no git", async () => {
    const { main, paths } = repo(3);
    for (const p of paths) await status(main, p);
    git(paths[1]!, "commit", "-q", "--allow-empty", "-m", "x");
    markWorktreeStale(paths[2]!);
    const calls = spy();
    const out = await cachedStatuses([...paths, join(main, "nope")]);
    expect(calls.length).toBe(0);
    // A ref change anywhere changes every worktree's fingerprint of the repository.
    expect(out[paths[1]!]!.stale).toBe(true);
    expect(out[paths[2]!]!.stale).toBe(true);
    expect(out[paths[0]!]!.stale).toBe(true);
    expect(out[join(main, "nope")]).toBeUndefined();
    const fresh = repo(1);
    await status(fresh.main, fresh.paths[0]!);
    expect((await cachedStatuses(fresh.paths))[fresh.paths[0]!]).not.toHaveProperty("stale");
  });
});
});

describe("worktree-sources", () => {
const C = ["-c", "user.name=t", "-c", "user.email=t@t"];
const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });
const out = (cwd: string, ...args: string[]) => {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
};
const commit = (cwd: string, file: string) => {
  writeFileSync(join(cwd, file), file);
  run(cwd, "add", ".");
  run(cwd, ...C, "commit", "-qm", file);
};
const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), "wts-")));
const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e as { code: string }).code);
/** A clone `main` of a bare origin with branches main and remote-only `feat/remote`; `s` pushes more. */
function origin() {
  const dir = tmp();
  run(dir, "init", "-q", "--bare", "-b", "main", "o.git");
  run(dir, "clone", "-q", "o.git", "s");
  const s = join(dir, "s");
  run(s, "checkout", "-q", "-b", "main");
  commit(s, "a.txt");
  commit(s, "b.txt");
  run(s, "push", "-q", "origin", "main");
  run(s, "checkout", "-q", "-b", "feat/remote");
  commit(s, "r.txt");
  run(s, "push", "-q", "origin", "feat/remote");
  run(s, "checkout", "-q", "main");
  run(dir, "clone", "-q", "o.git", "main");
  return { dir, s, main: join(dir, "main"), opts: { allowed: () => true, claudeDir: tmp() } };
}
const marked = (main: string, b: string) => out(main, "config", "--type=bool", "--get", `branch.${b}.claudeUiCreated`) === "true";

describe("createWorktree: a new branch named by the user", () => {
  it("branch feat/x: folder feat-x, marked, from the default base", async () => {
    const { main, opts } = origin();
    const r = await createWorktree(main, { ...opts, branch: "feat/x" });
    expect(r).toEqual({ path: join(main, ".claude", "worktrees", "feat-x"), branch: "feat/x" });
    expect(out(r.path, "branch", "--show-current")).toBe("feat/x");
    expect(marked(main, "feat/x")).toBe(true);
    expect(out(r.path, "rev-parse", "HEAD")).toBe(out(main, "rev-parse", "origin/main"));
  });

  it("an explicit base ref is the start point", async () => {
    const { main, opts } = origin();
    const r = await createWorktree(main, { ...opts, branch: "from-remote", base: "refs/remotes/origin/feat/remote" });
    expect(out(r.path, "rev-parse", "HEAD")).toBe(out(main, "rev-parse", "origin/feat/remote"));
  });

  it("refuses a leading -, an invalid ref, a @{, a too long folder; a taken folder or branch is exists", async () => {
    const { main, opts } = origin();
    expect(await code(createWorktree(main, { ...opts, branch: "-x" }))).toBe("bad_name");
    expect(await code(createWorktree(main, { ...opts, branch: "a..b" }))).toBe("bad_name");
    expect(await code(createWorktree(main, { ...opts, branch: `a/${"b".repeat(70)}` }))).toBe("bad_name");
    expect(await code(createWorktree(main, { ...opts, branch: "a@{1}" }))).toBe("bad_name");
    expect(out(main, "branch", "--list", "a*")).toBe("");
    await createWorktree(main, { ...opts, branch: "feat/x" });
    // feat-x is taken as a folder by feat/x.
    expect(await code(createWorktree(main, { ...opts, branch: "feat-x" }))).toBe("exists");
    expect(await code(createWorktree(main, { ...opts, branch: "main" }))).toBe("exists");
  });
});

describe("createWorktree: checkout of an existing branch", () => {
  it("a remote-only branch becomes a local branch of the same name tracking it; not marked, kept on delete", async () => {
    const { main, opts } = origin();
    const r = await createWorktree(main, { ...opts, checkout: "refs/remotes/origin/feat/remote" });
    expect(r).toEqual({ path: join(main, ".claude", "worktrees", "feat-remote"), branch: "feat/remote" });
    expect(out(r.path, "branch", "--show-current")).toBe("feat/remote");
    expect(out(main, "rev-parse", "--abbrev-ref", "feat/remote@{upstream}")).toBe("origin/feat/remote");
    expect(marked(main, "feat/remote")).toBe(false);
    await removeWorktree(main, r.path, () => true);
    expect(out(main, "rev-parse", "--verify", "-q", "refs/heads/feat/remote")).not.toBe("");
  });

  it("a local branch is checked out as is", async () => {
    const { main, opts } = origin();
    run(main, "branch", "local-one");
    const r = await createWorktree(main, { ...opts, checkout: "refs/heads/local-one" });
    expect(out(r.path, "branch", "--show-current")).toBe("local-one");
    expect(marked(main, "local-one")).toBe(false);
  });

  it("a local branch whose folder name exceeds 64 characters is checked out in a cut folder, the branch name unchanged", async () => {
    const { main, opts } = origin();
    const branch = "feature/PROJ-351-support-repo-with-client/server-folder-structure-like-the-old-monorepo-layout";
    run(main, "branch", branch);
    const r = await createWorktree(main, { ...opts, checkout: `refs/heads/${branch}` });
    expect(r.branch).toBe(branch);
    expect(basename(r.path)).toBe("feature-PROJ-351-support-repo-with-client-server-folder");
    expect(out(r.path, "branch", "--show-current")).toBe(branch);
  });

  it("a branch checked out in another worktree, an unknown ref and a mixed request are refused; nothing is left", async () => {
    const { main, opts } = origin();
    expect(await code(createWorktree(main, { ...opts, checkout: "refs/heads/main" }))).toBe("exists");
    expect(await code(createWorktree(main, { ...opts, checkout: "refs/heads/nope" }))).toBe("bad_request");
    expect(await code(createWorktree(main, { ...opts, checkout: "main" }))).toBe("bad_request");
    expect(await code(createWorktree(main, { ...opts, checkout: "refs/heads/main", branch: "x" }))).toBe("bad_request");
    expect(out(main, "worktree", "list").split("\n")).toHaveLength(1);
  });
});

describe("listBranches", () => {
  it("lists local and remote branches merged by name, the worktree each is checked out in, and the default base", async () => {
    const { main, opts } = origin();
    run(main, "branch", "local-only");
    const wt = await createWorktree(main, { ...opts, branch: "in-wt" });
    const r = await listBranches(main, { allowed: () => true, claudeDir: opts.claudeDir });
    const by = Object.fromEntries(r.branches.map((b) => [b.name, b]));
    expect(by["main"]).toMatchObject({ local: true, remote: "refs/remotes/origin/main", worktree: main });
    expect(by["feat/remote"]).toMatchObject({ local: false, remote: "refs/remotes/origin/feat/remote" });
    expect(by["feat/remote"]!.worktree).toBeUndefined();
    expect(by["local-only"]).toMatchObject({ local: true });
    expect(by["local-only"]!.remote).toBeUndefined();
    expect(by["in-wt"]).toMatchObject({ local: true, worktree: wt.path });
    expect(r.branches.some((b) => b.name === "HEAD" || b.name.endsWith("/HEAD"))).toBe(false);
    expect(r.defaultBase).toBe("origin/main");
    expect(r.fetchError).toBeUndefined();
  });

  it("fetch: a branch pushed meanwhile shows; a deleted remote branch is pruned", async () => {
    const { s, main, opts } = origin();
    run(s, "checkout", "-q", "-b", "later");
    commit(s, "l.txt");
    run(s, "push", "-q", "origin", "later");
    run(s, "push", "-q", "origin", "--delete", "feat/remote");
    const before = await listBranches(main, { allowed: () => true, claudeDir: opts.claudeDir });
    expect(before.branches.map((b) => b.name)).not.toContain("later");
    const after = await listBranches(main, { allowed: () => true, claudeDir: opts.claudeDir, fetch: true });
    expect(after.fetched).toBe(true);
    expect(after.branches.map((b) => b.name)).toContain("later");
    expect(after.branches.map((b) => b.name)).not.toContain("feat/remote");
  });

  it("offline: the fetch fails, local refs are listed with fetchError", async () => {
    const { dir, main, opts } = origin();
    run(main, "remote", "set-url", "origin", join(dir, "gone.git"));
    const r = await listBranches(main, { allowed: () => true, claudeDir: opts.claudeDir, fetch: true });
    expect(r.fetchError).toBeTruthy();
    expect(r.branches.map((b) => b.name)).toContain("feat/remote");
  });

  it("refuses a repository outside the roots", async () => {
    const { main, opts } = origin();
    expect(await code(listBranches(main, { allowed: () => false, claudeDir: opts.claudeDir }))).toBe("cwd_not_allowed");
    expect(existsSync(main)).toBe(true);
  });
});

describe("pullRequestBranches: a pasted pull request link", () => {
  /** origin's configured URL is a GitHub address that `insteadOf` sends to the local bare repo; PR 5 heads at feat/remote. */
  function withPr() {
    const o = origin();
    const sha = out(o.s, "rev-parse", "feat/remote");
    run(join(o.dir, "o.git"), "update-ref", "refs/pull/5/head", sha);
    run(o.main, "remote", "set-url", "origin", "https://github.com/acme/app.git");
    run(o.main, "config", "url." + join(o.dir, "o.git") + ".insteadOf", "https://github.com/acme/app.git");
    return o;
  }
  it("names the origin branches at the pull request's head", async () => {
    const { main } = withPr();
    expect(await pullRequestBranches(main, "https://github.com/Acme/app/pull/5/files", { allowed: () => true })).toEqual({ number: 5, branches: ["feat/remote"] });
  });
  it("another repository, an unknown number, a host without refs, other text", async () => {
    const { main } = withPr();
    const o = { allowed: () => true };
    expect(await code(pullRequestBranches(main, "https://github.com/acme/other/pull/5", o))).toBe("pr_other_repo");
    expect(await code(pullRequestBranches(main, "https://github.com/acme/app/pull/6", o))).toBe("pr_not_found");
    expect(await code(pullRequestBranches(main, "https://github.com/acme/app/issues/5", o))).toBe("bad_request");
  });
});

describe("createWorktree: branch name edge cases", () => {
  it("createWorktree returns exists for a D/F conflict both ways", async () => {
    const { main, opts } = origin();
    run(main, "branch", "feat");
    const e = await createWorktree(main, { ...opts, branch: "feat/x" }).catch((x) => x as { code: string; message: string });
    expect(e).toMatchObject({ code: "exists" });
    expect((e as { message: string }).message).toContain("feat");
    run(main, "branch", "a/b");
    expect(await code(createWorktree(main, { ...opts, branch: "a" }))).toBe("exists");
    run(main, "branch", "feat2/y");
    expect(await code(createWorktree(main, { ...opts, branch: "feat2" }))).toBe("exists");
    run(main, "branch", "feat3-y");
    expect(await code(createWorktree(main, { ...opts, branch: "feat3" }))).toBe("ok");
  });

  it("listBranches does not mark a branch named like a detached worktree's short sha as in worktree", async () => {
    const { main, opts } = origin();
    const sha = out(main, "rev-parse", "HEAD");
    run(main, "worktree", "add", "-q", "--detach", join(main, ".claude", "worktrees", "d"), sha);
    run(main, "branch", sha.slice(0, 7));
    const rows = (await listBranches(main, { allowed: () => true, claudeDir: opts.claudeDir })).branches;
    expect(rows.find((r) => r.name === sha.slice(0, 7))?.worktree).toBeUndefined();
  });
});
});

describe("worktree-modal-server", () => {
// Windows, full suite: this file's git-heavy tests (worktree creates and removes: up to 23 s alone) take 3-4x that with every core busy (60-106 s seen); the global 60 s is not enough, 180 s is.
if (process.platform === "win32") vi.setConfig({ testTimeout: 180_000 });

const token = "t0ken-for-tests_abcdefghijklmnopqrstuvwxyz0";
const JIRA_TOKEN = "jira-PAT-do-not-leak-0123456789";
const webRoot = mkdtempSync(join(tmpdir(), "web-"));

function client(p: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${p}/ws`, [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${token}`], { origin: `http://127.0.0.1:${p}` });
  const inbox: ServerMessage[] = [];
  const raw: string[] = [];
  ws.on("message", (d) => (raw.push(String(d)), inbox.push(JSON.parse(String(d)))));
  const waitFor = (pred: (m: ServerMessage) => boolean) =>
    new Promise<ServerMessage>((resolve) => {
      const t = setInterval(() => {
        const m = inbox.find(pred);
        if (m) clearInterval(t), resolve(m);
      }, 5);
    });
  const request = async (msg: object) => {
    const reqId = Math.random().toString(36);
    ws.send(JSON.stringify({ ...msg, reqId }));
    return (await waitFor((m) => (m.type === "reply" || m.type === "error") && m.reqId === reqId)) as { type: string; code?: string; message?: string; result?: any };
  };
  return new Promise<{ request: typeof request; waitFor: typeof waitFor; raw: string[] }>((resolve, reject) => {
    ws.once("error", reject);
    ws.once("open", () => resolve({ request, waitFor, raw }));
  });
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
/** root/o.git (bare, branches main and feat/remote), root/repo cloned from it. */
function repoWithOrigin() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wtm-")));
  git(root, "init", "-q", "--bare", "-b", "main", "o.git");
  git(root, "clone", "-q", "o.git", "seed");
  const seed = join(root, "seed");
  git(seed, "checkout", "-q", "-b", "main");
  git(seed, "commit", "-q", "--allow-empty", "-m", "one");
  git(seed, "commit", "-q", "--allow-empty", "-m", "two");
  git(seed, "push", "-q", "origin", "main");
  git(seed, "checkout", "-q", "-b", "feat/remote");
  git(seed, "commit", "-q", "--allow-empty", "-m", "r");
  git(seed, "push", "-q", "origin", "feat/remote");
  git(root, "clone", "-q", "o.git", "repo");
  return { root, repo: join(root, "repo") };
}

let closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
});
async function daemon(o: { root: string; repo?: string; secretsFile?: string; settingsFile?: string; jiraFetch?: typeof fetch }) {
  const projects = createProjects();
  if (o.repo) projects.open(o.repo);
  const d = createDaemon({
    webRoot,
    token,
    roots: [o.root],
    query: fakeQuery as never,
    projects,
    appSettings: createSettings({ file: o.settingsFile }),
    secrets: createSecrets({ file: o.secretsFile }),
    ...(o.jiraFetch && { jiraFetch: o.jiraFetch }),
    history: { listSessions: (async () => []) as never, getSessionInfo: (async () => undefined) as never, getSessionMessages: (async () => []) as never },
  });
  await new Promise<void>((r) => d.listen(0, "127.0.0.1", r));
  closers.push(() => d.close());
  last = d;
  return (d.address() as AddressInfo).port;
}
let last: ReturnType<typeof createDaemon> | undefined;
/** An attached Hub's virtual connection (sides.ts runSide) to the last daemon: the way another computer's Hub syncs its settings here. */
function hubConnection() {
  const sent: { type: string; reqId?: string; code?: string; result?: any }[] = [];
  const ws = Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1, bufferedAmount: 0, send: (x: string) => void sent.push(JSON.parse(x)), close() {}, ping() {}, terminate() {} });
  last!.accept(ws as never);
  return async (msg: object) => {
    const reqId = Math.random().toString(36);
    ws.emit("message", Buffer.from(JSON.stringify({ ...msg, reqId })));
    return vi.waitFor(() => sent.find((m) => m.reqId === reqId && (m.type === "reply" || m.type === "error")) ?? Promise.reject(new Error("no reply")), { timeout: 5000 });
  };
}

describe("worktree.create per Branch source", () => {
  it("Name: branch fix-login-u in folder fix-login-u; feat/x in folder feat-x; both marked", async () => {
    const { root, repo } = repoWithOrigin();
    const c = await client(await daemon({ root, repo }));
    expect(await c.request({ type: "worktree.create", cwd: repo, branch: "fix-login-u" })).toMatchObject({ result: { path: join(repo, ".claude", "worktrees", "fix-login-u"), branch: "fix-login-u" } });
    expect(await c.request({ type: "worktree.create", cwd: repo, branch: "feat/x" })).toMatchObject({ result: { path: join(repo, ".claude", "worktrees", "feat-x"), branch: "feat/x" } });
    expect(git(repo, "config", "--get", "branch.feat/x.claudeUiCreated")).toBe("true");
    expect(await c.request({ type: "worktree.create", cwd: repo, branch: "feat/x" })).toMatchObject({ code: "exists" });
    expect(await c.request({ type: "worktree.create", cwd: repo, branch: "-x" })).toMatchObject({ code: "bad_name" });
    expect(await c.request({ type: "worktree.create", cwd: repo, branch: 5 })).toMatchObject({ code: "bad_name" });
  });

  it("Base picker: the start point is the chosen ref", async () => {
    const { root, repo } = repoWithOrigin();
    const c = await client(await daemon({ root, repo }));
    const r = await c.request({ type: "worktree.create", cwd: repo, branch: "on-remote", base: "refs/remotes/origin/feat/remote" });
    expect(git(r.result.path, "rev-parse", "HEAD")).toBe(git(repo, "rev-parse", "origin/feat/remote"));
    const d = await c.request({ type: "worktree.create", cwd: repo, branch: "on-main-1", base: "refs/remotes/origin/main~1" });
    expect(git(d.result.path, "rev-parse", "HEAD")).toBe(git(repo, "rev-parse", "origin/main~1"));
  });

  it("Branch: a remote-only branch checks out as a local tracking branch, a branch checked out elsewhere is refused; delete keeps the branch", async () => {
    const { root, repo } = repoWithOrigin();
    const c = await client(await daemon({ root, repo }));
    const r = await c.request({ type: "worktree.create", cwd: repo, checkout: "refs/remotes/origin/feat/remote" });
    expect(r.result).toEqual({ path: join(repo, ".claude", "worktrees", "feat-remote"), branch: "feat/remote" });
    expect(git(repo, "rev-parse", "--abbrev-ref", "feat/remote@{upstream}")).toBe("origin/feat/remote");
    expect(await c.request({ type: "worktree.create", cwd: repo, checkout: "refs/heads/main" })).toMatchObject({ code: "exists" });
    expect(await c.request({ type: "worktree.remove", cwd: repo, path: r.result.path })).toMatchObject({ type: "reply" });
    expect(git(repo, "rev-parse", "--verify", "refs/heads/feat/remote")).not.toBe("");
  });

  it("deleting a worktree deletes its Created branch after the status listed its commits", async () => {
    const { root, repo } = repoWithOrigin();
    const c = await client(await daemon({ root, repo }));
    const r = await c.request({ type: "worktree.create", cwd: repo, branch: "work/1" });
    git(r.result.path, "commit", "-q", "--allow-empty", "-m", "mine");
    expect(await c.request({ type: "worktree.status", cwd: repo, path: r.result.path })).toMatchObject({ result: { commits: 1, branch: "work/1" } });
    await c.request({ type: "worktree.remove", cwd: repo, path: r.result.path });
    expect(() => git(repo, "rev-parse", "--verify", "refs/heads/work/1")).toThrow();
  });

  it("worktree.branches: local and remote rows, the worktree a branch is in, the default base; fetch and offline", async () => {
    const { root, repo } = repoWithOrigin();
    const c = await client(await daemon({ root, repo }));
    const r = await c.request({ type: "worktree.branches", cwd: repo });
    const by = Object.fromEntries((r.result.branches as { name: string }[]).map((b) => [b.name, b]));
    expect(by["main"]).toMatchObject({ local: true, worktree: repo });
    expect(by["feat/remote"]).toMatchObject({ local: false, remote: "refs/remotes/origin/feat/remote" });
    expect(r.result.defaultBase).toBe("origin/main");
    expect(await c.request({ type: "worktree.branches", cwd: repo, fetch: true })).toMatchObject({ result: { fetched: true } });
    git(repo, "remote", "set-url", "origin", join(root, "gone.git"));
    const off = await c.request({ type: "worktree.branches", cwd: repo, fetch: true });
    expect(off.result.fetchError).toBeTruthy();
    expect(off.result.branches.length).toBeGreaterThan(1);
    expect(await c.request({ type: "worktree.branches", cwd: tmpdir() })).toMatchObject({ code: "cwd_not_allowed" });
  });
});

describe("Jira over the wire", () => {
  let fake: FakeJira | undefined;
  afterEach(async () => {
    await fake?.close();
    fake = undefined;
  });

  it("settings jira fields, write-only token in secrets.json (0600), Test connection and search; the token is in no reply, broadcast or log", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "wtj-")));
    mkdirSync(join(root, "cfg"));
    const secretsFile = join(root, "cfg", "secrets.json");
    const logs: string[] = [];
    const spies = (["log", "warn", "error", "info", "debug"] as const).map((k) => vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" "))));
    closers.push(() => spies.forEach((s) => s.mockRestore()));
    fake = await fakeJira({ auth: `Bearer ${JIRA_TOKEN}`, user: "Dana Center", issues: [{ key: "PRJ-7", type: "Bug", summary: "Crash on save", status: "Open", mine: true }] });
    const port = await daemon({ root, secretsFile, settingsFile: join(root, "cfg", "settings.json") });
    const c = await client(port);
    const other = await client(port);
    expect(await c.request({ type: "jira.search" })).toMatchObject({ code: "jira_not_configured" });
    expect(await c.request({ type: "settings.get" })).toMatchObject({ result: { settings: { jira: { url: "", email: "", template: "{type}/{key}-{summary}" } }, jiraToken: false } });
    expect(await c.request({ type: "settings.set", patch: { jira: { url: "ftp://x" } } })).toMatchObject({ code: "bad_settings" });
    expect(await c.request({ type: "settings.set", patch: { jira: { url: "https://u:p@jira.example.com" } } })).toMatchObject({ code: "bad_settings" });
    expect(await c.request({ type: "settings.set", patch: { jira: { url: fake.url } } })).toMatchObject({ result: { settings: { jira: { url: fake.url } } } });
    expect(await c.request({ type: "jira.test" })).toMatchObject({ code: "jira_not_configured" });
    expect(await c.request({ type: "jira.token", token: "has space" })).toMatchObject({ code: "bad_settings" });
    expect(await c.request({ type: "jira.token", token: JIRA_TOKEN })).toMatchObject({ result: { jiraToken: true } });
    await other.waitFor((m) => m.type === "settings_changed" && m.jiraToken === true);
    if (process.platform !== "win32") expect(statSync(secretsFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(secretsFile, "utf8")).toContain(JIRA_TOKEN);
    expect(readFileSync(join(root, "cfg", "settings.json"), "utf8")).not.toContain(JIRA_TOKEN);
    expect(await c.request({ type: "jira.test" })).toMatchObject({ result: { user: "Dana Center" } });
    expect(await c.request({ type: "jira.search" })).toMatchObject({ result: { tickets: [{ key: "PRJ-7", type: "Bug", summary: "Crash on save", status: "Open" }] } });
    expect(await c.request({ type: "jira.search", text: `${fake.url}/browse/PRJ-7` })).toMatchObject({ result: { tickets: [{ key: "PRJ-7" }] } });
    expect(await c.request({ type: "settings.get" })).toMatchObject({ result: { jiraToken: true } });
    // Wrong token: the error names the problem, not the token.
    expect(await c.request({ type: "jira.token", token: "wrong-one" })).toMatchObject({ result: { jiraToken: true } });
    expect(await c.request({ type: "jira.search" })).toMatchObject({ code: "jira_auth" });
    expect(await c.request({ type: "jira.token", token: null })).toMatchObject({ result: { jiraToken: false } });
    expect(readFileSync(secretsFile, "utf8")).not.toContain("wrong-one");
    for (const text of [...c.raw, ...other.raw, ...logs]) {
      expect(text).not.toContain(JIRA_TOKEN);
      expect(text).not.toContain("wrong-one");
    }
  });

  it("a new Jira origin clears the token, a path change keeps it, an http address is refused (GH-451)", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "wtj-")));
    mkdirSync(join(root, "cfg"));
    const secretsFile = join(root, "cfg", "secrets.json");
    const logs: string[] = [];
    const spies = (["log", "warn", "error", "info", "debug"] as const).map((k) => vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" "))));
    closers.push(() => spies.forEach((s) => s.mockRestore()));
    fake = await fakeJira({ auth: `Bearer ${JIRA_TOKEN}`, user: "Dana Center", issues: [] });
    const port = await daemon({ root, secretsFile, settingsFile: join(root, "cfg", "settings.json") });
    const c = await client(port);
    const other = await client(port);
    const setUrl = (url: string) => c.request({ type: "settings.set", patch: { jira: { url } } });
    // Token before any URL: kept when the first URL is set.
    expect(await c.request({ type: "jira.token", token: JIRA_TOKEN })).toMatchObject({ result: { jiraToken: true } });
    expect(await setUrl(fake.url)).toMatchObject({ result: { jiraToken: true } });
    // A non-local http address is refused and changes nothing.
    expect(await setUrl("http://jira.example.com")).toMatchObject({ code: "bad_settings", message: expect.stringContaining("https") });
    expect(await c.request({ type: "settings.get" })).toMatchObject({ result: { settings: { jira: { url: fake.url } }, jiraToken: true } });
    // Same origin, other path: kept.
    expect(await setUrl(`${fake.url}/jira`)).toMatchObject({ result: { jiraToken: true } });
    // Other origin: cleared, in the reply, the broadcast and the file.
    expect(await setUrl("https://jira.example.com")).toMatchObject({ result: { jiraToken: false } });
    await other.waitFor((m) => m.type === "settings_changed" && m.jiraToken === false);
    expect(readFileSync(secretsFile, "utf8")).not.toContain(JIRA_TOKEN);
    expect(await c.request({ type: "jira.test" })).toMatchObject({ code: "jira_not_configured" });
    // Same hostname, other port: another origin.
    expect(await setUrl(fake.url)).toMatchObject({ result: { jiraToken: false } });
    await c.request({ type: "jira.token", token: JIRA_TOKEN });
    expect(await setUrl(`http://127.0.0.1:${Number(new URL(fake.url).port) + 1}`)).toMatchObject({ result: { jiraToken: false } });
    // No URL: cleared too, so URL A -> "" -> URL B never sends A's token to B.
    expect(await setUrl(fake.url)).toMatchObject({ result: { jiraToken: false } });
    await c.request({ type: "jira.token", token: JIRA_TOKEN });
    expect(await setUrl("")).toMatchObject({ result: { jiraToken: false } });
    expect(fake.requests).toEqual([]);
    for (const text of [...c.raw, ...other.raw, ...logs]) expect(text).not.toContain(JIRA_TOKEN);
  });

  it("Jira per Project: a Project's URL and token, one token per origin shared by Projects, unused tokens dropped, no token in any frame, log or settings file (GH-894)", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "wtj-")));
    mkdirSync(join(root, "cfg"));
    const secretsFile = join(root, "cfg", "secrets.json");
    const settingsFile = join(root, "cfg", "settings.json");
    const logs: string[] = [];
    const spies = (["log", "warn", "error", "info", "debug"] as const).map((k) => vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" "))));
    closers.push(() => spies.forEach((s) => s.mockRestore()));
    const PROJECT_TOKEN = "jira-PAT-project-do-not-leak-987654";
    const global = await fakeJira({ auth: `Bearer ${JIRA_TOKEN}`, user: "Global User", issues: [{ key: "GLB-1", type: "Bug", summary: "Global ticket", status: "Open", mine: true }] });
    const site = await fakeJira({ auth: `Bearer ${PROJECT_TOKEN}`, user: "Project User", issues: [{ key: "PRJ-5", type: "Task", summary: "Project ticket", status: "Open", mine: true }] });
    closers.push(() => Promise.all([global.close(), site.close()]));
    const c = await client(await daemon({ root, secretsFile, settingsFile }));
    const a = { side: "local", cwd: "/work/a" };
    const b = { side: "ssh:box", cwd: "/work/b" };
    const noUrl = { side: "local", cwd: "/work/none" };
    await c.request({ type: "settings.set", patch: { jira: { url: global.url } } });
    await c.request({ type: "jira.token", token: JIRA_TOKEN });
    const set = (overrides: object) => c.request({ type: "settings.set", patch: { projects: { overrides } } as never });
    expect(await set({ local: { "/work/a": { jira: { url: site.url, jql: "project = PRJ" } } }, "ssh:box": { "/work/b": { jira: { url: site.url } } } })).toMatchObject({ result: { jiraTokens: [new URL(global.url).origin] } });
    // The Project has no token yet: never the global one.
    expect(await c.request({ type: "jira.search", project: a })).toMatchObject({ code: "jira_not_configured" });
    expect(site.requests).toEqual([]);
    // Saving for the Project stores the token of its origin; the global one stays.
    expect(await c.request({ type: "jira.token", token: PROJECT_TOKEN, project: a })).toMatchObject({ result: { jiraToken: true, jiraTokens: expect.arrayContaining([new URL(global.url).origin, new URL(site.url).origin]) } });
    expect(await c.request({ type: "jira.test", project: a })).toMatchObject({ result: { user: "Project User" } });
    expect(await c.request({ type: "jira.search", project: a })).toMatchObject({ result: { tickets: [{ key: "PRJ-5" }] } });
    // The Project of another Side with the same URL shares the token; a Project without its own URL and no project use the global connection.
    expect(await c.request({ type: "jira.search", project: b })).toMatchObject({ result: { tickets: [{ key: "PRJ-5" }] } });
    expect(await c.request({ type: "jira.search", project: noUrl })).toMatchObject({ result: { tickets: [{ key: "GLB-1" }] } });
    expect(await c.request({ type: "jira.search" })).toMatchObject({ result: { tickets: [{ key: "GLB-1" }] } });
    expect(site.requests.every((r) => r.auth === `Bearer ${PROJECT_TOKEN}`)).toBe(true);
    expect(global.requests.every((r) => r.auth === `Bearer ${JIRA_TOKEN}`)).toBe(true);
    // The old format keeps the global token for an older daemon sharing the file.
    expect(JSON.parse(readFileSync(secretsFile, "utf8"))).toMatchObject({ jiraToken: JIRA_TOKEN, jiraOrigin: new URL(global.url).origin, jiraTokens: { [new URL(site.url).origin]: PROJECT_TOKEN } });
    // Clearing the token of a Project clears it for every Project of that origin.
    expect(await c.request({ type: "jira.token", token: null, project: b })).toMatchObject({ result: { jiraToken: true } });
    expect(await c.request({ type: "jira.search", project: a })).toMatchObject({ code: "jira_not_configured" });
    await c.request({ type: "jira.token", token: PROJECT_TOKEN, project: a });
    // One Project stops using the URL: the token stays for the other; the last one: the token is dropped.
    await set({ "ssh:box": { "/work/b": { jira: { url: site.url } } } });
    expect(readFileSync(secretsFile, "utf8")).toContain(PROJECT_TOKEN);
    expect(await set({})).toMatchObject({ result: { jiraTokens: [new URL(global.url).origin] } });
    expect(readFileSync(secretsFile, "utf8")).not.toContain(PROJECT_TOKEN);
    expect(readFileSync(secretsFile, "utf8")).toContain(JIRA_TOKEN);
    // A malformed project is refused.
    for (const project of [{ side: "local" }, { side: 1, cwd: "/x" }, "x", null, { side: "", cwd: "/x" }]) {
      expect(await c.request({ type: "jira.search", project } as never)).toMatchObject({ code: "bad_request" });
      expect(await c.request({ type: "jira.token", token: "t", project } as never)).toMatchObject({ code: "bad_settings" });
    }
    expect(readFileSync(settingsFile, "utf8")).not.toMatch(new RegExp(`${JIRA_TOKEN}|${PROJECT_TOKEN}`));
    for (const text of [...c.raw, ...logs]) {
      expect(text).not.toContain(JIRA_TOKEN);
      expect(text).not.toContain(PROJECT_TOKEN);
    }
  });

  it("a Hub's settings sync never drops or binds this machine's Jira tokens; its own settings change does (GH-915)", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "wtj-")));
    mkdirSync(join(root, "cfg"));
    const secretsFile = join(root, "cfg", "secrets.json");
    const OWN = "https://own.example.com";
    const PROJECT_TOKEN = "jira-PAT-project-do-not-leak-987654";
    const c = await client(await daemon({ root, secretsFile, settingsFile: join(root, "cfg", "settings.json") }));
    const hub = hubConnection();
    // This machine, used as its own Hub: no global URL, a token typed without URL, and a Project of its own site with a token.
    await c.request({ type: "settings.set", patch: { projects: { overrides: { local: { "/work/a": { jira: { url: OWN } } } } } } });
    await c.request({ type: "jira.token", token: PROJECT_TOKEN, project: { side: "local", cwd: "/work/a" } });
    await c.request({ type: "jira.token", token: JIRA_TOKEN });
    // Another computer's Hub syncs its settings (global URL of its own, this Side's Project entries of its own: none).
    expect(await hub({ type: "settings.set", patch: { jira: { url: "https://acme.atlassian.net" }, projects: { overrides: {} } } })).toMatchObject({ type: "reply" });
    expect(JSON.parse(readFileSync(secretsFile, "utf8")).jiraTokens).toEqual({ [OWN]: PROJECT_TOKEN, "": JIRA_TOKEN });
    // A later own change keeps the token of a URL the sync replaced; the token typed without URL goes, as the global URL is set now (never bound to the Hub's site).
    await c.request({ type: "settings.set", patch: { labels: { projects: {}, sides: {} } } });
    expect(JSON.parse(readFileSync(secretsFile, "utf8")).jiraTokens).toEqual({ [OWN]: PROJECT_TOKEN });
  });

  it("a token for a Project without its own Jira URL is refused and the global token stays (GH-915)", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "wtj-")));
    mkdirSync(join(root, "cfg"));
    const secretsFile = join(root, "cfg", "secrets.json");
    const c = await client(await daemon({ root, secretsFile, settingsFile: join(root, "cfg", "settings.json") }));
    await c.request({ type: "settings.set", patch: { jira: { url: "https://acme.atlassian.net" }, projects: { overrides: { local: { "/work/a": { jira: { jql: "project = A" } } } } } } });
    await c.request({ type: "jira.token", token: JIRA_TOKEN });
    for (const token of ["other-token-1234", null]) {
      expect(await c.request({ type: "jira.token", token, project: { side: "local", cwd: "/work/a" } })).toMatchObject({ code: "bad_settings", message: expect.stringContaining("own Jira URL") });
      expect(await c.request({ type: "jira.token", token, project: { side: "local", cwd: "/work/none" } })).toMatchObject({ code: "bad_settings" });
    }
    expect(JSON.parse(readFileSync(secretsFile, "utf8"))).toMatchObject({ jiraToken: JIRA_TOKEN, jiraTokens: { "https://acme.atlassian.net": JIRA_TOKEN } });
  });

  it("a stored non-local http Jira URL stays, is never sent the token and says why (GH-451)", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "wtj-")));
    mkdirSync(join(root, "cfg"));
    const settingsFile = join(root, "cfg", "settings.json");
    writeFileSync(settingsFile, JSON.stringify({ jira: { url: "http://jira.example.com" } }));
    const jiraFetch = vi.fn(async () => new Response("{}"));
    const c = await client(await daemon({ root, secretsFile: join(root, "cfg", "secrets.json"), settingsFile, jiraFetch: jiraFetch as never }));
    expect(await c.request({ type: "jira.token", token: JIRA_TOKEN })).toMatchObject({ result: { jiraToken: true, settings: { jira: { url: "http://jira.example.com" } } } });
    for (const req of [{ type: "jira.test" }, { type: "jira.search" }] as const) expect(await c.request(req)).toMatchObject({ code: "jira_not_configured", message: expect.stringContaining("https") });
    expect(jiraFetch).not.toHaveBeenCalled();
  });
  it("a hand edit of settings.json to another host never sends the token (GH-487)", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "wtj-")));
    mkdirSync(join(root, "cfg"));
    const settingsFile = join(root, "cfg", "settings.json");
    const logs: string[] = [];
    const spies = (["log", "warn", "error", "info", "debug"] as const).map((k) => vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" "))));
    closers.push(() => spies.forEach((s) => s.mockRestore()));
    fake = await fakeJira({ auth: `Bearer ${JIRA_TOKEN}`, user: "Dana Center", issues: [] });
    const fakeB = await fakeJira({ auth: `Bearer ${JIRA_TOKEN}`, user: "Dana Center", issues: [] });
    closers.push(() => fakeB.close());
    const c = await client(await daemon({ root, secretsFile: join(root, "cfg", "secrets.json"), settingsFile }));
    const setUrl = (url: string) => c.request({ type: "settings.set", patch: { jira: { url } } });
    await setUrl(fake.url);
    await c.request({ type: "jira.token", token: JIRA_TOKEN });
    expect(await c.request({ type: "jira.test" })).toMatchObject({ result: { user: "Dana Center" } });
    writeFileSync(settingsFile, JSON.stringify({ jira: { url: fakeB.url } }));
    for (const req of [{ type: "jira.test" }, { type: "jira.search" }] as const) expect(await c.request(req)).toMatchObject({ code: "jira_not_configured" });
    expect(await c.request({ type: "settings.get" })).toMatchObject({ result: { jiraToken: false } });
    expect(fakeB.requests).toEqual([]);
    // Part 2: a token saved without URL, then a hand edit: never bound by the edit.
    await c.request({ type: "jira.token", token: null });
    await setUrl("");
    await c.request({ type: "jira.token", token: JIRA_TOKEN });
    writeFileSync(settingsFile, JSON.stringify({ jira: { url: fakeB.url } }));
    expect(await c.request({ type: "jira.test" })).toMatchObject({ code: "jira_not_configured" });
    expect(await c.request({ type: "settings.set", patch: { notifications: { desktop: false } } })).toMatchObject({ result: { jiraToken: false } });
    // A later save of a URL of the hand-edited host does not bind it either (GH-915).
    expect(await setUrl(`${fakeB.url}/jira`)).toMatchObject({ result: { jiraToken: false } });
    expect(await c.request({ type: "jira.test" })).toMatchObject({ code: "jira_not_configured" });
    // Part 3: a token saved without URL, a hand edit, then at once a save of that host's URL: the edited URL was no empty one, so no bind (GH-915).
    await setUrl("");
    await c.request({ type: "jira.token", token: JIRA_TOKEN });
    writeFileSync(settingsFile, JSON.stringify({ jira: { url: fakeB.url } }));
    expect(await setUrl(`${fakeB.url}/jira`)).toMatchObject({ result: { jiraToken: false } });
    expect(await c.request({ type: "jira.test" })).toMatchObject({ code: "jira_not_configured" });
    expect(fakeB.requests).toEqual([]);
    for (const text of [...c.raw, ...logs]) expect(text).not.toContain(JIRA_TOKEN);
  });

  it("a crash between the URL write and the token clear leaves a token that is never sent (GH-487)", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "wtj-")));
    mkdirSync(join(root, "cfg"));
    fake = await fakeJira({ auth: `Bearer ${JIRA_TOKEN}`, issues: [] });
    const fakeB = await fakeJira({ auth: `Bearer ${JIRA_TOKEN}`, issues: [] });
    closers.push(() => fakeB.close());
    writeFileSync(join(root, "cfg", "settings.json"), JSON.stringify({ jira: { url: fakeB.url } }));
    writeFileSync(join(root, "cfg", "secrets.json"), JSON.stringify({ jiraToken: JIRA_TOKEN, jiraOrigin: new URL(fake.url).origin }));
    const c = await client(await daemon({ root, secretsFile: join(root, "cfg", "secrets.json"), settingsFile: join(root, "cfg", "settings.json") }));
    expect(await c.request({ type: "settings.get" })).toMatchObject({ result: { jiraToken: false } });
    expect(await c.request({ type: "jira.test" })).toMatchObject({ code: "jira_not_configured" });
    expect(fakeB.requests).toEqual([]);
  });

  it("an old-format secrets.json token is not sent, is reported as reset and must be entered again (GH-487)", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "wtj-")));
    mkdirSync(join(root, "cfg"));
    const secretsFile = join(root, "cfg", "secrets.json");
    fake = await fakeJira({ auth: `Bearer ${JIRA_TOKEN}`, user: "Dana Center", issues: [] });
    writeFileSync(join(root, "cfg", "settings.json"), JSON.stringify({ jira: { url: fake.url } }));
    writeFileSync(secretsFile, JSON.stringify({ jiraToken: JIRA_TOKEN }));
    const c = await client(await daemon({ root, secretsFile, settingsFile: join(root, "cfg", "settings.json") }));
    expect(await c.request({ type: "settings.get" })).toMatchObject({ result: { jiraToken: false, jiraTokenReset: true } });
    expect(await c.request({ type: "jira.test" })).toMatchObject({ code: "jira_not_configured" });
    expect(fake.requests).toEqual([]);
    // An unrelated settings change keeps the flag.
    expect(await c.request({ type: "settings.set", patch: { notifications: { desktop: false } } })).toMatchObject({ result: { jiraTokenReset: true } });
    // The old token is gone from the disk; emptying the URL ends the notice, a later URL does not bring it back.
    expect(readFileSync(secretsFile, "utf8")).not.toContain(JIRA_TOKEN);
    expect(await c.request({ type: "settings.set", patch: { jira: { url: "" } } })).toMatchObject({ result: { jiraToken: false } });
    expect((await c.request({ type: "settings.get" })).result.jiraTokenReset).toBeUndefined();
    await c.request({ type: "settings.set", patch: { jira: { url: fake.url } } });
    const saved = await c.request({ type: "jira.token", token: JIRA_TOKEN });
    expect(saved.result.jiraToken).toBe(true);
    expect(saved.result.jiraTokenReset).toBeUndefined();
    expect(await c.request({ type: "jira.test" })).toMatchObject({ result: { user: "Dana Center" } });
    expect(JSON.parse(readFileSync(secretsFile, "utf8"))).toEqual({ jiraToken: JIRA_TOKEN, jiraOrigin: new URL(fake.url).origin, jiraTokens: { [new URL(fake.url).origin]: JIRA_TOKEN } });
  });
});
});
