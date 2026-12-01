import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setGitRunner, threadRunner } from "../src/git-runner.ts";
import { gitBranch, gitFetch, gitPull, gitPush } from "../src/git-remote.ts";
import type { HistoryReason } from "@claude-ui/protocol";
import { gitBranchCreate, gitCheckout } from "../src/git-write.ts";
import { createWorktree, removeWorktree, worktreeStatus } from "../src/git.ts";

describe("git-branch", () => {
const run = (cwd: string, ...args: string[]) => {
  const env = { ...process.env };
  delete env.GIT_DIR;
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
};
const commit = (dir: string, m: string) => run(dir, "commit", "-q", "--allow-empty", "-m", m);
const sha = (dir: string, rev = "HEAD") => run(dir, "rev-parse", rev);

/** A bare remote r.git (local file path) and two clones a and b, all in one folder. */
function repos() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gbr-")));
  run(root, "init", "-q", "--bare", "-b", "main", "r.git");
  run(root, "clone", "-q", "r.git", "a");
  const a = join(root, "a");
  commit(a, "c1");
  run(a, "push", "-q", "-u", "origin", "main");
  run(root, "clone", "-q", "r.git", "b");
  const b = join(root, "b");
  const bare = join(root, "r.git");
  const inside = (p: string) => p.startsWith(root);
  return { root, a, b, bare, inside };
}
/** a has one local commit, the remote one from b, and a knows both: ahead 1, behind 1. */
function diverged() {
  const r = repos();
  commit(r.a, "a2");
  commit(r.b, "b2");
  run(r.b, "push", "-q", "origin", "main");
  run(r.a, "fetch", "-q", "origin");
  return r;
}
const MAIN = "refs/heads/main";
const HARD = ["-c", "core.fsmonitor=false", "-c", "protocol.ext.allow=never"];
const PUSH = [...HARD, "push", "--no-recurse-submodules", "--no-follow-tags"];
const pushes = () => {
  const calls: string[][] = [];
  setGitRunner((o) => (calls.push(o.args), threadRunner(o)));
  return calls;
};
afterEach(() => setGitRunner(undefined));
/**
 * Every test here runs dozens of git processes (submodules spawn more): ~15 s on Windows under a full suite, where a process start
 * is slow. A timed-out test also leaves its git calls running into the next test's `pushes()`, so the whole file gets the long timeout.
 */
const SPAWN_HEAVY = process.platform === "win32" ? 360_000 : 120_000;
vi.setConfig({ testTimeout: SPAWN_HEAVY });

describe("gitBranch", () => {
  it("shows upstream, tracking, ahead/behind and the exact argv, which carries the hardening prefix (pull runs with it too)", async () => {
    const { a, inside } = diverged();
    const i = (await gitBranch(a, MAIN, { allowed: inside }))!;
    expect(i.upstreamHash).toBe(sha(a, "origin/main"));
    const tracking = sha(a, "origin/main");
    expect(i).toMatchObject({ ref: MAIN, local: sha(a), checkedOut: "here", remote: "origin", remoteRef: MAIN, tracking: "refs/remotes/origin/main", trackingHash: tracking, upstream: "origin/main", ahead: 1, behind: 1 });
    expect(i.push).toEqual([...PUSH, "origin", "refs/heads/main:refs/heads/main"]);
    expect(i.forcePush).toEqual([...PUSH, `--force-with-lease=refs/heads/main:${tracking}`, "origin", "refs/heads/main:refs/heads/main"]);
    expect(i.pull).toEqual([...HARD, "pull", "--no-recurse-submodules", "--no-rebase", "--ff-only", "origin", "refs/heads/main"]);
    expect(i.why).toEqual({ merge: "This is the current branch", rebase: "This is the current branch" });
    const calls = pushes();
    await gitPull(a, { ref: MAIN, local: i.local, tracking: i.upstreamHash, argv: i.pull!, allowed: inside }).catch(() => undefined);
    expect(calls.find((c) => c.includes("pull"))?.slice(0, 4)).toEqual(HARD);
  });

  it("a branch without upstream pushes with --set-upstream to origin; no pull, no force push", async () => {
    const { a, inside } = repos();
    run(a, "checkout", "-q", "-b", "feat");
    commit(a, "f1");
    const i = (await gitBranch(a, "refs/heads/feat", { allowed: inside }))!;
    expect(i.push).toEqual([...PUSH, "--set-upstream", "origin", "refs/heads/feat:refs/heads/feat"]);
    expect(i.pull).toBeUndefined();
    expect(i.why?.pull).toBe("No upstream branch");
    expect(i.forcePush).toBeUndefined();
    expect(i.why?.forcePush).toMatch(/fetch first/);
  });

  it("only local branches: HEAD, a sha, a tag, a remote branch and an unknown name are bad_request", async () => {
    const { a, inside } = repos();
    run(a, "tag", "t1");
    for (const ref of ["HEAD", sha(a), "refs/tags/t1", "refs/remotes/origin/main", "refs/heads/nope", "refs/heads/../x", "main", ""]) {
      await expect(gitBranch(a, ref, { allowed: inside }), ref).rejects.toMatchObject({ code: "bad_request" });
    }
  });

  it("is null outside a repository, refused outside the roots", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "nogit-")));
    expect(await gitBranch(dir, MAIN, { allowed: () => true })).toBeNull();
    const { a } = repos();
    await expect(gitBranch(a, MAIN, { allowed: () => false })).rejects.toMatchObject({ code: "cwd_not_allowed" });
  });
});

describe("gitPush", () => {
  it("pushes a fast-forward", async () => {
    const { a, bare, inside } = repos();
    commit(a, "a2");
    const i = (await gitBranch(a, MAIN, { allowed: inside }))!;
    const r = await gitPush(a, { ref: MAIN, local: i.local, tracking: i.trackingHash, argv: i.push!, allowed: inside });
    expect(sha(bare, "main")).toBe(sha(a));
    expect(r?.refs).toBeTruthy();
  });

  it("a rejected push shows git's message", async () => {
    const { a, inside } = diverged();
    const i = (await gitBranch(a, MAIN, { allowed: inside }))!;
    const e = await gitPush(a, { ref: MAIN, local: i.local, tracking: i.trackingHash, argv: i.push!, allowed: inside }).then(() => undefined, (x: Error & { code?: string }) => x);
    expect(e).toMatchObject({ code: "git_failed" });
    expect(e!.message).toContain("[rejected]");
    expect(e!.message).toContain("non-fast-forward");
  });

  it("force push uses the lease: a wrong lease is refused before git runs, a stale one by git, the right one replaces the remote branch", async () => {
    const { a, b, bare, inside } = diverged();
    const calls = pushes();
    const i = (await gitBranch(a, MAIN, { allowed: inside }))!;
    await expect(gitPush(a, { ref: MAIN, local: i.local, tracking: i.trackingHash, argv: i.forcePush!, lease: sha(a, "HEAD~1"), allowed: inside })).rejects.toMatchObject({ code: "stale" });
    expect(calls.filter((c) => c.includes("push"))).toEqual([]);
    // The remote moves again and `a` has not fetched: its tracking ref is stale.
    commit(b, "b3");
    run(b, "push", "-q", "origin", "main");
    const e = await gitPush(a, { ref: MAIN, local: i.local, argv: i.forcePush!, lease: i.trackingHash, tracking: i.trackingHash, allowed: inside }).then(() => undefined, (x: Error) => x);
    expect(e).toMatchObject({ code: "stale", message: "The remote branch changed since the menu opened; fetch and retry" });
    expect(e!.message).not.toMatch(/stale info/);
    await gitFetch(a, { allowed: inside });
    const j = (await gitBranch(a, MAIN, { allowed: inside }))!;
    await gitPush(a, { ref: MAIN, local: j.local, argv: j.forcePush!, lease: j.trackingHash, tracking: j.trackingHash, allowed: inside });
    expect(sha(bare, "main")).toBe(sha(a));
  }, SPAWN_HEAVY);

  it("refuses a push to a folder remote outside the roots", async () => {
    const { a, root, inside } = repos();
    const outer = realpathSync(mkdtempSync(join(tmpdir(), "outer-")));
    run(outer, "init", "-q", "--bare", "o.git");
    run(a, "config", "remote.origin.pushurl", join(outer, "o.git"));
    commit(a, "a2");
    const calls = pushes();
    const i = (await gitBranch(a, MAIN, { allowed: inside }))!;
    await expect(gitPush(a, { ref: MAIN, local: i.local, tracking: i.trackingHash, argv: i.push!, allowed: (p) => p.startsWith(root) && inside(p) })).rejects.toMatchObject({ code: "remote_not_allowed" });
    expect(calls.filter((c) => c.includes("push"))).toEqual([]);
  });

  it("bad arguments are bad_request; a push and a pull are refused when the local branch moved since the menu opened", async () => {
    const { a, inside } = repos();
    await expect(gitPush(a, { ref: "HEAD", local: sha(a), argv: [], allowed: inside })).rejects.toMatchObject({ code: "bad_request" });
    await expect(gitPush(a, { ref: MAIN, local: "nope", argv: [], allowed: inside })).rejects.toMatchObject({ code: "bad_request" });
    await expect(gitPush(a, { ref: MAIN, local: sha(a), argv: [], lease: "x", allowed: inside })).rejects.toMatchObject({ code: "bad_request" });
    const i = (await gitBranch(a, MAIN, { allowed: inside }))!;
    commit(a, "a2");
    const calls = pushes();
    await expect(gitPush(a, { ref: MAIN, local: i.local, tracking: i.trackingHash, argv: i.push!, allowed: inside })).rejects.toMatchObject({ code: "stale" });
    await expect(gitPull(a, { ref: MAIN, local: i.local, tracking: i.upstreamHash, argv: i.pull!, allowed: inside })).rejects.toMatchObject({ code: "stale" });
    expect(calls.filter((c) => c.includes("push") || c.includes("pull"))).toEqual([]);
  });
});

describe("the remote branch moved since the menu opened (GH-309)", () => {
  /** The menu opened, then the remote main moved and this clone fetched it; local main is the same. */
  async function moved() {
    const r = repos();
    const i = (await gitBranch(r.a, MAIN, { allowed: r.inside }))!;
    commit(r.b, "b2");
    run(r.b, "push", "-q", "origin", "main");
    run(r.a, "fetch", "-q", "origin");
    return { ...r, i };
  }
  it("a pull is refused as stale, nothing runs and HEAD stays; a plain push is refused as stale, nothing runs", async () => {
    const { a, inside, i } = await moved();
    const head = sha(a);
    const j = (await gitBranch(a, MAIN, { allowed: inside }))!;
    const calls = pushes();
    await expect(gitPull(a, { ref: MAIN, local: j.local, argv: j.pull!, tracking: i.upstreamHash, allowed: inside })).rejects.toMatchObject({ code: "stale" });
    expect(calls.filter((c) => c.includes("pull")), "pull").toEqual([]);
    expect(sha(a), "HEAD after pull").toBe(head);
    commit(a, "a2");
    const k = (await gitBranch(a, MAIN, { allowed: inside }))!;
    await expect(gitPush(a, { ref: MAIN, local: k.local, argv: k.push!, tracking: i.trackingHash, allowed: inside })).rejects.toMatchObject({ code: "stale", message: expect.stringMatching(/origin\/main moved since the menu opened/) });
    expect(calls.filter((c) => c.includes("push")), "push").toEqual([]);
  });
  it("a push without the shown tracking hash while one exists is stale; a non-hex one is bad_request; refused from a detached HEAD: bad_request, nothing runs, the menu data never moves HEAD", async () => {
    const { a, inside } = repos();
    const i = (await gitBranch(a, MAIN, { allowed: inside }))!;
    await expect(gitPush(a, { ref: MAIN, local: i.local, argv: i.push!, allowed: inside })).rejects.toMatchObject({ code: "stale", message: expect.stringMatching(/reload/) });
    await expect(gitPull(a, { ref: MAIN, local: i.local, argv: i.pull!, allowed: inside })).rejects.toMatchObject({ code: "stale", message: expect.stringMatching(/reload/) });
    await expect(gitPush(a, { ref: MAIN, local: i.local, argv: i.push!, tracking: "x", allowed: inside })).rejects.toMatchObject({ code: "bad_request" });
    run(a, "checkout", "-q", "--detach");
    const calls = pushes();
    for (const f of [gitPush, gitPull]) await expect(f(a, { ref: "HEAD", local: i.local, argv: [], allowed: inside }), f.name).rejects.toMatchObject({ code: "bad_request", message: "Not a local branch" });
    expect(calls.filter((c) => c.includes("push") || c.includes("pull"))).toEqual([]);
    const d = (await gitBranch(a, MAIN, { allowed: inside }))!;
    expect(d.checkedOut).toBeUndefined();
    expect(d.pull).toContain("fetch");
  });
});

describe("gitPull", () => {
  it("fast-forwards the checked-out branch", async () => {
    const { a, b, inside } = repos();
    commit(b, "b2");
    run(b, "push", "-q", "origin", "main");
    const i = (await gitBranch(a, MAIN, { allowed: inside }))!;
    await gitPull(a, { ref: MAIN, local: i.local, tracking: i.upstreamHash, argv: i.pull!, allowed: inside });
    expect(sha(a)).toBe(sha(b));
  });

  it("a diverged pull fails with git's message and leaves HEAD (pull.rebase is ignored)", async () => {
    const { a, inside } = diverged();
    run(a, "config", "pull.rebase", "true");
    const before = sha(a);
    const i = (await gitBranch(a, MAIN, { allowed: inside }))!;
    const e = await gitPull(a, { ref: MAIN, local: i.local, tracking: i.upstreamHash, argv: i.pull!, allowed: inside }).then(() => undefined, (x: Error) => x);
    expect(e).toMatchObject({ code: "git_failed" });
    expect(e!.message).toMatch(/fast-forward/);
    expect(sha(a)).toBe(before);
  });

  it("a branch checked out nowhere is fast-forwarded by fetch; one checked out in another worktree is refused", async () => {
    const { root, a, b, inside } = repos();
    run(b, "checkout", "-q", "-b", "feat");
    commit(b, "f1");
    run(b, "push", "-q", "origin", "feat");
    run(a, "fetch", "-q", "origin");
    run(a, "branch", "-q", "--track", "feat", "origin/feat");
    commit(b, "f2");
    run(b, "push", "-q", "origin", "feat");
    const i = (await gitBranch(a, "refs/heads/feat", { allowed: inside }))!;
    expect(i.checkedOut).toBeUndefined();
    expect(i.pull).toEqual([...HARD, "fetch", "--no-recurse-submodules", "origin", "refs/heads/feat:refs/heads/feat"]);
    await gitPull(a, { ref: "refs/heads/feat", local: i.local, tracking: i.upstreamHash, argv: i.pull!, allowed: inside });
    expect(sha(a, "feat")).toBe(sha(b));
    const wt = join(root, "wt");
    run(a, "worktree", "add", "-q", wt, "feat");
    const j = (await gitBranch(a, "refs/heads/feat", { allowed: inside }))!;
    expect(j.checkedOut).toBe(wt);
    expect(j.pull).toBeUndefined();
    expect(j.why?.pull).toContain(wt);
    await expect(gitPull(a, { ref: "refs/heads/feat", local: j.local, tracking: j.upstreamHash, argv: [], allowed: inside })).rejects.toMatchObject({ code: "bad_request" });
    // From the other worktree the same branch is "here".
    expect((await gitBranch(wt, "refs/heads/feat", { allowed: inside }))!.checkedOut).toBe("here");
  });
});

// ---- Review 4: submodules, the shown command, tags, hardening ----
const runF = (cwd: string, ...args: string[]) => run(cwd, "-c", "protocol.file.allow=always", ...args);
const tryRun = (cwd: string, ...args: string[]) => {
  try {
    return run(cwd, ...args);
  } catch (e) {
    return `ERR ${String(e)}`;
  }
};
/** A bare repository `sub.git` outside the roots with one commit, and a clone `s` of it. */
function outsideSub() {
  const out = realpathSync(mkdtempSync(join(tmpdir(), "gbr-out-")));
  run(out, "init", "-q", "--bare", "-b", "main", "sub.git");
  run(out, "clone", "-q", "sub.git", "s");
  const s = join(out, "s");
  commit(s, "s1");
  run(s, "push", "-q", "origin", "main");
  return { out, s, subGit: join(out, "sub.git") };
}
/** `a` has the submodule `sub` (remote outside the roots), and `b` bumped it on the remote: a pull would fetch the submodule from outside. */
function bumpedSubmodule() {
  const o = outsideSub();
  const r = repos();
  runF(r.b, "pull", "-q");
  runF(r.b, "submodule", "add", "-q", o.subGit, "sub");
  run(r.b, "commit", "-q", "-m", "add sub");
  run(r.b, "push", "-q", "origin", "main");
  runF(r.a, "pull", "-q");
  runF(r.a, "submodule", "update", "--init", "-q");
  commit(o.s, "s2");
  run(o.s, "push", "-q", "origin", "main");
  const s2 = sha(o.s);
  runF(join(r.b, "sub"), "pull", "-q", "origin", "main");
  run(r.b, "add", "sub");
  run(r.b, "commit", "-q", "-m", "bump");
  run(r.b, "push", "-q", "origin", "main");
  run(r.a, "fetch", "-q", "--no-recurse-submodules");
  return { ...r, ...o, s2 };
}

describe("remote operations never follow submodules (their remotes are outside the roots check)", () => {
  it("push with push.recurseSubmodules=on-demand does not push into a submodule remote outside the roots", async () => {
    const o = outsideSub();
    const { a, inside } = repos();
    runF(a, "submodule", "add", "-q", o.subGit, "sub");
    run(a, "commit", "-q", "-m", "add sub");
    run(a, "push", "-q", "origin", "main");
    commit(join(a, "sub"), "s2-local");
    const s2 = sha(join(a, "sub"));
    run(join(a, "sub"), "checkout", "-q", "--detach");
    run(a, "add", "sub");
    run(a, "commit", "-q", "-m", "bump sub");
    run(a, "config", "push.recurseSubmodules", "on-demand");
    const i = (await gitBranch(a, MAIN, { allowed: inside }))!;
    await gitPush(a, { ref: MAIN, local: i.local, tracking: i.trackingHash, argv: i.push!, allowed: inside }).catch(() => undefined);
    expect(tryRun(o.subGit, "cat-file", "-t", s2)).toMatch(/^ERR/);
  }, SPAWN_HEAVY);

  it("pull with submodule.recurse=true does not fetch a submodule from a folder outside the roots", async () => {
    const x = bumpedSubmodule();
    run(x.a, "config", "submodule.recurse", "true");
    const i = (await gitBranch(x.a, MAIN, { allowed: x.inside }))!;
    await gitPull(x.a, { ref: MAIN, local: i.local, tracking: i.upstreamHash, argv: i.pull!, allowed: x.inside }).catch(() => undefined);
    expect(tryRun(join(x.a, "sub"), "cat-file", "-t", x.s2)).toMatch(/^ERR/);
  }, SPAWN_HEAVY);

  it("the fetch variant of pull (branch checked out nowhere) does not fetch submodules either", async () => {
    const x = bumpedSubmodule();
    run(x.a, "checkout", "-q", "--detach");
    // Without the switch these settings make `git fetch` follow the submodule.
    run(x.a, "config", "submodule.recurse", "true");
    run(x.a, "config", "fetch.recurseSubmodules", "yes");
    const i = (await gitBranch(x.a, MAIN, { allowed: x.inside }))!;
    expect(i.pull?.[4]).toBe("fetch");
    await gitPull(x.a, { ref: MAIN, local: i.local, tracking: i.upstreamHash, argv: i.pull!, allowed: x.inside }).catch(() => undefined);
    expect(tryRun(join(x.a, "sub"), "cat-file", "-t", x.s2)).toMatch(/^ERR/);
  }, SPAWN_HEAVY);
});

describe("the command run is the command shown", () => {
  it("a changed push remote, --set-upstream or pull variant since the menu opened is refused as stale, nothing runs", async () => {
    const { root, a, inside } = repos();
    run(root, "init", "-q", "--bare", "-b", "main", "fork.git");
    run(a, "remote", "add", "fork", join(root, "fork.git"));
    run(a, "checkout", "-q", "-b", "feat");
    commit(a, "f1");
    const i = (await gitBranch(a, "refs/heads/feat", { allowed: inside }))!;
    const calls = pushes();
    run(a, "config", "remote.pushDefault", "fork");
    const stale = { code: "stale", message: "The command changed since the menu opened" };
    await expect(gitPush(a, { ref: "refs/heads/feat", local: i.local, tracking: i.trackingHash, argv: i.push!, allowed: inside })).rejects.toMatchObject(stale);
    run(a, "config", "--unset", "remote.pushDefault");
    // --set-upstream is dropped once an upstream exists.
    run(a, "config", "branch.feat.remote", "origin");
    run(a, "config", "branch.feat.merge", "refs/heads/feat");
    await expect(gitPush(a, { ref: "refs/heads/feat", local: i.local, tracking: i.trackingHash, argv: i.push!, allowed: inside })).rejects.toMatchObject(stale);
    // A pull shown as `pull` while the branch is no longer checked out here.
    const m = (await gitBranch(a, "refs/heads/feat", { allowed: inside }))!;
    run(a, "checkout", "-q", "main");
    await expect(gitPull(a, { ref: "refs/heads/feat", local: m.local, tracking: m.upstreamHash, argv: m.pull!, allowed: inside })).rejects.toMatchObject(stale);
    expect(calls.filter((c) => c.includes("push") || c.includes("pull") || c.includes("fetch"))).toEqual([]);
  });

  it("a request without the shown command is bad_request", async () => {
    const { a, inside } = repos();
    const i = (await gitBranch(a, MAIN, { allowed: inside }))!;
    // @ts-expect-error argv is required
    await expect(gitPush(a, { ref: MAIN, local: i.local, tracking: i.trackingHash, allowed: inside })).rejects.toMatchObject({ code: "bad_request" });
    // @ts-expect-error argv is required
    await expect(gitPull(a, { ref: MAIN, local: i.local, tracking: i.upstreamHash, argv: "x", allowed: inside })).rejects.toMatchObject({ code: "bad_request" });
  });
});

describe("what a push sends and runs", () => {
  it("push.followTags=true does not send tags the dialog did not show", async () => {
    const { a, bare, inside } = repos();
    commit(a, "c2");
    run(a, "tag", "-a", "-m", "t", "v9");
    run(a, "config", "push.followTags", "true");
    const i = (await gitBranch(a, MAIN, { allowed: inside }))!;
    await gitPush(a, { ref: MAIN, local: i.local, tracking: i.trackingHash, argv: i.push!, allowed: inside });
    expect(sha(bare, "main")).toBe(sha(a));
    expect(tryRun(bare, "rev-parse", "--verify", "-q", "refs/tags/v9")).toMatch(/^ERR/);
  });
});
});

describe("git-checkout", () => {
vi.setConfig({ testTimeout: process.platform === "win32" ? 120_000 : 60_000 });
const run = (cwd: string, ...args: string[]) => {
  const env = { ...process.env };
  delete env.GIT_DIR;
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.editor=true", ...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
};
const tryRun = (cwd: string, ...args: string[]) => {
  try {
    run(cwd, ...args);
  } catch {
    // a conflict exits 1: expected
  }
};
const put = (dir: string, f: string, text: string) => writeFileSync(join(dir, f), text);
/** main (a.txt "base" then "main"), branch `other` (a.txt "other", b.txt), bare origin with `feat`. */
function repo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gco-")));
  const dir = join(root, "r");
  const origin = join(root, "origin.git");
  mkdirSync(dir);
  run(dir, "init", "-q", "-b", "main");
  put(dir, "a.txt", "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\n");
  run(dir, "add", "-A");
  run(dir, "commit", "-q", "-m", "init");
  const first = run(dir, "rev-parse", "HEAD");
  run(dir, "checkout", "-q", "-b", "other");
  put(dir, "a.txt", "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nother\n");
  put(dir, "b.txt", "b\n");
  run(dir, "add", "-A");
  run(dir, "commit", "-q", "-m", "other");
  run(dir, "checkout", "-q", "main");
  put(dir, "a.txt", "main\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\n");
  run(dir, "commit", "-q", "-am", "main");
  run(root, "init", "-q", "--bare", origin);
  run(dir, "remote", "add", "origin", origin);
  run(dir, "branch", "feat", "other");
  run(dir, "push", "-q", "origin", "feat");
  run(dir, "branch", "-q", "-D", "feat");
  run(dir, "fetch", "-q", "origin");
  const seen: { path: string; reason: HistoryReason; text: string }[] = [];
  return { root, dir, first, o: { allowed: (p: string) => p.startsWith(root), snapshot: (p: string, reason: HistoryReason, c?: string) => void seen.push({ path: p, reason, text: c ?? readFileSync(p, "utf8") }) }, seen };
}
const head = (dir: string) => run(dir, "rev-parse", "HEAD");
const cur = (dir: string) => run(dir, "symbolic-ref", "HEAD");
const code = (p: Promise<unknown>) => p.then(() => "ok", (e: { code?: string }) => e.code);

describe("gitBranchCreate", () => {
  it("creates at HEAD without checkout; refuses a bad name, a bad commit and an existing name; creates at an older commit with checkout", async () => {
    const r = repo();
    const w = await gitBranchCreate(r.dir, { ...r.o, name: "x" });
    expect(w?.refs).toBeTruthy();
    expect(run(r.dir, "rev-parse", "x")).toBe(head(r.dir));
    expect(cur(r.dir)).toBe("refs/heads/main");
    for (const name of ["-x", "a..b", "", "a b", "x\0y", 5]) expect(await code(gitBranchCreate(r.dir, { ...r.o, name: name as string }))).toBe("bad_request");
    expect(await code(gitBranchCreate(r.dir, { ...r.o, name: "x", at: "main" }))).toBe("bad_request");
    expect(await code(gitBranchCreate(r.dir, { ...r.o, name: "x", smart: "yes" as unknown as boolean }))).toBe("bad_request");
    expect(await code(gitBranchCreate(r.dir, { ...r.o, name: "other" }))).toBe("git_failed");
    await gitBranchCreate(r.dir, { ...r.o, name: "y", at: r.first, checkout: true });
    expect(cur(r.dir)).toBe("refs/heads/y");
    expect(head(r.dir)).toBe(r.first);
  });
  it("with checkout and a conflicting local change: local_changes, no branch", async () => {
    const r = repo();
    put(r.dir, "a.txt", "mine\n");
    expect(await code(gitBranchCreate(r.dir, { ...r.o, name: "x", at: run(r.dir, "rev-parse", "other"), checkout: true }))).toBe("local_changes");
    expect(tryRevParse(r.dir, "x")).toBe(false);
    expect(cur(r.dir)).toBe("refs/heads/main");
  });
});
const tryRevParse = (dir: string, ref: string) => {
  try {
    run(dir, "rev-parse", "--verify", "-q", ref);
    return true;
  } catch {
    return false;
  }
};

describe("gitCheckout", () => {
  it("checks out a remote branch as a new tracking local branch; refuses origin/HEAD, a missing ref, a tag, a bad ref", async () => {
    const r = repo();
    await gitCheckout(r.dir, { ...r.o, ref: "refs/remotes/origin/feat" });
    expect(cur(r.dir)).toBe("refs/heads/feat");
    expect(run(r.dir, "rev-parse", "--abbrev-ref", "feat@{upstream}")).toBe("origin/feat");
    run(r.dir, "remote", "set-head", "origin", "feat");
    expect(await code(gitCheckout(r.dir, { ...r.o, ref: "refs/remotes/origin/HEAD" }))).toBe("bad_request");
    expect(await code(gitCheckout(r.dir, { ...r.o, ref: "refs/remotes/origin/nope" }))).toBe("bad_request");
    expect(await code(gitCheckout(r.dir, { ...r.o, ref: "refs/tags/v1" }))).toBe("bad_request");
    expect(await code(gitCheckout(r.dir, { ...r.o, ref: "-x" }))).toBe("bad_request");
    expect(await code(gitCheckout(r.dir, { ...r.o, ref: "refs/heads/other", smart: 1 as unknown as boolean }))).toBe("bad_request");
  });
  it("a conflicting tracked change: local_changes, nothing moves; an untracked file too: smart switch fails and the stash is popped back; an untracked file alone: git_failed, not local_changes", async () => {
    const r = repo();
    put(r.dir, "a.txt", "mine\n");
    const before = head(r.dir);
    expect(await code(gitCheckout(r.dir, { ...r.o, ref: "refs/heads/other" }))).toBe("local_changes");
    expect(head(r.dir)).toBe(before);
    expect(readFileSync(join(r.dir, "a.txt"), "utf8")).toBe("mine\n");
    put(r.dir, "b.txt", "untracked\n");
    expect(await code(gitCheckout(r.dir, { ...r.o, ref: "refs/heads/other", smart: true })), "tracked and untracked").toBe("git_failed");
    expect(head(r.dir)).toBe(before);
    expect(readFileSync(join(r.dir, "a.txt"), "utf8")).toBe("mine\n");
    expect(run(r.dir, "stash", "list"), "after tracked and untracked").toBe("");
    run(r.dir, "checkout", "--", "a.txt");
    expect(await code(gitCheckout(r.dir, { ...r.o, ref: "refs/heads/other", smart: true })), "untracked only").toBe("git_failed");
    expect(run(r.dir, "stash", "list"), "after untracked only").toBe("");
  });
  it("smart: stashes, switches, applies; stash list empty", async () => {
    const r = repo();
    // other changes a.txt "base"->"other"; a local edit that merges cleanly onto it
    run(r.dir, "checkout", "-q", "-b", "base", r.first);
    put(r.dir, "a.txt", "mine\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\n");
    expect(await code(gitCheckout(r.dir, { ...r.o, ref: "refs/heads/other" }))).toBe("local_changes");
    const w = await gitCheckout(r.dir, { ...r.o, ref: "refs/heads/other", smart: true });
    expect(w?.operation).toBeUndefined();
    expect(cur(r.dir)).toBe("refs/heads/other");
    expect(readFileSync(join(r.dir, "a.txt"), "utf8")).toContain("mine");
    expect(run(r.dir, "stash", "list")).toBe("");
  });
  it("smart snapshots the dirty tracked files before the stash with reason checkout; a plain checkout switches and snapshots nothing; a pop conflict: operation conflict, stash kept", async () => {
    const r = repo();
    await gitCheckout(r.dir, { ...r.o, ref: "refs/heads/other" });
    expect(cur(r.dir)).toBe("refs/heads/other");
    await gitCheckout(r.dir, { ...r.o, ref: "refs/heads/main" });
    expect(r.seen).toEqual([]);
    put(r.dir, "a.txt", "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nmine\n");
    const w = await gitCheckout(r.dir, { ...r.o, ref: "refs/heads/other", smart: true });
    expect(r.seen).toEqual([{ path: join(r.dir, "a.txt"), reason: "checkout", text: "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nmine\n" }]);
    expect(cur(r.dir)).toBe("refs/heads/other");
    expect(w?.operation).toEqual({ kind: "conflict", conflicted: ["a.txt"] });
    expect(run(r.dir, "stash", "list").split("\n")).toHaveLength(1);
  });
  it("a branch checked out in another work tree: git_failed naming it", async () => {
    const r = repo();
    const wt = join(r.root, "wt");
    run(r.dir, "worktree", "add", "-q", wt, "other");
    const e = await gitCheckout(r.dir, { ...r.o, ref: "refs/heads/other" }).catch((x: Error & { code: string }) => x);
    expect((e as { code: string }).code).toBe("git_failed");
    expect((e as Error).message).toContain("wt");
  });
  it("is refused during a merge; outside the roots it fails", async () => {
    const r = repo();
    put(r.dir, "a.txt", "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nmain9\n");
    run(r.dir, "commit", "-q", "-am", "m9");
    tryRun(r.dir, "merge", "other");
    expect(await code(gitCheckout(r.dir, { ...r.o, ref: "refs/heads/other" }))).toBe("bad_request");
    expect(await code(gitBranchCreate(r.dir, { ...r.o, name: "x" }))).toBe("bad_request");
    expect(await code(gitCheckout(r.dir, { allowed: () => false, snapshot: () => {}, ref: "refs/heads/other" }))).toBe("cwd_not_allowed");
  });
});
});

describe("git-created-branch", () => {
afterEach(() => setGitRunner(undefined));
/** Fails the first `n` `config` writes of a key with git's lock message. */
const lockConfig = (n: number) => {
  let left = n;
  setGitRunner((o) => {
    if (left > 0 && o.args.includes("config") && o.args.some((a) => a.endsWith(".claudeUiCreated"))) {
      left--;
      return Promise.reject(Object.assign(new Error("Command failed"), { stderr: "error: could not lock config file .git/config: File exists", code: 255, killed: false }));
    }
    return threadRunner(o);
  });
};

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
const plain = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "wtcb-")));
  run(dir, "init", "-q", "-b", "main", "r");
  const main = join(dir, "r");
  commit(main, "a.txt");
  return { main, opts: { allowed: () => true, claudeDir: realpathSync(mkdtempSync(join(tmpdir(), "wtcb-c-"))) } };
};
const marked = (main: string, branch: string) => out(main, "config", "--type=bool", "--get", `branch.${branch}.claudeUiCreated`) === "true";
const has = (main: string, branch: string) => out(main, "rev-parse", "--verify", "-q", `refs/heads/${branch}`) !== "";

describe("Created branch marker", () => {
  it("marks the branch of every create: a generated name and an explicit branch", async () => {
    const { main, opts } = plain();
    const gen = await createWorktree(main, opts);
    const named = await createWorktree(main, { ...opts, name: "feat-1", branch: "feat-1" });
    expect(marked(main, gen.branch)).toBe(true);
    expect(marked(main, named.branch)).toBe(true);
    expect(marked(main, "main")).toBe(false);
  });

  it("remove deletes a marked branch even with commits no other branch holds; a branch made outside claude-ui stays", async () => {
    const { main, opts } = plain();
    const r = await createWorktree(main, { ...opts, name: "fix", branch: "fix" });
    commit(r.path, "f.txt");
    await removeWorktree(main, r.path, () => true);
    expect(has(main, "fix")).toBe(false);
    // Its config section went with it.
    expect(out(main, "config", "--get-regexp", "^branch\\.fix\\.")).toBe("");
    const keep = join(main, ".claude", "worktrees", "keep");
    run(main, "worktree", "add", "-q", "-b", "keep", keep);
    await removeWorktree(main, keep, () => true);
    expect(has(main, "keep")).toBe(true);
  });

  it("status counts the commits of a marked branch (what removal loses) and does not call it merged", async () => {
    const { main, opts } = plain();
    const r = await createWorktree(main, { ...opts, name: "w", branch: "w" });
    commit(r.path, "1.txt");
    commit(r.path, "2.txt");
    expect(await worktreeStatus(main, r.path, () => true)).toMatchObject({ commits: 2, branchMerged: false, branch: "w", createdBranch: true });
    const keep = join(main, ".claude", "worktrees", "keep");
    run(main, "worktree", "add", "-q", "-b", "keep", keep);
    expect((await worktreeStatus(main, keep, () => true)).createdBranch).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("a held config.lock: retried; still held, the create succeeds without the marker and warns", async () => {
    const { main, opts } = plain();
    const lock = join(main, ".git", "config.lock");
    writeFileSync(lock, "");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const r = await createWorktree(main, { ...opts, name: "held", branch: "held" });
      expect(has(main, r.branch)).toBe(true);
      expect(marked(main, "held")).toBe(false);
      expect(warn.mock.calls.some((c) => String(c[0]).includes("claudeUiCreated"))).toBe(true);
      // Released during the retries: marked.
      setTimeout(() => rmSync(lock, { force: true }), 120);
      writeFileSync(lock, "");
      await createWorktree(main, { ...opts, name: "later", branch: "later" });
      expect(marked(main, "later")).toBe(true);
    } finally {
      warn.mockRestore();
      rmSync(lock, { force: true });
    }
  });

  it("marker write retries a held config.lock and succeeds", async () => {
    const { main, opts } = plain();
    lockConfig(2);
    await createWorktree(main, { ...opts, name: "retry", branch: "retry" });
    expect(marked(main, "retry")).toBe(true);
  });

  it("marker write failing 5 times: create succeeds, warning logged, the branch is kept on remove", async () => {
    const { main, opts } = plain();
    lockConfig(5);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const r = await createWorktree(main, { ...opts, name: "nomark", branch: "nomark" });
      expect(warn).toHaveBeenCalled();
      setGitRunner(undefined);
      await removeWorktree(main, r.path, () => true);
      expect(has(main, "nomark")).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it("rollback when onCreated throws on a remote checkout deletes the new tracking branch and the worktree, keeps the remote ref", async () => {
    const { main, opts } = plain();
    const o = join(realpathSync(mkdtempSync(join(tmpdir(), "wtcb-o-"))), "o.git");
    run(main, "init", "-q", "--bare", "-b", "main", o);
    run(main, "remote", "add", "origin", o);
    run(main, "push", "-q", "origin", "main");
    run(main, "branch", "x");
    run(main, "push", "-q", "origin", "x");
    run(main, "branch", "-D", "x");
    run(main, "fetch", "-q", "origin");
    await expect(
      createWorktree(main, {
        ...opts,
        checkout: "refs/remotes/origin/x",
        onCreated: () => {
          throw new Error("boom");
        },
      }),
    ).rejects.toThrow("boom");
    expect(has(main, "x")).toBe(false);
    expect(out(main, "rev-parse", "--verify", "-q", "refs/remotes/origin/x")).not.toBe("");
    expect(out(main, "worktree", "list", "--porcelain").includes("worktrees")).toBe(false);
  });

  it("a worktree-* branch checked out through the Branch tab is marked false and survives removal", async () => {
    const { main, opts } = plain();
    run(main, "branch", "worktree-mine");
    const r = await createWorktree(main, { ...opts, checkout: "refs/heads/worktree-mine" });
    expect(out(main, "config", "--type=bool", "--get", "branch.worktree-mine.claudeUiCreated")).toBe("false");
    await removeWorktree(main, r.path, () => true);
    expect(has(main, "worktree-mine")).toBe(true);
    // A legacy worktree-* branch without a mark is still deleted.
    run(main, "worktree", "add", "-q", "-b", "worktree-old", join(main, ".claude", "worktrees", "old"));
    await removeWorktree(main, join(main, ".claude", "worktrees", "old"), () => true);
    expect(has(main, "worktree-old")).toBe(false);
  });

  it("a worktree-* checkout whose false mark cannot be written is undone: no worktree, the branch stays", async () => {
    const { main, opts } = plain();
    run(main, "branch", "worktree-mine");
    lockConfig(5);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(createWorktree(main, { ...opts, checkout: "refs/heads/worktree-mine" })).rejects.toMatchObject({ code: "git_failed" });
    } finally {
      warn.mockRestore();
    }
    setGitRunner(undefined);
    expect(has(main, "worktree-mine")).toBe(true);
    expect(out(main, "worktree", "list", "--porcelain")).not.toContain("worktrees");
  });
});
});
