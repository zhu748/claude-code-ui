// Consolidated daemon utility unit tests (media, json-file, exit-log, token, remote-path, git-request).
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/config.ts";
import { WorktreeError } from "../src/git.ts";
import { GitRequestError, gitRequest, read, write, type GitRequestContext } from "../src/git-request.ts";
import { createJsonFile } from "../src/json-file.ts";
import { mediaType, parseRange } from "../src/media.ts";
import { foreignPointer, refusedPath, winPathKind } from "../src/remote-path.ts";
import { configDir, loadDaemonId, loadToken, pairingUrl } from "../src/token.ts";

const posix = process.platform !== "win32";

describe("media (parseRange & mediaType)", () => {
  it("single ranges, suffix, open end, clamped end", () => {
    expect(parseRange("bytes=0-99", 1000)).toEqual({ start: 0, end: 99 });
    expect(parseRange("bytes=900-", 1000)).toEqual({ start: 900, end: 999 });
    expect(parseRange("bytes=-100", 1000)).toEqual({ start: 900, end: 999 });
    expect(parseRange("bytes=0-5000", 1000)).toEqual({ start: 0, end: 999 });
  });

  it("multi-range, garbage, reversed -> undefined (200 full); out of range -> unsatisfiable", () => {
    for (const h of [undefined, "", "bytes=0-1,5-6", "items=0-1", "bytes=a-b", "bytes=-", "bytes=5-2"]) expect(parseRange(h, 1000)).toBeUndefined();
    expect(parseRange("bytes=1000-", 1000)).toBe("unsatisfiable");
    expect(parseRange("bytes=-0", 1000)).toBe("unsatisfiable");
    expect(parseRange("bytes=0-1", 0)).toBe("unsatisfiable");
  });

  it("mediaType: allowlist, case-insensitive, rejects others", () => {
    expect(mediaType("/a/A.PNG")).toBe("image/png");
    expect(mediaType("/a/b.svg")).toBe("image/svg+xml");
    for (const p of ["/a/b.html", "/a/b.js", "/a/b.svgz", "/a/b.txt", "/a/noext", "/a/b.constructor", "/a/.png.bak"]) expect(mediaType(p)).toBeUndefined();
  });
});

describe("json-file", () => {
  const make = () => {
    const file = join(mkdtempSync(join(tmpdir(), "json-file-")), "s.json");
    let parses = 0;
    const store = createJsonFile(file, (raw) => (parses++, (raw ?? {}) as Record<string, number>), "test");
    return { file, store, parses: () => parses };
  };

  it("reads the file again only when it changed; another daemon's save (rename, same size) is seen", () => {
    const { file, store, parses } = make();
    store.change((d) => (d.a = 1));
    const base = parses();
    expect(store.get()).toEqual({ a: 1 });
    expect(store.get()).toEqual({ a: 1 });
    expect(parses()).toBe(base);
    writeFileSync(`${file}.other`, JSON.stringify({ a: 2 }));
    renameSync(`${file}.other`, file);
    expect(store.get()).toEqual({ a: 2 });
    expect(parses()).toBe(base + 1);
  });

  it("an in-place rewrite is seen", () => {
    const { file, store } = make();
    store.change((d) => (d.a = 1));
    writeFileSync(file, "{}");
    expect(store.get()).toEqual({});
  });
});

describe("exit-log & runCli stdin", () => {
  const dir = mkdtempSync(join(tmpdir(), "exit-log-"));
  const src = (f: string) => new URL(`../src/${f}`, import.meta.url).pathname;
  const run = (body: string) => {
    const f = join(dir, `${Math.random()}.ts`);
    writeFileSync(f, `import { logExit } from ${JSON.stringify(src("exit-log.ts"))};\nlogExit(process, console.error);\n${body}`);
    return spawnSync(process.execPath, [f], { encoding: "utf8" });
  };

  it("logs an uncaught exception with its stack, then exits 1", () => {
    const r = run('setTimeout(() => { throw new Error("boom"); }, 1);');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/uncaughtException: Error: boom\n\s+at /);
    expect(r.stderr).toContain("exit, code 1");
  });

  it("logs an unhandled rejection, then exits 1 as Node does", () => {
    const r = run('Promise.reject(new Error("nope"));');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/unhandledRejection: Error: nope/);
  });

  describe.skipIf(process.platform === "win32")("exitOnSignal", () => {
    // Windows has no POSIX signals: child.kill(sig) is TerminateProcess, so no handler runs and there is no signal exit code to assert.
    it.each([["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const)("%s runs cleanup, logs the exit line and exits %i", async (sig, code) => {
      const f = join(dir, `${Math.random()}.ts`);
      writeFileSync(f, `import { exitOnSignal, logExit } from ${JSON.stringify(src("exit-log.ts"))};\nlogExit(process, console.error);\nexitOnSignal(process, () => console.error("cleanup"));\nsetInterval(() => {}, 1000);\nconsole.error("ready");`);
      const child = spawn(process.execPath, [f], { stdio: ["ignore", "ignore", "pipe"] });
      let err = "";
      child.stderr.on("data", (d) => ((err += d), err.includes("ready") && !child.killed && child.kill(sig)));
      const status = await new Promise((r) => child.on("exit", r));
      expect(status).toBe(code);
      expect(err).toMatch(new RegExp(`cleanup\\n.*exit, code ${code}`));
    });
  });

  it("runCli stdin: a child that exits before reading a large stdin rejects/resolves, not crashes", async () => {
    const old = process.env.CLAUDE_UI_CLAUDE_BIN;
    // Any program that exits 0 without reading stdin; there is no `true` on Windows.
    process.env.CLAUDE_UI_CLAUDE_BIN = process.platform === "win32" ? "hostname" : execFileSync("which", ["true"], { encoding: "utf8" }).trim();
    try {
      const r = await runCli([], dir, "x".repeat(1 << 22));
      expect(r.code).toBe(0);
    } finally {
      if (old === undefined) delete process.env.CLAUDE_UI_CLAUDE_BIN;
      else process.env.CLAUDE_UI_CLAUDE_BIN = old;
    }
  });
});

describe("token, configDir & daemonId", () => {
  it("configDir is $XDG_CONFIG_HOME/claude-ui, else ~/.config/claude-ui", () => {
    expect(configDir({ XDG_CONFIG_HOME: "/x/cfg" }, "linux")).toBe(join("/x/cfg", "claude-ui"));
    expect(configDir({}, "linux")).toBe(join(homedir(), ".config", "claude-ui"));
  });

  it("on Windows is %APPDATA%\\claude-ui, unless ~/.config/claude-ui of an earlier run exists", () => {
    const env = { APPDATA: "C:\\Users\\me\\AppData\\Roaming" };
    expect(configDir(env, "win32", () => false)).toBe("C:\\Users\\me\\AppData\\Roaming\\claude-ui");
    expect(configDir(env, "win32", (p) => p === join(homedir(), ".config", "claude-ui"))).toBe(join(homedir(), ".config", "claude-ui"));
    expect(configDir({ ...env, XDG_CONFIG_HOME: "D:\\cfg" }, "win32", () => false)).toBe(join("D:\\cfg", "claude-ui"));
  });

  it("token is generated on first run, persisted owner-only, and reused on the next run", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "cfg-")), "claude-ui");
    const first = loadToken(dir);
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(readFileSync(join(dir, "token"), "utf8").trim()).toBe(first);
    if (posix) expect(statSync(join(dir, "token")).mode & 0o777).toBe(0o600);
    expect(loadToken(dir)).toBe(first);
  });

  it.runIf(posix)("restores owner-only permissions on an existing token file", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "cfg-")), "claude-ui");
    const token = loadToken(dir);
    chmodSync(join(dir, "token"), 0o644);
    expect(loadToken(dir)).toBe(token);
    expect(statSync(join(dir, "token")).mode & 0o777).toBe(0o600);
  });

  it("puts the token in the URL fragment so it is never sent in an HTTP request", () => {
    expect(pairingUrl("http://127.0.0.1:4280", "abc")).toBe("http://127.0.0.1:4280/#token=abc");
  });

  it("daemon id is a random UUID created once as plain text in the config dir and reused", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "cfg-")), "claude-ui");
    const first = loadDaemonId(dir);
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(readFileSync(join(dir, "daemon-id"), "utf8").trim()).toBe(first);
    expect(loadDaemonId(dir)).toBe(first);
  });

  it("daemon id read or write failure gives a per-run id and one log line", () => {
    const base = mkdtempSync(join(tmpdir(), "cfg-"));
    const blocked = join(base, "blocked");
    writeFileSync(blocked, "x");
    const log: string[] = [];
    const id = loadDaemonId(join(blocked, "claude-ui"), (m) => log.push(m));
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(log).toHaveLength(1);
    const dir = join(base, "d");
    mkdirSync(join(dir, "daemon-id"), { recursive: true });
    const log2: string[] = [];
    expect(loadDaemonId(dir, (m) => log2.push(m))).toMatch(/^[0-9a-f-]{36}$/);
    expect(log2).toHaveLength(1);
  });
});

describe("remote-path", () => {
  it.each([
    ["\\\\?\\C:\\x", "device"],
    ["\\\\.\\pipe\\x", "device"],
    ["//?/C:/x", "device"],
    ["//./pipe/x", "device"],
    ["\\??\\UNC\\evil\\s", "device"],
    ["\\\\evil\\share\\x", "unc"],
    ["\\\\.host\\share", "unc"],
    ["\\\\?host\\s", "unc"],
    ["\\\\..\\s", "unc"],
    ["\\\\?", "device"],
    ["//evil/share/x", "unc"],
    ["\\/evil\\share", "unc"],
    ["\\\\wsl$\\Ubuntu\\home", "unc"],
    ["C:\\Users\\me", "other"],
    ["c:/users/me", "other"],
    ["/home/me", "other"],
    ["\\rooted", "other"],
  ])("winPathKind: %s is %s", (p, kind) => expect(winPathKind(p)).toBe(kind));

  it.each([
    ["\\\\evil\\share\\x", []],
    ["//evil/share/x", []],
    ["\\/evil\\share", []],
    ["\\\\?\\C:\\x", []],
    ["\\\\?\\UNC\\evil\\s", []],
    ["\\\\.\\pipe\\x", []],
    ["//?/C:/x", []],
    ["\\??\\UNC\\evil\\s", []],
    ["\\\\wsl$\\Ubuntu\\home", []],
    ["\\\\.host\\share\\x", []],
    ["\\\\?host\\s\\x", []],
    ["\\\\..\\s\\x", []],
    ["\\\\srv\\proj2\\a", ["\\\\srv\\proj"]],
    ["\\\\?\\UNC\\srv\\proj\\a", ["\\\\srv\\proj"]],
    ["C:\\x\0y", []],
  ])("refusedPath refuses %j with roots %j", (p, roots) => expect(refusedPath(p, roots, "win32")).toBe(true));

  it.each([
    ["C:\\Users\\me\\a", []],
    ["c:/users/me/a", []],
    ["\\\\srv\\proj\\a", ["\\\\srv\\proj"]],
    ["\\\\SRV\\PROJ\\a", ["\\\\srv\\proj"]],
    ["//srv/proj/a", ["\\\\srv\\proj"]],
    ["\\\\srv\\proj", ["\\\\srv\\proj"]],
    ["\\\\srv\\proj\\..\\other\\x", ["\\\\srv\\proj"]],
    ["\\\\wsl.localhost\\Ubuntu\\home\\me\\p", ["\\\\wsl.localhost\\Ubuntu\\home\\me\\p"]],
  ])("refusedPath allows %j with roots %j", (p, roots) => expect(refusedPath(p, roots, "win32")).toBe(false));

  it("treats a POSIX path as local", () => {
    expect(refusedPath("/home/me", [], "linux")).toBe(false);
    expect(refusedPath("//evil/share", [], "linux")).toBe(false);
  });

  it.each([
    ["\\\\evil\\s\\x", "C:\\p", true],
    ["\\\\?\\C:\\x", "C:\\p", true],
    ["\\\\srv\\proj\\.git\\worktrees\\a", "\\\\srv\\proj\\wt", false],
    ["\\\\srv\\other\\x", "\\\\srv\\proj", true],
    ["/home/me/r/.git", "\\\\wsl$\\U\\home\\me\\wt", false],
    ["C:\\r\\.git", "C:\\p", false],
  ])("foreignPointer: %s from %s: %s", (v, base, expected) => expect(foreignPointer(v, base, "win32")).toBe(expected));

  it("foreignPointer is false off Windows", () => expect(foreignPointer("\\\\evil\\s\\x", "/p", "linux")).toBe(false));
});

describe("gitRequest", () => {
  const context = () => {
    const marked: string[] = [];
    const ctx: GitRequestContext = { allowed: (p) => (typeof p === "string" ? p : undefined), inside: () => true, topOf: async (cwd) => cwd, markStale: (cwd) => void marked.push(cwd) };
    return { ctx, marked };
  };

  it.each([
    ["WorktreeError keeps code and size", new WorktreeError("too_large", "file too large", 99), { code: "too_large", message: "file too large", size: 99 }],
    ["GitRequestError keeps code and size", new GitRequestError("binary", "binary file: a.png", 12), { code: "binary", message: "binary file: a.png", size: 12 }],
    ["other errors become git_failed", new Error("boom"), { code: "git_failed", message: "boom", size: undefined }],
  ])("error map: %s", async (_name, error, expected) => {
    const { ctx } = context();
    expect(await gitRequest(ctx, { cwd: "/r" }, read(async () => { throw error; }))).toEqual({ error: expected });
  });

  it.each([
    ["write succeeded", write, undefined, true],
    ["write failed: git_failed", write, new WorktreeError("git_failed", "hook"), true],
    ["write failed: stale", write, new WorktreeError("stale", "moved"), true],
    ["write failed: bad_request", write, new GitRequestError("bad_request", "bad"), false],
    ["read succeeded", read, undefined, false],
    ["read failed: git_failed", read, new WorktreeError("git_failed", "x"), false],
  ])("stale marking: %s", async (_name, op, error, marks) => {
    const { ctx, marked } = context();
    await gitRequest(ctx, { cwd: "/r" }, op(async () => { if (error) throw error; return {}; }));
    expect(marked).toEqual(marks ? ["/r"] : []);
  });

  it.each([
    ["outside the roots", { cwd: undefined }, "cwd_not_allowed"],
    ["not a repository top", { cwd: "/r", exact: true }, "not_git"],
  ])("refusals: %s: run is not called and nothing is marked stale", async (_name, msg, code) => {
    const { ctx, marked } = context();
    ctx.allowed = (p) => (p === undefined ? undefined : String(p));
    ctx.topOf = async () => "/other";
    let ran = false;
    const out = await gitRequest(ctx, msg, write(async () => { ran = true; return {}; }));
    expect(out).toMatchObject({ error: { code } });
    expect([ran, marked]).toEqual([false, []]);
  });
});
