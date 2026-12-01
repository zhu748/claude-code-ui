import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, chmodSync, lstatSync, readdirSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { HistoryReason } from "@claude-ui/protocol";
import { gitLog } from "../src/git.ts";
import { gitStash, gitStashList, gitStashPush, gitRollback, gitRollbackHunk, gitRollbackPreview, revertHunk } from "../src/git-write.ts";

vi.setConfig({ testTimeout: process.platform === "win32" ? 120_000 : 60_000 });
const run = (cwd: string, ...args: string[]) => {
  const env = { ...process.env };
  delete env.GIT_DIR;
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.editor=true", ...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
};
const put = (dir: string, f: string, text: string) => writeFileSync(join(dir, f), text);
const read = (dir: string, f: string) => readFileSync(join(dir, f), "utf8");
/** main: a.txt "base". */
function repo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gst-")));
  const dir = join(root, "r");
  mkdirSync(dir);
  run(dir, "init", "-q", "-b", "main");
  put(dir, "a.txt", "base\n");
  run(dir, "add", "-A");
  run(dir, "commit", "-q", "-m", "init");
  const seen: { path: string; reason: HistoryReason; text: string }[] = [];
  return { root, dir, o: { allowed: (p: string) => p.startsWith(root), snapshot: (p: string, reason: HistoryReason, c?: string) => void seen.push({ path: p, reason, text: c ?? readFileSync(p, "utf8") }) }, seen };
}
type R = ReturnType<typeof repo>;
const count = (r: R) => run(r.dir, "stash", "list").split("\n").filter(Boolean).length;
/** Two entries: stash@{1} has "one", stash@{0} has "two". */
async function two(r: R) {
  put(r.dir, "a.txt", "one\n");
  await gitStashPush(r.dir, { ...r.o, message: "first" });
  put(r.dir, "a.txt", "two\n");
  await gitStashPush(r.dir, { ...r.o, message: "second" });
  return (await gitStashList(r.dir, r.o))!;
}
const entry = (e: { index: number; hash: string }) => ({ index: e.index, hash: e.hash });

describe("gitStashPush", () => {
  it("stashes a tracked change with a message and leaves a clean work tree", async () => {
    const r = repo();
    put(r.dir, "a.txt", "edit\n");
    const w = await gitStashPush(r.dir, { ...r.o, message: "  wip  " });
    expect(w?.refs).toBeTruthy();
    expect(run(r.dir, "stash", "list")).toMatch(/^stash@\{0\}: On main: wip$/);
    expect(run(r.dir, "status", "--porcelain")).toBe("");
  });
  it("takes untracked files only with includeUntracked", async () => {
    const r = repo();
    put(r.dir, "a.txt", "edit\n");
    put(r.dir, "u.txt", "u\n");
    await gitStashPush(r.dir, r.o);
    expect(existsSync(join(r.dir, "u.txt"))).toBe(true);
    put(r.dir, "a.txt", "edit2\n");
    await gitStashPush(r.dir, { ...r.o, includeUntracked: true });
    expect(existsSync(join(r.dir, "u.txt"))).toBe(false);
    const [top] = (await gitStashList(r.dir, r.o))!;
    await gitStash(r.dir, "pop", { ...r.o, ...entry(top) });
    expect(read(r.dir, "u.txt")).toBe("u\n");
  });
  it("refuses nothing to save and bad arguments", async () => {
    const r = repo();
    await expect(gitStashPush(r.dir, r.o)).rejects.toMatchObject({ code: "bad_request", message: "No local changes to save" });
    expect(count(r)).toBe(0);
    for (const message of ["a\0b", 5, "x".repeat(4097)]) await expect(gitStashPush(r.dir, { ...r.o, message }), String(message).slice(0, 5)).rejects.toMatchObject({ code: "bad_request" });
    await expect(gitStashPush(r.dir, { ...r.o, includeUntracked: "yes" })).rejects.toMatchObject({ code: "bad_request" });
  });
  it("takes a message that starts with a dash as the message", async () => {
    const r = repo();
    put(r.dir, "a.txt", "edit\n");
    await gitStashPush(r.dir, { ...r.o, message: "--keep-index" });
    expect(run(r.dir, "stash", "list")).toMatch(/On main: --keep-index$/);
  });
});

describe("gitStashList", () => {
  it("lists more than 100 entries whole (output over 8000 chars)", async () => {
    const r = repo();
    // One stash commit and 150 reflog lines written straight into the stash reflog: 150 x (stash create + stash store) is 300 git processes, minutes on Windows.
    put(r.dir, "a.txt", "edit\n");
    const sha = run(r.dir, "stash", "create");
    const lines = Array.from({ length: 150 }, (_, i) => `${sha} ${sha} t <t@t> 1700000000 +0000\tentry number ${i} with a long enough message to fill the output\n`);
    mkdirSync(join(r.dir, ".git", "logs", "refs"), { recursive: true });
    writeFileSync(join(r.dir, ".git", "logs", "refs", "stash"), lines.join(""));
    writeFileSync(join(r.dir, ".git", "refs", "stash"), `${sha}\n`);
    const list = (await gitStashList(r.dir, r.o))!;
    expect(list).toHaveLength(150);
    expect(list[0].hash).toBe(run(r.dir, "rev-parse", "stash@{0}"));
    expect(list.every((s) => Number.isFinite(s.time))).toBe(true);
  });
  it("is empty without entries and null outside a work tree", async () => {
    const r = repo();
    expect(await gitStashList(r.dir, r.o)).toEqual([]);
    const plain = realpathSync(mkdtempSync(join(tmpdir(), "gst-plain-")));
    expect(await gitStashList(plain, { allowed: () => true })).toBeNull();
  });
});

describe("gitStash", () => {
  it("list is newest first with index, hash, message and time; apply keeps the entries, pop removes one, drop removes one without touching the work tree", async () => {
    const r = repo();
    const list = await two(r);
    expect(list.map((s) => s.index)).toEqual([0, 1]);
    expect(list[0].hash).toBe(run(r.dir, "rev-parse", "stash@{0}"));
    expect(list[1].hash).toBe(run(r.dir, "rev-parse", "stash@{1}"));
    expect(list.map((s) => s.message)).toEqual(["On main: second", "On main: first"]);
    expect(list[0].time).toBeGreaterThan(1_600_000_000);
    const [s0, s1] = list;
    await gitStash(r.dir, "apply", { ...r.o, ...entry(s1) });
    expect(read(r.dir, "a.txt")).toBe("one\n");
    expect(count(r)).toBe(2);
    run(r.dir, "checkout", "--", "a.txt");
    await gitStash(r.dir, "pop", { ...r.o, ...entry(s0) });
    expect(read(r.dir, "a.txt")).toBe("two\n");
    expect(count(r)).toBe(1);
    const [left] = (await gitStashList(r.dir, r.o))!;
    await gitStash(r.dir, "drop", { ...r.o, ...entry(left) });
    expect(count(r)).toBe(0);
    expect(read(r.dir, "a.txt")).toBe("two\n");
  });
  it("drop snapshots the stashed tracked and untracked contents with reason stash-drop; apply and pop snapshot nothing", async () => {
    const r = repo();
    put(r.dir, "a.txt", "stashed a\n");
    put(r.dir, "u.txt", "stashed u\n");
    await gitStashPush(r.dir, { ...r.o, includeUntracked: true });
    const [s] = (await gitStashList(r.dir, r.o))!;
    await gitStash(r.dir, "apply", { ...r.o, ...entry(s) });
    run(r.dir, "checkout", "--", "a.txt");
    rmSync(join(r.dir, "u.txt"));
    await gitStash(r.dir, "apply", { ...r.o, ...entry(s) });
    expect(r.seen).toEqual([]);
    put(r.dir, "a.txt", "live\n");
    await gitStash(r.dir, "drop", { ...r.o, ...entry(s) });
    expect(r.seen.map((x) => ({ ...x, path: x.path.slice(r.dir.length + 1) })).sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: "a.txt", reason: "stash-drop", text: "stashed a\n" },
      { path: "u.txt", reason: "stash-drop", text: "stashed u\n" },
    ]);
  });
  it("drop skips a stashed blob over the history limit", async () => {
    const r = repo();
    put(r.dir, "a.txt", "x".repeat(300 * 1024));
    await gitStashPush(r.dir, r.o);
    await gitStash(r.dir, "drop", { ...r.o, ...entry((await gitStashList(r.dir, r.o))![0]!) });
    expect(r.seen).toEqual([]);
  });
  it("is stale when the hash is not the entry at the index, and refuses bad arguments", async () => {
    const r = repo();
    const [s0, s1] = await two(r);
    await expect(gitStash(r.dir, "drop", { ...r.o, index: 0, hash: s1.hash })).rejects.toMatchObject({ code: "stale" });
    await expect(gitStash(r.dir, "pop", { ...r.o, index: 5, hash: s0.hash })).rejects.toMatchObject({ code: "stale" });
    expect(count(r)).toBe(2);
    for (const a of [{ index: -1, hash: s0.hash }, { index: 1.5, hash: s0.hash }, { index: 0, hash: "nope" }, { index: "0", hash: s0.hash }]) await expect(gitStash(r.dir, "drop", { ...r.o, ...a })).rejects.toMatchObject({ code: "bad_request" });
    expect(count(r)).toBe(2);
  });
  it("stops on a conflict with an operation and keeps the entry (pop and apply)", async () => {
    for (const verb of ["pop", "apply"] as const) {
      const r = repo();
      put(r.dir, "a.txt", "stashed\n");
      await gitStashPush(r.dir, r.o);
      put(r.dir, "a.txt", "committed\n");
      run(r.dir, "commit", "-q", "-am", "other");
      const [s] = (await gitStashList(r.dir, r.o))!;
      const w = await gitStash(r.dir, verb, { ...r.o, ...entry(s) });
      expect(w?.operation, verb).toEqual({ kind: "conflict", conflicted: ["a.txt"] });
      expect(count(r), verb).toBe(1);
    }
  });
  it("fails with git's text, no operation, when apply would overwrite a dirty file", async () => {
    const r = repo();
    put(r.dir, "a.txt", "stashed\n");
    await gitStashPush(r.dir, r.o);
    const [s] = (await gitStashList(r.dir, r.o))!;
    put(r.dir, "a.txt", "dirty\n");
    await expect(gitStash(r.dir, "apply", { ...r.o, ...entry(s) })).rejects.toMatchObject({ code: "git_failed", message: expect.stringMatching(/overwritten/) });
    expect(count(r)).toBe(1);
  });
  it("refuses push, apply and pop during an unfinished operation, and drop works", async () => {
    const r = repo();
    put(r.dir, "a.txt", "stashed\n");
    await gitStashPush(r.dir, r.o);
    const [s] = (await gitStashList(r.dir, r.o))!;
    run(r.dir, "checkout", "-q", "-b", "other");
    put(r.dir, "a.txt", "other\n");
    run(r.dir, "commit", "-q", "-am", "other");
    run(r.dir, "checkout", "-q", "main");
    put(r.dir, "a.txt", "main\n");
    run(r.dir, "commit", "-q", "-am", "main");
    try {
      run(r.dir, "merge", "other");
    } catch {
      // a conflict exits 1: expected
    }
    await expect(gitStashPush(r.dir, r.o)).rejects.toMatchObject({ code: "bad_request", message: "Resolve the conflicts first" });
    for (const verb of ["apply", "pop"] as const) await expect(gitStash(r.dir, verb, { ...r.o, ...entry(s) })).rejects.toMatchObject({ code: "bad_request", message: "Resolve the conflicts first" });
    run(r.dir, "add", "a.txt");
    await expect(gitStash(r.dir, "pop", { ...r.o, ...entry(s) })).rejects.toMatchObject({ message: "Finish or abort the merge first" });
    await gitStash(r.dir, "drop", { ...r.o, ...entry(s) });
    expect(count(r)).toBe(0);
  });
});

describe("gitLog", () => {
  it("does not draw the stash commits", async () => {
    const r = repo();
    put(r.dir, "a.txt", "edit\n");
    await gitStashPush(r.dir, r.o);
    const log = await gitLog(r.dir, { allowed: r.o.allowed });
    expect(log?.commits.map((c) => c.subject)).toEqual(["init"]);
  });
});

describe("git-rollback", () => {
if (process.platform === "win32") vi.setConfig({ testTimeout: 120_000 });
const posix = process.platform !== "win32";
const run = (cwd: string, ...args: string[]) => {
  const env = { ...process.env };
  delete env.GIT_DIR;
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trimEnd();
};
const put = (dir: string, f: string, text: string) => writeFileSync(join(dir, f), text);
const get = (dir: string, f: string) => readFileSync(join(dir, f), "utf8");
/** A repository with a.txt, b.txt, c.txt, d.txt committed. */
function repo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gwrb-")));
  const dir = join(root, "r");
  mkdirSync(dir);
  run(dir, "init", "-q", "-b", "main");
  for (const f of ["a", "b", "c", "d"]) put(dir, `${f}.txt`, `${f}0\n`);
  run(dir, "add", "-A");
  run(dir, "commit", "-q", "-m", "init");
  const seen: { path: string; text: string }[] = [];
  const o = { allowed: (p: string) => p.startsWith(root), snapshot: (p: string) => seen.push({ path: p, text: readFileSync(p, "utf8") }) };
  return { root, dir, o, seen };
}
const roll = async (dir: string, o: ReturnType<typeof repo>["o"], paths: string[], extra: { deleteAdded?: boolean } = {}) => {
  const p = await gitRollbackPreview(dir, { paths, ...o });
  return gitRollback(dir, { paths, token: p!.token, ...extra, ...o });
};

describe("gitRollback", () => {
  it("restores HEAD in the work tree and the index of a file with staged and unstaged edits; lists a path once when deleted in the index and present as an untracked copy; deleteAdded on an added file already deleted from the work tree unstages it", async () => {
    const { dir, o, seen } = repo();
    {
      put(dir, "a.txt", "a1\n");
      run(dir, "add", "a.txt");
      put(dir, "a.txt", "a2\n");
      await roll(dir, o, ["a.txt"]);
      expect(get(dir, "a.txt")).toBe("a0\n");
      expect(run(dir, "status", "--porcelain")).toBe("");
      expect(seen.map((s) => s.text)).toEqual(["a2\n"]);
    }
    {
      run(dir, "rm", "-q", "--cached", "a.txt");
      put(dir, "a.txt", "changed\n");
      const p = await gitRollbackPreview(dir, { paths: ["a.txt"], ...o });
      expect(p?.files).toEqual([{ path: "a.txt", kind: "D" }]);
      await roll(dir, o, ["a.txt"]);
      expect(get(dir, "a.txt")).toBe("a0\n");
      expect(run(dir, "status", "--porcelain")).toBe("");
    }
    {
      put(dir, "n.txt", "n\n");
      run(dir, "add", "n.txt");
      rmSync(join(dir, "n.txt"));
      await roll(dir, o, ["n.txt"], { deleteAdded: true });
      expect(run(dir, "status", "--porcelain")).toBe("");
    }
  });


  it("moves a rename back: the old path is restored, the new path is gone; restores a deleted file (work tree and `git rm`) and leaves other changes alone", async () => {
    const { dir, o, seen } = repo();
    {
      run(dir, "mv", "a.txt", "a2.txt");
      put(dir, "a2.txt", "edited\n");
      const p = await gitRollbackPreview(dir, { paths: ["a.txt", "a2.txt"], ...o });
      expect(p?.files).toEqual([{ path: "a2.txt", kind: "R", oldPath: "a.txt" }]);
      await roll(dir, o, ["a.txt", "a2.txt"]);
      expect(existsSync(join(dir, "a2.txt"))).toBe(false);
      expect(get(dir, "a.txt")).toBe("a0\n");
      expect(run(dir, "status", "--porcelain")).toBe("");
      expect(seen.map((s) => s.text)).toEqual(["edited\n"]);
    }
    {
      rmSync(join(dir, "b.txt"));
      run(dir, "rm", "-q", "c.txt");
      put(dir, "d.txt", "d1\n");
      put(dir, "a.txt", "a1\n");
      run(dir, "add", "a.txt");
      await roll(dir, o, ["b.txt", "c.txt"]);
      expect(run(dir, "status", "--porcelain")).toBe("M  a.txt\n M d.txt");
    }
  });

  it("keeps added files as untracked files, deletes them with deleteAdded", async () => {
    const { dir, o, seen } = repo();
    put(dir, "n1.txt", "n1\n");
    put(dir, "n2.txt", "n2\n");
    run(dir, "add", "n2.txt");
    const p = await gitRollbackPreview(dir, { paths: ["n1.txt", "n2.txt"], ...o });
    expect(p?.files.map((f) => f.kind)).toEqual(["A", "A"]);
    await roll(dir, o, ["n1.txt", "n2.txt"]);
    expect(run(dir, "status", "--porcelain")).toBe("?? n1.txt\n?? n2.txt");
    expect(seen).toEqual([]);
    await roll(dir, o, ["n1.txt", "n2.txt"], { deleteAdded: true });
    expect(existsSync(join(dir, "n1.txt")) || existsSync(join(dir, "n2.txt"))).toBe(false);
    expect(run(dir, "status", "--porcelain")).toBe("");
    expect(seen.map((s) => s.text).sort()).toEqual(["n1\n", "n2\n"]);
  });



  it("refuses with stale when a listed file or HEAD changed after the preview; nothing changes", async () => {
    const { dir, o } = repo();
    put(dir, "a.txt", "a1\n");
    const p = await gitRollbackPreview(dir, { paths: ["a.txt"], ...o });
    put(dir, "a.txt", "a2 longer\n");
    await expect(gitRollback(dir, { paths: ["a.txt"], token: p!.token, ...o })).rejects.toMatchObject({ code: "stale" });
    expect(get(dir, "a.txt")).toBe("a2 longer\n");
    const q = await gitRollbackPreview(dir, { paths: ["a.txt"], ...o });
    run(dir, "commit", "-q", "-am", "next");
    put(dir, "a.txt", "a3\n");
    await expect(gitRollback(dir, { paths: ["a.txt"], token: q!.token, ...o })).rejects.toMatchObject({ code: "stale" });
    expect(get(dir, "a.txt")).toBe("a3\n");
  });

  it("refuses a path with unmerged entries, and an unborn HEAD", async () => {
    const { dir, o } = repo();
    run(dir, "checkout", "-q", "-b", "x");
    put(dir, "a.txt", "x\n");
    run(dir, "commit", "-q", "-am", "x");
    run(dir, "checkout", "-q", "main");
    put(dir, "a.txt", "m\n");
    run(dir, "commit", "-q", "-am", "m");
    try { run(dir, "merge", "x"); } catch { /* conflict */ }
    await expect(gitRollbackPreview(dir, { paths: ["a.txt"], ...o })).rejects.toThrow("Resolve the conflict first");
    await expect(gitRollbackHunk(dir, { path: "a.txt", hunk: { newStart: 1, lines: ["-m", "+<<<"] }, maxBytes: 1e6, ...o })).rejects.toThrow("Resolve the conflict first");
    // another path still rolls back while the merge runs
    put(dir, "b.txt", "b1\n");
    await roll(dir, o, ["b.txt"]);
    expect(get(dir, "b.txt")).toBe("b0\n");
    const root = realpathSync(mkdtempSync(join(tmpdir(), "gwrb-")));
    run(root, "init", "-q");
    put(root, "u.txt", "u\n");
    await expect(gitRollbackPreview(root, { paths: ["u.txt"], allowed: () => true, snapshot: () => {} })).rejects.toThrow("No commit to roll back to");
  });

  it("refuses paths and directories outside the allowed roots, and bad arguments", async () => {
    const { dir, root, o } = repo();
    await expect(gitRollbackPreview(dir, { paths: ["../x"], ...o })).rejects.toMatchObject({ code: "bad_request" });
    await expect(gitRollbackPreview(dir, { paths: [], ...o })).rejects.toMatchObject({ code: "bad_request" });
    await expect(gitRollback(dir, { paths: ["a.txt"], token: 1, ...o })).rejects.toMatchObject({ code: "bad_request" });
    await expect(gitRollback(dir, { paths: ["a.txt"], token: "x", deleteAdded: "yes", ...o })).rejects.toMatchObject({ code: "bad_request" });
    await expect(gitRollbackPreview(dir, { paths: ["a.txt"], allowed: (p) => !p.startsWith(root), snapshot: () => {} })).rejects.toBeTruthy();
  });

  it("acts in a nested repository named by cwd", async () => {
    const { dir, o } = repo();
    const sub = join(dir, "sub");
    mkdirSync(sub);
    run(sub, "init", "-q", "-b", "main");
    put(sub, "s.txt", "s0\n");
    run(sub, "add", "-A");
    run(sub, "commit", "-q", "-m", "s");
    put(sub, "s.txt", "s1\n");
    await roll(sub, o, ["s.txt"]);
    expect(get(sub, "s.txt")).toBe("s0\n");
  });
});

const hunkOf = (...lines: string[]) => lines;
describe("revertHunk", () => {
  const text = "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n";
  it("undoes a modification, an addition and a deletion", () => {
    expect(revertHunk("l1\nX\nl3\n", { newStart: 1, lines: hunkOf(" l1", "-l2", "+X", " l3") })).toBe("l1\nl2\nl3\n");
    expect(revertHunk("l1\nnew\nl2\n", { newStart: 2, lines: hunkOf("+new") })).toBe("l1\nl2\n");
    expect(revertHunk("l1\nl3\n", { newStart: 1, lines: hunkOf(" l1", "-l2", " l3") })).toBe("l1\nl2\nl3\n");
    expect(revertHunk("l1\nl3\n", { newStart: 1, lines: hunkOf("-l2") })).toBe("l1\nl2\nl3\n"); // pure deletion names the line before
    expect(revertHunk("l1\nl3\n", { newStart: 0, lines: hunkOf("-l0") })).toBe("l0\nl1\nl3\n");
    expect(revertHunk("a\n", { newStart: 1, lines: hunkOf("+a") })).toBe("");
  });
  it("only touches the lines at newStart", () => {
    expect(revertHunk(text.replace("l6", "Y"), { newStart: 6, lines: hunkOf("-l6", "+Y") })).toBe(text);
    expect(revertHunk(text.replace("l6", "Y"), { newStart: 2, lines: hunkOf("-l6", "+Y") })).toBeUndefined();
    expect(revertHunk(text, { newStart: 9, lines: hunkOf("-x", "+l9") })).toBeUndefined();
  });
  it("keeps CRLF files CRLF", () => {
    expect(revertHunk("a\r\nX\r\nc\r\n", { newStart: 1, lines: hunkOf(" a", "-b", "+X", " c") })).toBe("a\r\nb\r\nc\r\n");
    expect(revertHunk("a\r\nX\r\nc\r\n", { newStart: 2, lines: hunkOf("-b1", "-b2", "+X") })).toBe("a\r\nb1\r\nb2\r\nc\r\n");
  });
  it("honours the final newline", () => {
    const m = "\\ No newline at end of file";
    // new side lacks the final newline: "a\nb" was "a\nb\n"
    expect(revertHunk("a\nb", { newStart: 2, lines: hunkOf("-b", "+b", m) })).toBe("a\nb\n");
    // old side lacked it: "a\nb\n" was "a\nb"
    expect(revertHunk("a\nb\n", { newStart: 2, lines: hunkOf("-b", m, "+b") })).toBe("a\nb");
    // the file has no final newline but the hunk says it has
    expect(revertHunk("a\nb", { newStart: 2, lines: hunkOf("-c", "+b") })).toBeUndefined();
    // both sides lack it
    expect(revertHunk("a\nX", { newStart: 1, lines: hunkOf("-a", "+a", " X", m) })).toBe("a\nX");
  });
});

describe("gitRollbackHunk", () => {
  const big = () => Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  it("rolls back the first of two hunks (second edit and index stay, history gets the old text); keeps CRLF and refuses with stale when the lines changed; validates the hunk, the size and the path", async () => {
    const { dir, o, seen } = repo();
    {
      put(dir, "big.txt", big().join("\n") + "\n");
      run(dir, "add", "-A");
      run(dir, "commit", "-q", "-m", "big");
      const l = big();
      l[1] = "EDIT 2";
      l[25] = "EDIT 26";
      put(dir, "big.txt", l.join("\n") + "\n");
      const before = get(dir, "big.txt");
      const r = await gitRollbackHunk(dir, { path: "big.txt", hunk: { newStart: 1, lines: [" line 1", "-line 2", "+EDIT 2", " line 3"] }, maxBytes: 1e6, ...o });
      expect(r).toEqual({ output: "" });
      expect(get(dir, "big.txt").split("\n")[1]).toBe("line 2");
      expect(get(dir, "big.txt").split("\n")[25]).toBe("EDIT 26");
      expect(run(dir, "diff", "--cached", "--name-only")).toBe("");
      expect(seen).toEqual([{ path: join(dir, "big.txt"), text: before }]);
    }
    {
      put(dir, "w.txt", "a\r\nX\r\nc\r\n");
      const lines = [" a", "-b", "+X", " c"];
      await gitRollbackHunk(dir, { path: "w.txt", hunk: { newStart: 1, lines }, maxBytes: 1e6, ...o });
      expect(get(dir, "w.txt")).toBe("a\r\nb\r\nc\r\n");
      await expect(gitRollbackHunk(dir, { path: "w.txt", hunk: { newStart: 1, lines }, maxBytes: 1e6, ...o })).rejects.toMatchObject({ code: "stale" });
      expect(get(dir, "w.txt")).toBe("a\r\nb\r\nc\r\n");
    }
    {
      const call = (hunk: unknown, path: unknown = "a.txt", maxBytes = 1e6) => gitRollbackHunk(dir, { path, hunk, maxBytes, ...o });
      for (const h of [null, { newStart: -1, lines: ["+x"] }, { newStart: 1.5, lines: ["+x"] }, { newStart: 1, lines: [] }, { newStart: 1, lines: [" x"] }, { newStart: 1, lines: ["xy"] }, { newStart: 1, lines: ["+a\nb"] }, { newStart: 1, lines: [1] }]) {
        await expect(call(h)).rejects.toMatchObject({ code: "bad_request" });
      }
      await expect(call({ newStart: 1, lines: ["-a0", "+x"] }, "a.txt", 1)).rejects.toMatchObject({ code: "bad_request" });
      expect(get(dir, "a.txt")).toBe("a0\n");
    }
  });


  it("refuses a path that escapes the repository (../a.txt) with bad_request and leaves a.txt unchanged", async () => {
    const { dir, o } = repo();
    await expect(gitRollbackHunk(dir, { path: "../a.txt", hunk: { newStart: 1, lines: ["-a0", "+x"] }, maxBytes: 1e6, ...o })).rejects.toMatchObject({ code: "bad_request" });
    expect(get(dir, "a.txt")).toBe("a0\n");
  });

  it.skipIf(!posix || process.getuid?.() === 0)("is atomic: a failed write leaves the original and no temp file; a success keeps the mode", async () => {
    const { dir, o } = repo();
    put(dir, "x.txt", "one\ntwo\n");
    run(dir, "add", "-A");
    run(dir, "commit", "-q", "-m", "x");
    put(dir, "x.txt", "one\nTWO\n");
    chmodSync(join(dir, "x.txt"), 0o640);
    const hunk = { newStart: 1, lines: [" one", "-two", "+TWO"] };
    const files = () => readdirSync(dir).sort();
    const before = files();
    chmodSync(dir, 0o555); // the temp file cannot be created
    try {
      await expect(gitRollbackHunk(dir, { path: "x.txt", hunk, maxBytes: 1e6, ...o })).rejects.toBeTruthy();
    } finally {
      chmodSync(dir, 0o755);
    }
    expect(get(dir, "x.txt")).toBe("one\nTWO\n");
    expect(files()).toEqual(before);
    await gitRollbackHunk(dir, { path: "x.txt", hunk, maxBytes: 1e6, ...o });
    expect(get(dir, "x.txt")).toBe("one\ntwo\n");
    expect(statSync(join(dir, "x.txt")).mode & 0o777).toBe(0o640);
    expect(files()).toEqual(before);
  });

  it.skipIf(!posix)("refuses a symlink pointing outside the allowed roots", async () => {
    const { dir, o } = repo();
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "gwrb-out-")));
    put(outside, "t.txt", "x\n");
    symlinkSync(join(outside, "t.txt"), join(dir, "link.txt"));
    await expect(gitRollbackHunk(dir, { path: "link.txt", hunk: { newStart: 1, lines: ["-y", "+x"] }, maxBytes: 1e6, ...o })).rejects.toBeTruthy();
    expect(readFileSync(join(outside, "t.txt"), "utf8")).toBe("x\n");
    expect(lstatSync(join(dir, "link.txt")).isSymbolicLink()).toBe(true);
  });
});
});
