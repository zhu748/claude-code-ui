import { execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";
import { type GitRunOptions, runGit, setGitRunner, threadRunner } from "../src/git-runner.ts";
import { SideGone, wslGitRunner, wslGitScript, wslEnv, wslExeEnv } from "../src/wsl-git.ts";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GitRepo } from "@claude-ui/protocol";
import { repoSafetyAsync } from "../src/git-readonly.ts";
import { clearSearchCache, searchFiles } from "../src/search.ts";

const UNC = "\\\\wsl.localhost\\ubuntu\\home\\me\\repo";
const out = { stdout: Buffer.from("ok"), stderr: "" };
const decode = (b64arg: string) => Buffer.from(/echo (\S+) \|/.exec(b64arg)![1]!, "base64").toString();

describe("wsl-git runner", () => {
  const base = (): GitRunOptions => ({ cwd: UNC, args: ["worktree", "remove", "--force", "--", "\\\\wsl$\\Ubuntu\\home\\me\\wt", "\\\\wsl$\\Other\\x"], env: { PATH: "C:\\x", GIT_SSH: "C:\\ssh.exe", GIT_TERMINAL_PROMPT: "0", GIT_CEILING_DIRECTORIES: "\\\\wsl.localhost\\Ubuntu\\home\\me;C:\\win;\\\\wsl$\\Other\\q" } });
  const ready = (d: string) => (d.toLowerCase() === "ubuntu" ? "wsl:Ubuntu" : undefined);

  it("a UNC WSL cwd goes to the ready side with the POSIX path and the same-distro path args translated", async () => {
    const local = vi.fn(async () => out);
    const sideRun = vi.fn(async () => out);
    await wslGitRunner({ local, side: ready, sideRun })(base());
    expect(local).not.toHaveBeenCalled();
    expect(sideRun).toHaveBeenCalledTimes(1);
    expect(sideRun).toHaveBeenCalledWith("wsl:Ubuntu", expect.objectContaining({ cwd: "/home/me/repo", args: ["worktree", "remove", "--force", "--", "/home/me/wt", "\\\\wsl$\\Other\\x"], env: { GIT_TERMINAL_PROMPT: "0", GIT_CEILING_DIRECTORIES: "/home/me" } }));
  });

  it("no ready side: one wsl.exe process through the local runner, never git with a UNC cwd", async () => {
    const local = vi.fn(async (_: GitRunOptions) => out);
    const r = base();
    await wslGitRunner({ local, side: () => undefined })(r);
    expect(local).toHaveBeenCalledTimes(1);
    const o = local.mock.calls[0]![0];
    expect(o.file).toBe("wsl.exe");
    expect(o.cwd).toBe(homedir());
    expect(o.args.slice(0, 5)).toEqual(["-d", "ubuntu", "--exec", "bash", "-c"]);
    const args = ["worktree", "remove", "--force", "--", "/home/me/wt", "\\\\wsl$\\Other\\x"];
    expect(decode(o.args[5]!)).toBe(wslGitScript("/home/me/repo", args, { GIT_TERMINAL_PROMPT: "0", GIT_CEILING_DIRECTORIES: "/home/me" }));
    expect(local.mock.calls.every(([c]) => c.file === "wsl.exe")).toBe(true);
  });

  it("a side gone during the call falls back to wsl.exe once; a git failure from the side does not", async () => {
    const local = vi.fn(async (_: GitRunOptions) => out);
    await wslGitRunner({ local, side: ready, sideRun: async () => Promise.reject(new SideGone("x")) })(base());
    expect(local).toHaveBeenCalledTimes(1);
    expect(local.mock.calls[0]![0].file).toBe("wsl.exe");
    const fail = Object.assign(new Error("git"), { code: 128, stderr: "fatal" });
    const local2 = vi.fn(async () => out);
    await expect(wslGitRunner({ local: local2, side: ready, sideRun: async () => Promise.reject(fail) })(base())).rejects.toBe(fail);
    expect(local2).not.toHaveBeenCalled();
  });

  it("other cwds use the local runner unchanged", async () => {
    const local = vi.fn(async (_: GitRunOptions) => out);
    const sideRun = vi.fn(async () => out);
    const run = wslGitRunner({ local, side: ready, sideRun });
    for (const cwd of ["C:\\repo", "/home/me"]) {
      const o = { cwd, args: ["status"], env: { A: "1" } };
      await run(o);
      expect(local).toHaveBeenLastCalledWith(o);
    }
    expect(sideRun).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")("the script quotes every argument", () => {
    const args = ["a'b", "x  y", "$(id)", "é", "*"];
    expect(wslGitScript("/t", ["a'b"], {})).toContain("exec git 'a'\\''b'");
    const script = wslGitScript("/", args, { K: "v w" }).replace("exec git", "exec printf '%s\\0'");
    const res = execFileSync("bash", ["-c", script], { encoding: "utf8" });
    expect(res.split("\0").slice(0, -1)).toEqual(args);
  });
});

describe("killTree runs (GH-309)", () => {
  const ready = (d: string) => (d.toLowerCase() === "ubuntu" ? "wsl:Ubuntu" : undefined);
  const call = { cwd: UNC, args: ["fetch"], env: {}, killTree: true, timeout: 5000 } as GitRunOptions;
  it("go only through the side and keep killTree", async () => {
    const local = vi.fn(async () => out);
    const sideRun = vi.fn(async () => out);
    await wslGitRunner({ local, side: ready, sideRun })(call);
    expect(sideRun).toHaveBeenCalledWith("wsl:Ubuntu", expect.objectContaining({ killTree: true }));
    expect(local).not.toHaveBeenCalled();
  });
  it("without a ready side, or when it is gone, fail with the side message and never start wsl.exe", async () => {
    const local = vi.fn(async () => out);
    await expect(wslGitRunner({ local, side: () => undefined, sideRun: vi.fn() })(call)).rejects.toMatchObject({ message: expect.stringMatching(/WSL side of ubuntu is not running/i), stderr: expect.stringMatching(/WSL side of ubuntu is not running/i) });
    await expect(wslGitRunner({ local, side: ready, sideRun: async () => Promise.reject(new SideGone("x", false)) })(call)).rejects.toMatchObject({ message: expect.stringMatching(/WSL side of ubuntu/i) });
    expect(local).not.toHaveBeenCalled();
  });
});

describe("wslEnv remote switches", () => {
  it("forwards the no-prompt switches and only our BatchMode ssh command", async () => {
    const { wslEnv } = await import("../src/wsl-git.ts");
    const { BATCH_SSH } = await import("../src/git-runner.ts");
    expect(wslEnv({ GIT_ASKPASS: "", SSH_ASKPASS: "", GCM_INTERACTIVE: "never", GIT_SSH_COMMAND: BATCH_SSH }, "Ubuntu")).toEqual({ GIT_ASKPASS: "", SSH_ASKPASS: "", GCM_INTERACTIVE: "never", GIT_SSH_COMMAND: BATCH_SSH, WSLENV: "GCM_INTERACTIVE" });
    expect(wslEnv({ GIT_SSH_COMMAND: "C:\\ssh.exe" }, "Ubuntu")).toEqual({});
    // Continue must not open an editor: the repository-write env crosses.
    expect(wslEnv({ GIT_EDITOR: "true" }, "Ubuntu")).toEqual({ GIT_EDITOR: "true" });
    // The temporary index of a commit: its value is already git's own (POSIX) path.
    expect(wslEnv({ GIT_INDEX_FILE: "/repo/.git/claude-ui-commit-x.index" }, "Ubuntu")).toEqual({ GIT_INDEX_FILE: "/repo/.git/claude-ui-commit-x.index" });
  });

  it("GCM_INTERACTIVE reaches the Windows credential manager: WSLENV names it and is appended to the distro's own value", async () => {
    const { wslEnv, wslGitScript } = await import("../src/wsl-git.ts");
    const e = wslEnv({ GCM_INTERACTIVE: "never" }, "Ubuntu");
    expect(e).toEqual({ GCM_INTERACTIVE: "never", WSLENV: "GCM_INTERACTIVE" });
    expect(wslEnv({}, "Ubuntu").WSLENV).toBeUndefined();
    expect(wslGitScript("/", ["fetch"], e)).toContain('export WSLENV=\'GCM_INTERACTIVE\'"${WSLENV:+:$WSLENV}"');
    if (process.platform !== "win32") {
      const out = execFileSync("bash", ["-c", wslGitScript("/", [], e).replace("exec git", 'exec printf %s "$WSLENV"')], { encoding: "utf8", env: { ...process.env, WSLENV: "FOO/u" } });
      expect(out).toBe("GCM_INTERACTIVE:FOO/u");
    }
  });
});

describe("wsl-lost-side", () => {
const UNC = "\\\\wsl.localhost\\Ubuntu\\home\\me\\repo";
const out = { stdout: Buffer.from("ok"), stderr: "" };
const ready = (d: string) => (d.toLowerCase() === "ubuntu" ? "wsl:Ubuntu" : undefined);
const add = (): GitRunOptions => ({ cwd: UNC, args: ["worktree", "add", "-b", "worktree-x", "--", "\\\\wsl.localhost\\Ubuntu\\home\\me\\repo\\.claude\\worktrees\\x", "main"], env: {} });
const lost = () => new SideGone("Ubuntu stopped", true);

describe("GH-298 lost side", () => {
  it("worktree add sent to a side that then stops is not re-run through wsl.exe", async () => {
    const local = vi.fn(async () => out);
    await expect(wslGitRunner({ local, side: ready, sideRun: async () => Promise.reject(lost()) })(add())).rejects.toBeInstanceOf(SideGone);
    expect(local).not.toHaveBeenCalled();
  });

  it("worktree remove likewise", async () => {
    const local = vi.fn(async () => out);
    const r = { ...add(), args: ["worktree", "remove", "--force", "--", "\\\\wsl.localhost\\Ubuntu\\home\\me\\repo\\.claude\\worktrees\\x"] };
    await expect(wslGitRunner({ local, side: ready, sideRun: async () => Promise.reject(lost()) })(r)).rejects.toBeInstanceOf(SideGone);
    expect(local).not.toHaveBeenCalled();
  });

  it("control: a side that was not ready (nothing sent) falls back once; an idempotent read lost in flight falls back once", async () => {
    const local = vi.fn(async () => out);
    await wslGitRunner({ local, side: ready, sideRun: async () => Promise.reject(new SideGone("not running")) })(add());
    expect(local).toHaveBeenCalledTimes(1);
    const local2 = vi.fn(async () => out);
    await wslGitRunner({ local: local2, side: ready, sideRun: async () => Promise.reject(lost()) })({ cwd: UNC, args: ["status"], env: {}, idempotent: true } as GitRunOptions);
    expect(local2).toHaveBeenCalledTimes(1);
  });
});
});

describe("wsl-git-pin", () => {
const out = { stdout: Buffer.from("ok"), stderr: "" };
const decode = (b64arg: string) => Buffer.from(/echo (\S+) \|/.exec(b64arg)![1]!, "base64").toString();
const ready = (d: string) => (d.toLowerCase() === "ubuntu" ? "wsl:Ubuntu" : undefined);
const R = "\\\\wsl.localhost\\Ubuntu\\home\\me\\repo";
const pin = { GIT_DIR: `${R}\\.git`, GIT_COMMON_DIR: `${R}\\.git`, GIT_WORK_TREE: R, GIT_CEILING_DIRECTORIES: "\\\\wsl.localhost\\Ubuntu\\home\\me" };

describe("wsl-git keeps the #317 pin", () => {
  const temps: string[] = [];
  afterEach(() => {
    for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("wslEnv maps the pin to POSIX paths of the distro", () => {
    expect(wslEnv({ GIT_TERMINAL_PROMPT: "0", ...pin }, "ubuntu")).toEqual({ GIT_TERMINAL_PROMPT: "0", GIT_DIR: "/home/me/repo/.git", GIT_COMMON_DIR: "/home/me/repo/.git", GIT_WORK_TREE: "/home/me/repo", GIT_CEILING_DIRECTORIES: "/home/me" });
  });

  it("the side and the wsl.exe fallback both get the pin", async () => {
    const sideRun = vi.fn(async () => out);
    await wslGitRunner({ local: vi.fn(async () => out), side: ready, sideRun })({ cwd: R, args: ["status"], env: pin });
    expect(sideRun).toHaveBeenCalledWith("wsl:Ubuntu", expect.objectContaining({ env: expect.objectContaining({ GIT_DIR: "/home/me/repo/.git", GIT_WORK_TREE: "/home/me/repo" }) }));
    const local = vi.fn(async (_: GitRunOptions) => out);
    await wslGitRunner({ local, side: () => undefined })({ cwd: R, args: ["status"], env: pin });
    expect(decode(local.mock.calls[0]![0].args[5]!)).toContain("export GIT_DIR='/home/me/repo/.git'");
  });

  it.each([
    ["a Windows drive path", "C:\\x\\.git"],
    ["another distro", "\\\\wsl$\\Debian\\home\\me\\repo\\.git"],
    ["another UNC share", "\\\\server\\share\\repo\\.git"],
    ["a relative path", "..\\other\\.git"],
  ])("a pin value outside the distro (%s) fails closed: no git runs", async (_, bad) => {
    const local = vi.fn(async () => out);
    const sideRun = vi.fn(async () => out);
    await expect(wslGitRunner({ local, side: ready, sideRun })({ cwd: R, args: ["status"], env: { ...pin, GIT_COMMON_DIR: bad } })).rejects.toThrow();
    expect(local).not.toHaveBeenCalled();
    expect(sideRun).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")("real git: a .git swapped after the check does not redirect git in the distro", async () => {
    // The distro is this Linux host: \\wsl$\Ubuntu<posix> maps back to <posix>.
    const unc = (p: string) => "\\\\wsl$\\Ubuntu" + p.replace(/\//g, "\\");
    const t = realpathSync(mkdtempSync(join(tmpdir(), "wslpin-")));
    temps.push(t);
    const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
    const main = join(t, "main");
    const secret = join(t, "secret");
    for (const d of [main, secret]) {
      mkdirSync(d);
      git(d, "init", "-q", "-b", "main");
      git(d, "-c", "user.name=a", "-c", "user.email=a@x.test", "commit", "-q", "--allow-empty", "-m", d === main ? "main" : "secret");
    }
    const wt = join(t, "wt");
    git(main, "worktree", "add", "-q", "--detach", wt);
    // Pin as git.ts pinFor builds it at check time (own = main/.git/worktrees/wt).
    const own = join(main, ".git", "worktrees", "wt");
    const env = { GIT_DIR: unc(own), GIT_COMMON_DIR: unc(join(main, ".git")), GIT_WORK_TREE: unc(wt), GIT_CEILING_DIRECTORIES: unc(t) };
    // Swap after the check: wt/.git now points to a repository outside the roots.
    writeFileSync(join(wt, ".git"), `gitdir: ${join(secret, ".git")}\n`);
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
    const sideRun = (_: string, o: GitRunOptions) => runGit({ ...o, env: { ...clean, ...o.env } });
    const r = await wslGitRunner({ local: async () => out, side: ready, sideRun })({ cwd: unc(wt), args: ["log", "-1", "--format=%s"], env: env });
    expect(r.stdout.toString().trim()).toBe("main");
  });
});

it("wslGitScript is unchanged for an env without a pin", () => {
  expect(wslGitScript("/t", ["status"], {})).toBe("cd -- '/t' || exit 128\nexec git 'status'");
});

it("wsl.exe gets no GIT_* variable through WSLENV, other entries stay", async () => {
  expect(wslExeEnv({ WSLENV: "GIT_DIR/p:FOO/u:git_work_tree:BAR", A: "1" })).toEqual({ WSLENV: "FOO/u:BAR", A: "1" });
  expect(wslExeEnv({ WSLENV: "GIT_DIR/p:GIT_EXEC_PATH" })).toEqual({});
  expect(wslExeEnv({ A: "1" })).toEqual({ A: "1" });
  const prev = process.env.WSLENV;
  process.env.WSLENV = "GIT_DIR/p:FOO";
  try {
    const local = vi.fn(async (_: GitRunOptions) => out);
    await wslGitRunner({ local, side: () => undefined })({ cwd: R, args: ["status"], env: pin });
    expect(local.mock.calls[0]![0].env.WSLENV).toBe("FOO");
  } finally {
    if (prev === undefined) delete process.env.WSLENV;
    else process.env.WSLENV = prev;
  }
});
});

describe("wsl-search-readonly", () => {
const UNC = "\\\\wsl.localhost\\Ubuntu\\home\\me\\repo";
const tmp = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
afterEach(() => (setGitRunner(undefined), vi.restoreAllMocks()));
beforeEach(() => clearSearchCache());

describe("GH-298 search and git-readonly of a UNC WSL project", () => {
  it("file search of a UNC WSL cwd lists files through the git runner", async () => {
    const calls: GitRunOptions[] = [];
    setGitRunner(async (o) => (calls.push(o), { stdout: Buffer.from(o.args.includes("--deleted") ? "" : "src/a.ts\0"), stderr: "" }));
    const paths = await searchFiles(UNC, "");
    expect(calls.some((c) => c.cwd === UNC && c.args.includes("ls-files"))).toBe(true);
    expect(paths).toContain("src/a.ts");
  });

  it("file search of a UNC WSL cwd lists nested repositories through the runner, cached", async () => {
    const calls: GitRunOptions[] = [];
    setGitRunner(async (o) => (calls.push(o), { stdout: Buffer.from(o.args.includes("--deleted") ? "" : o.cwd === UNC ? "a.ts\0" : "x.ts\0"), stderr: "" }));
    const repos = [{ rel: "", path: UNC }, { rel: "api", path: `${UNC}\\api`, kind: "nested" }] as GitRepo[];
    expect(await searchFiles(UNC, "", 50, repos)).toEqual(expect.arrayContaining(["a.ts", "api/", "api/x.ts"]));
    expect(calls.filter((c) => c.cwd === `${UNC}\\api`)).toHaveLength(2);
    const n = calls.length;
    await searchFiles(UNC, "x", 50, repos);
    expect(calls.length).toBe(n);
  });

  it("file search pins the repository (#317): every ls-files gets GIT_DIR and GIT_WORK_TREE", async () => {
    const dir = tmp("gh298s-");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    writeFileSync(join(dir, "a.txt"), "x");
    const envs: NodeJS.ProcessEnv[] = [];
    setGitRunner((o) => (envs.push(o.env), threadRunner(o)));
    expect(await searchFiles(dir, "")).toContain("a.txt");
    expect(envs.length).toBeGreaterThan(0);
    expect(envs.every((e) => e.GIT_DIR === join(dir, ".git") && e.GIT_WORK_TREE === dir)).toBe(true);
  });

  // On Linux a UNC path is relative: one folder named like it under a mocked cwd stands for the distro folder.
  it.skipIf(process.platform === "win32")("the read-only git scan of a UNC WSL cwd runs git through the runner, pinned", async () => {
    const base = tmp("gh298r-");
    const repo = join(base, UNC);
    mkdirSync(repo);
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    vi.spyOn(process, "cwd").mockReturnValue(base);
    const calls: GitRunOptions[] = [];
    setGitRunner(async (o) => (calls.push(o), { stdout: Buffer.from(o.args.includes("config") ? "local\0file:.git/config\0core.hookspath\n.hooks\0" : ""), stderr: "" }));
    const s = await repoSafetyAsync(UNC, performance.now());
    const inRepo = calls.filter((c) => c.env.GIT_DIR !== undefined);
    expect(inRepo.some((c) => c.args.includes("config"))).toBe(true);
    expect(inRepo.every((c) => c.env.GIT_DIR === join(repo, ".git") && c.env.GIT_WORK_TREE === repo)).toBe(true);
    expect(s.why).toContain("local core.hookspath");
  });
  // The Bash tool of a UNC project may run the host's (Windows) git: its system and global config count too.
  it.skipIf(process.platform === "win32")("the scan of a UNC WSL cwd also reads the host git's system and global config", async () => {
    const base = tmp("gh298h-");
    mkdirSync(join(base, UNC));
    vi.spyOn(process, "cwd").mockReturnValue(base);
    setGitRunner(async (o) => ({ stdout: Buffer.from(o.cwd === homedir() && o.args.includes("config") ? "global\0file:C:/Users/me/.gitconfig\0core.fsmonitor\n.\\fsm.exe\0local\0file:.git/config\0core.hookspath\n.hooks\0" : ""), stderr: "" }));
    const s = await repoSafetyAsync(UNC, performance.now());
    expect(s.why).toContain("global core.fsmonitor");
    expect(s.why).not.toContain("local core.hookspath");
  });
});
});
