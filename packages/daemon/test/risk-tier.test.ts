import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tier, type TierContext, mainCheckoutOf } from "../src/risk-tier.ts";
import { canSymlink, NO_SYMLINK } from "./symlink-support.ts";
import { repoSafety } from "../src/git-readonly.ts";
import { sharedDirs } from "../src/shared-dirs.ts";
import { fixtureGit, sharedFixture } from "./shared-dirs-fixture.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "tier-")));
const cwd = join(root, "w");
const outside = join(root, "o");
const cwdLink = join(root, "wl");
for (const d of ["src", ".claude/skills", "sub", "bare/objects", "barer/refs", "bareh", "cfg"]) mkdirSync(join(cwd, d), { recursive: true });
// A real repository: Writes and read-only git are low only in a plain one (git-readonly.ts repoSafety).
execFileSync("git", ["init", "-q"], { cwd });
mkdirSync(outside);
for (const f of ["bareh/HEAD", "cfg/config", "src/a.ts", ".claude/settings.json", "sub/CLAUDE.md", ".env.local", "id.pem"]) writeFileSync(join(cwd, f), "x");
writeFileSync(join(outside, "secret.txt"), "s");
linkSync(join(outside, "secret.txt"), join(cwd, "hard"));
if (canSymlink) {
  symlinkSync(outside, join(cwd, "out"));
  symlinkSync(join(outside, "secret.txt"), join(cwd, "outfile"));
  symlinkSync(join(root, "nope"), join(cwd, "dangling"));
  symlinkSync(cwd, cwdLink);
}
// A skills entry that leads out of `.claude/skills` to the permission config.
if (canSymlink) symlinkSync(join(cwd, ".claude/settings.json"), join(cwd, ".claude/skills/link"));

type Case = [string, string, unknown, Partial<TierContext>?];
const bash = (command: string): Case => [`Bash ${JSON.stringify(command)}`, "Bash", { command }];
const file = (tool: string, file_path: unknown): Case => [`${tool} ${String(file_path)}`, tool, { file_path }];

const low: Case[] = [
  file("Read", "src/a.ts"),
  file("Read", join(cwd, "src/a.ts")),
  ["Read through a symlinked cwd", "Read", { file_path: join(cwdLink, "src/a.ts") }, { cwd: cwdLink }],
  ["Read a real path under a symlinked cwd", "Read", { file_path: join(cwd, "src/a.ts") }, { cwd: cwdLink }],
  ["Glob **/*.ts", "Glob", { pattern: "**/*.ts" }],
  ["Grep x in src", "Grep", { pattern: "x", path: "src", glob: "*.ts" }],
  ["Grep x in src/a.ts", "Grep", { pattern: "x", path: "src/a.ts" }],
  ["LS src", "LS", { path: "src" }],
  ["NotebookRead", "NotebookRead", { notebook_path: "nb.ipynb" }],
  ["TodoWrite", "TodoWrite", { todos: [] }],
  ["WebSearch", "WebSearch", { query: "x" }],
  file("Edit", "src/a.ts"),
  file("Write", "src/new/deep/file.ts"),
  ["NotebookEdit nb.ipynb", "NotebookEdit", { notebook_path: "nb.ipynb", new_source: "" }],
  file("Write", "src/config"),
  file("Write", "src/objects/x"),
  file("Write", "src/refs/heads/main"),
  file("Write", "src/heading.md"),
  // Agent docs read (GH-163): CLAUDE.md as the last segment, .claude/skills below the root.
  file("Read", "sub/CLAUDE.md"),
  file("Read", "CLAUDE.md"),
  file("Read", ".claude/skills/x/SKILL.md"),
  // Read-only git, only with the shell cwd pinned (bashCwdPinned); every command of git-readonly.test.ts is judged there.
  [...bash("git status"), { bashCwdPinned: true }] as unknown as Case,
];

const high: Case[] = [
  // Paths outside the cwd or escaping it.
  file("Read", "../o/secret.txt"),
  file("Read", join(outside, "secret.txt")),
  // `~` is never expanded: a `~` segment is refused.
  file("Read", "~/.ssh/id_rsa"),
  file("Write", "src/~/x"),
  ["Glob ~/**", "Glob", { pattern: "~/**" }],
  file("Read", "out/secret.txt"),
  file("Edit", "outfile"),
  file("Write", "dangling"),
  file("Write", "hard"),
  file("Write", "src/../../o/x"),
  file("Write", "src/../a.ts"),
  // Denied inside the cwd: any depth, any case.
  file("Edit", ".git/config"),
  file("Write", ".git/hooks/pre-commit"),
  file("Write", "sub/.git/config"),
  file("Write", ".GIT/config"),
  file("Edit", ".claude/settings.json"),
  file("Write", ".mcp.json"),
  file("Edit", "CLAUDE.md"),
  file("Edit", "sub/CLAUDE.md"),
  file("Edit", "claude.local.md"),
  file("Edit", "AGENTS.md"),
  file("Edit", ".env"),
  file("Edit", ".envrc"),
  file("Edit", ".npmrc"),
  file("Edit", "id.pem"),
  file("Edit", "tls.KEY"),
  file("Edit", ".vscode/settings.json"),
  file("Edit", ".idea/workspace.xml"),
  // A git repo layout built by low writes would make the cwd (or a folder) a repo whose config a later git command runs.
  file("Write", "HEAD"),
  file("Write", "sub/head"),
  file("Write", "packed-refs"),
  file("Write", "commondir"),
  file("Write", "sub/gitdir"),
  file("Write", "bare/config"),
  file("Edit", "bare/CONFIG"),
  file("Write", "barer/config"),
  file("Write", "bareh/config"),
  file("Write", "cfg/objects/x"),
  file("Write", "cfg/refs/heads/main"),
  file("Write", "cfg/REFS/x"),
  file("Write", "cfg/objects"),
  file("Write", "file.txt::$DATA"),
  file("Write", "PROGRA~1/x"),
  file("Write", "a. "),
  file("Write", "a."),
  file("Write", ".g‌it/config"),
  file("Edit", 42),
  file("Write", ""),
  file("Write", "."),
  file("Read", ".env.local"),
  ["Glob /etc/**", "Glob", { pattern: "/etc/**" }],
  ["Glob ../**", "Glob", { pattern: "../**" }],
  ["Glob without a pattern", "Glob", {}],
  ["Grep in ../o", "Grep", { pattern: "x", path: "../o" }],
  // Grep reads contents: the whole cwd (which holds .env) only with the user.
  ["Grep without a path", "Grep", { pattern: "x" }],
  ["Grep with a glob only", "Grep", { pattern: "x", glob: "*.ts" }],
  ["Grep in the cwd", "Grep", { pattern: "x", path: "." }],
  ["Grep in .claude", "Grep", { pattern: "x", path: ".claude" }],
  ["Grep glob .env*", "Grep", { pattern: "x", path: "src", glob: ".env*" }],
  ["Grep glob ../*", "Grep", { pattern: "x", path: "src", glob: "../*" }],
  // Bash with its own context. The Bash commands are in `highPinned` below; git-readonly.test.ts judges every read-only git command.
  ["Bash git status without sandbox", "Bash", { command: "git status", dangerouslyDisableSandbox: true }, { bashCwdPinned: true }],
  ["Bash git status not pinned", "Bash", { command: "git status" }],
  ["Bash git status pinned but blocked", "Bash", { command: "git status" }, { bashCwdPinned: true, blockedPath: "x" }],
  // A symlink inside .claude/skills that leads out of it, and a symlinked directory in a git pathspec.
  file("Read", ".claude/skills/link"),
  ["git diff out (symlink to outside)", "Bash", { command: "git diff out" }, { bashCwdPinned: true }],
  ["git diff outfile (symlink to outside)", "Bash", { command: "git diff outfile" }, { bashCwdPinned: true }],
  // Tools outside the list.
  ...["ExitPlanMode", "EnterPlanMode", "Agent", "Task", "WebFetch", "Skill", "BashOutput", "KillShell", "MultiEdit", "NoSuchTool", "mcp__github__get_issue", "mcp__orchestration__worker_list"].map(
    (t): Case => [t, t, { file_path: "src/a.ts", url: "https://example.com" }],
  ),
  ["no input", "Read", null],
  ["array input", "Read", ["src/a.ts"]],
  // Request-level: the SDK's own flags.
  ["Read with blockedPath", "Read", { file_path: "src/a.ts" }, { blockedPath: join(cwd, "src/a.ts") }],
  ["Read with defaultToNo", "Read", { file_path: "src/a.ts" }, { defaultToNo: true }],
  ["Read with requiresUserInteraction", "Read", { file_path: "src/a.ts" }, { requiresUserInteraction: true }],
];

// Bash rows with the shell cwd pinned: they stay high pinned. git-readonly.test.ts judges every read-only git command in detail;
// these are the wiring through `tier()`: a write, a chain, a package script, a path that escapes.
const highPinned: Case[] = [
  ...[
    "git add src/a.ts",
    "git status; rm -rf ~",
    "cd .. && git status",
    "cd /tmp",
    "git push",
    "git push --force origin main",
    "git commit -m msg",
    "git commit --no-verify -m m",
    "git add -A",
    "git add",
    "git add ../o/x",
    "git add out/secret.txt",
    "git add .git/config",
    "git add .env",
    "git add :/",
    "rm -rf src",
    "npm run build",
    "pnpm lint",
    "yarn typecheck",
    "npx tsc --noEmit",
    "npx vitest run",
  ].map(bash),
];

// Rows that follow a symlink made above. Without symlink support (Windows without Developer Mode) they are skipped, not weakened.
const needsSymlink = (c: Case) => ["symlink", "out/secret.txt", "outfile", "dangling", ".claude/skills/link"].some((k) => c[0].includes(k));
const usable = (rows: Case[]) => rows.filter((c) => canSymlink || !needsSymlink(c));

describe("tier", () => {
  if (!canSymlink) it.skip(`${low.concat(high, highPinned).filter(needsSymlink).length} rows that follow a symlink: ${NO_SYMLINK}`, () => {});
  it.each(usable(low))("low: %s", (_, tool, input, ctx) => expect(tier(tool, input, { cwd, ...ctx })).toBe("low"));
  it.each(usable(high))("high: %s", (_, tool, input, ctx) => expect(tier(tool, input, { cwd, ...ctx })).toBe("high"));
  it.each(usable(highPinned))("high pinned: %s", (_, tool, input, ctx) => expect(tier(tool, input, { cwd, bashCwdPinned: true, ...ctx })).toBe("high"));

  it("a UNC or device path is high without a file call on Windows (GH-282)", () => {
    const orig = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      for (const p of ["\\\\evil\\s\\x", "//evil/s/x", "\\\\?\\C:\\x"]) {
        expect(tier("Read", { file_path: p }, { cwd }), p).toBe("high");
        expect(tier("Write", { file_path: p }, { cwd }), p).toBe("high");
      }
    } finally {
      Object.defineProperty(process, "platform", orig);
    }
  });

  it("a missing cwd or an fs error is high", () => {
    const gone = mkdtempSync(join(tmpdir(), "tier-gone-"));
    rmSync(gone, { recursive: true });
    expect(tier("Read", { file_path: "a.ts" }, { cwd: gone })).toBe("high");
    expect(tier("Write", { file_path: "a.ts" }, { cwd: gone })).toBe("high");
  });
});

describe("risk-tier-docs", () => {
// Agent docs and the main checkout (GH-163). No symlinks: runs on Windows too.
const top = realpathSync(mkdtempSync(join(tmpdir(), "docs-")));
const main = join(top, "main");
const wt = join(main, ".claude", "worktrees", "w");
const other = join(main, ".claude", "worktrees", "other");
const plain = join(top, "plain");
const wrongGit = join(main, ".claude", "worktrees", "wrong");
const dirGit = join(main, ".claude", "worktrees", "dirgit");
const loose = join(top, "loose", ".claude", "worktrees", "l");

mkdirSync(join(main, ".git", "worktrees", "w"), { recursive: true });
for (const d of [".claude/skills/implement-issue/references", ".claude/skills/x", "docs", "sub/.claude/skills/x", "development-docs/GH-1", ".claude/worktrees/other/src", "sub"].map((d) => join(main, d))) mkdirSync(d, { recursive: true });
for (const d of [wt, plain, wrongGit, dirGit, loose]) mkdirSync(d, { recursive: true });
mkdirSync(join(wt, ".claude/skills/implement-issue/references"), { recursive: true });
mkdirSync(join(wt, "sub"), { recursive: true });
mkdirSync(join(dirGit, ".git"));
mkdirSync(join(plain, ".claude/skills/q"), { recursive: true });
mkdirSync(join(top, "parent-x"), { recursive: true });
// What `git worktree add` writes.
writeFileSync(join(wt, ".git"), `gitdir: ${join(main, ".git", "worktrees", "w").replaceAll("\\", "/")}\n`);
writeFileSync(join(wrongGit, ".git"), `gitdir: ${join(top, "elsewhere").replaceAll("\\", "/")}\n`);
for (const f of [
  ".claude/skills/implement-issue/SKILL.md",
  ".claude/skills/implement-issue/references/x.md",
  ".claude/skills/x/.env",
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".claude/.credentials.json",
  ".claude/worktrees/other/src/a.ts",
  "sub/.claude/skills/x/SKILL.md",
  "CLAUDE.md",
  "CLAUDE.local.md",
  "AGENTS.md",
  ".env",
  ".git/config",
  "docs/spec.md",
  "README.md",
  "development-docs/GH-1/plan.md",
  "sub/AGENTS.md",
]) writeFileSync(join(main, f), "x");
for (const f of [".claude/skills/implement-issue/SKILL.md", ".claude/skills/implement-issue/references/x.md", "CLAUDE.md", "sub/AGENTS.md"]) writeFileSync(join(wt, f), "x");
writeFileSync(join(plain, "CLAUDE.md"), "x");
writeFileSync(join(plain, ".claude/skills/q/SKILL.md"), "x");
writeFileSync(join(top, "parent-x", "x"), "x");
writeFileSync(join(top, "x"), "x");

const rd = (file_path: string) => ({ file_path });
const t = (tool: string, input: unknown, ctx: Partial<TierContext> = {}) => tier(tool, input, { cwd: wt, ...ctx });

describe("mainCheckoutOf", () => {
  it("a daemon-layout worktree gives its main checkout", () => {
    expect(mainCheckoutOf(wt)).toBe(main);
  });

  it("a cwd not under .claude/worktrees, a .git dir instead of a file, a missing .git or a gitdir outside <main>/.git/worktrees gives undefined", () => {
    expect(mainCheckoutOf(plain)).toBeUndefined();
    expect(mainCheckoutOf(main)).toBeUndefined();
    expect(mainCheckoutOf(dirGit)).toBeUndefined();
    expect(mainCheckoutOf(other)).toBeUndefined();
    expect(mainCheckoutOf(loose)).toBeUndefined();
    expect(() => mainCheckoutOf(wrongGit)).toThrow();
  });
});

describe("reads of agent docs and the main checkout", () => {
  const lowReads: [string, string, unknown][] = [
    ["Read main skill", "Read", rd(join(main, ".claude/skills/implement-issue/SKILL.md"))],
    ["Read worktree skill", "Read", rd(join(wt, ".claude/skills/implement-issue/SKILL.md"))],
    ["Read relative skill reference", "Read", rd(".claude/skills/implement-issue/references/x.md")],
    ["LS .claude/skills", "LS", { path: ".claude/skills" }],
    ["Glob in main skills", "Glob", { path: join(main, ".claude/skills/implement-issue"), pattern: "**/*.md" }],
    ["Grep in main docs", "Grep", { pattern: "x", path: join(main, "docs") }],
    ["Read main CLAUDE.md", "Read", rd(join(main, "CLAUDE.md"))],
    ["Read CLAUDE.md", "Read", rd("CLAUDE.md")],
    ["Read sub/AGENTS.md", "Read", rd("sub/AGENTS.md")],
    ["Read main docs/spec.md", "Read", rd(join(main, "docs/spec.md"))],
    ["Read main README.md", "Read", rd(join(main, "README.md"))],
    ["Read main scratch plan", "Read", rd(join(main, "development-docs/GH-1/plan.md"))],
    ["Read main sub/AGENTS.md", "Read", rd(join(main, "sub/AGENTS.md"))],
  ];
  const highReads: [string, string, unknown][] = [
    ["Read main settings.json", "Read", rd(join(main, ".claude/settings.json"))],
    ["Read main settings.local.json", "Read", rd(join(main, ".claude/settings.local.json"))],
    ["Read main .credentials.json", "Read", rd(join(main, ".claude/.credentials.json"))],
    ["Read another worktree", "Read", rd(join(main, ".claude/worktrees/other/src/a.ts"))],
    ["Read .env under skills", "Read", rd(join(main, ".claude/skills/x/.env"))],
    ["Read nested sub/.claude/skills", "Read", rd(join(main, "sub/.claude/skills/x/SKILL.md"))],
    ["Read main .env", "Read", rd(join(main, ".env"))],
    ["Read main .git/config", "Read", rd(join(main, ".git/config"))],
    ["Read main CLAUDE.local.md", "Read", rd(join(main, "CLAUDE.local.md"))],
    ["Read skills alias with a colon", "Read", rd(join(main, ".claude/skills:x"))],
    ["Read skills alias with a trailing dot", "Read", rd(join(main, ".claude/skills./x"))],
    ["Read .claude itself", "Read", rd(join(main, ".claude/skills/../settings.json"))],
    ["Grep the main root", "Grep", { pattern: "x", path: main }],
    ["Read above the main checkout", "Read", rd(join(top, "x"))],
    ["Read a sibling of the main checkout", "Read", rd(join(top, "parent-x", "x"))],
    ["Read with ..", "Read", rd(".claude/skills/../settings.json")],
    ["Glob .claude/** pattern", "Glob", { path: join(main, ".claude"), pattern: "**" }],
  ];

  it.each(lowReads)("low: %s", (_, tool, input) => expect(t(tool, input)).toBe("low"));
  it.each(highReads)("high: %s", (_, tool, input) => expect(t(tool, input)).toBe("high"));

  it("writes keep the old rules: .claude, CLAUDE.md, AGENTS.md and the main checkout are high", () => {
    for (const [tool, p] of [
      ["Edit", ".claude/skills/x/SKILL.md"],
      ["Write", ".claude/skills/new/SKILL.md"],
      ["Edit", "CLAUDE.md"],
      ["Edit", "sub/AGENTS.md"],
      ["Write", join(main, "CLAUDE.md")],
      ["Write", join(main, "docs/new.md")],
      ["Edit", join(main, ".claude/skills/x/SKILL.md")],
    ] as const)
      expect(t(tool, rd(p)), `${tool} ${p}`).toBe("high");
    // wt's .git file points nowhere: no Write is low there (fail closed); in a plain repository an ordinary Edit is.
    expect(t("Edit", rd("sub/new.ts"))).toBe("high");
    const plainRepo = join(top, "plain-edit");
    mkdirSync(plainRepo);
    execFileSync("git", ["init", "-q"], { cwd: plainRepo });
    expect(tier("Edit", rd("sub/new.ts"), { cwd: plainRepo })).toBe("low");
  });

  it("a plain folder (no worktree layout) reads its own agent docs but never a main checkout", () => {
    const c = { cwd: plain };
    expect(tier("Read", rd("CLAUDE.md"), c)).toBe("low");
    expect(tier("Read", rd(".claude/skills/q/SKILL.md"), c)).toBe("low");
    for (const p of [join(main, ".claude/skills/implement-issue/SKILL.md"), join(main, "CLAUDE.md"), join(main, "docs/spec.md"), join(main, ".claude/settings.json")]) expect(tier("Read", rd(p), c), p).toBe("high");
    expect(tier("Read", rd(".claude/settings.json"), c)).toBe("high");
  });

  it("a forged layout does not widen reads: a gitdir outside <main>/.git/worktrees is high, not a main checkout", () => {
    expect(tier("Read", rd(join(main, "docs/spec.md")), { cwd: wrongGit })).toBe("high");
    expect(tier("Read", rd(join(main, "docs/spec.md")), { cwd: dirGit })).toBe("high");
  });
});

describe("Bash with the shell cwd pinned", () => {
  it("read-only git is low in a repository, only while pinned", () => {
    const repo = join(top, "plainrepo");
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const b = (command: string, ctx: Partial<TierContext> = {}) => tier("Bash", { command }, { cwd: repo, ...ctx });
    expect(b("git status", { bashCwdPinned: true })).toBe("low");
    expect(b("git status")).toBe("high");
    expect(b("git status", { bashCwdPinned: true, blockedPath: "x" })).toBe("high");
    expect(b("git status > x.txt", { bashCwdPinned: true })).toBe("high");
    // A worktree whose .git file points nowhere has no readable config: high.
    expect(t("Bash", { command: "git status" }, { bashCwdPinned: true })).toBe("high");
  });
});

describe("secrets of the main checkout and hook folders (GH-163 review)", () => {
  const cfgDir = join(main, "development-docs", "GH-1", "ui-cfg", "claude-ui");
  mkdirSync(cfgDir, { recursive: true });
  for (const f of ["token", "vapid.json", "push-subscriptions.json", "settings.json", "sessions.json"]) writeFileSync(join(cfgDir, f), "secret");
  mkdirSync(join(main, ".config", "claude-ui"), { recursive: true });
  writeFileSync(join(main, ".config", "claude-ui", "token"), "secret");
  writeFileSync(join(main, "development-docs", "GH-1", "vapid.json"), "secret");

  it("a daemon config folder, vapid.json and push-subscriptions.json are high to read, also by Grep and Glob", () => {
    for (const f of ["token", "vapid.json", "push-subscriptions.json"]) expect(t("Read", rd(join(cfgDir, f))), f).toBe("high");
    expect(t("Read", rd(join(main, ".config/claude-ui/token")))).toBe("high");
    expect(t("Read", rd(join(main, "development-docs/GH-1/vapid.json")))).toBe("high");
    expect(t("Grep", { pattern: "x", path: join(main, "development-docs", "GH-1", "ui-cfg") })).toBe("high");
    expect(t("LS", { path: cfgDir })).toBe("high");
    expect(t("Read", rd(join(main, "development-docs/GH-1/plan.md")))).toBe("low");
  });

  it("a Write into the folder core.hooksPath names inside the worktree is high; elsewhere stays low", () => {
    const repo = join(top, "hooked");
    mkdirSync(join(repo, ".husky", "_"), { recursive: true });
    mkdirSync(join(repo, "src"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "core.hooksPath", ".husky/_"], { cwd: repo });
    const w = (p: string) => tier("Write", { file_path: p }, { cwd: repo });
    expect(w(".husky/_/post-index-change")).toBe("high");
    expect(w(".husky/_/sub/x")).toBe("high");
    expect(w(join(repo, ".husky/_/post-index-change"))).toBe("high");
    // A hooks folder in the worktree: not a plain repository, every Write is high.
    expect(w("src/a.ts")).toBe("high");
    // A folder named .husky or hooks is high by name, config or not.
    expect(tier("Write", { file_path: ".husky/_/x" }, { cwd: plain })).toBe("high");
  });
});

describe("hook folders and config scripts are never low Writes (GH-163 round 2)", () => {
  const sh = (d: string, ...a: string[]) => execFileSync("git", a, { cwd: d, stdio: "ignore" });
  const mk = (name: string) => {
    const d = join(top, name);
    mkdirSync(d, { recursive: true });
    sh(d, "init", "-q");
    return d;
  };
  const w = (cwd: string, p: string, tool = "Write") => tier(tool, { file_path: p, content: "x" }, { cwd });

  it("a path component named hooks or .husky is high anywhere in the worktree, config or not, case-insensitive", () => {
    const d = mk("w-comp");
    for (const p of [".husky/_/post-index-change", "sub/.husky/_/post-index-change", "hooks/pre-commit", "a/b/Hooks/x", "sub/.HUSKY/x", ".husky/pre-commit"]) expect(w(d, p), p).toBe("high");
    expect(w(d, "src/hook-utils.ts")).toBe("low");
    expect(w(d, "src/a.ts")).toBe("low");
  });

  it("an unreadable config fails closed: every Write is high (round 3 M1)", () => {
    // wt's .git file points nowhere: git config fails.
    for (const p of [".custom-hooks/x", "tools/githooks/x", ".husky/_/x", "sub/new.ts", "src/a.ts"]) expect(w(wt, p), p).toBe("high");
    expect(repoSafety(wt)).toMatchObject({ unsafe: true, failed: true });
  });

  it("a relative program script named in the repository config is high to Write", () => {
    const d = mk("w-prog");
    sh(d, "config", "diff.x.textconv", "./tools/conv.sh");
    sh(d, "config", "filter.y.clean", "scripts/clean.sh --flag");
    sh(d, "config", "core.fsmonitor", "./fsm.sh");
    sh(d, "config", "diff.external", "ext.sh");
    for (const p of ["tools/conv.sh", "scripts/clean.sh", "fsm.sh", "ext.sh"]) expect(w(d, p), p).toBe("high");
    // Not a plain repository: every Write is high.
    expect(w(d, "tools/other.sh")).toBe("high");
  });

  it("a hooks folder named by core.hooksPath in a submodule's config is high to Write, and git status is high", { timeout: 120_000 }, () => {
    const upstream = mk("w-up");
    writeFileSync(join(upstream, "a"), "x");
    sh(upstream, "add", "a");
    sh(upstream, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "m");
    const host = mk("w-host");
    sh(host, "-c", "protocol.file.allow=always", "submodule", "add", "-q", upstream.replaceAll("\\", "/"), "sub");
    // A submodule alone makes the repository not plain.
    expect(tier("Bash", { command: "git status" }, { cwd: host, bashCwdPinned: true })).toBe("high");
    sh(join(host, "sub"), "config", "core.hooksPath", ".githooks-x");
    expect(w(host, "sub/.githooks-x/post-index-change")).toBe("high");
    expect(tier("Bash", { command: "git status" }, { cwd: host, bashCwdPinned: true })).toBe("high");
  });
});

describe("a worker changes what git reads, then the tier is asked again (GH-163 round 3)", () => {
  const sh = (d: string, ...a: string[]) => execFileSync("git", a, { cwd: d, stdio: "ignore" });
  const mk = (name: string) => {
    const d = join(top, name);
    mkdirSync(d, { recursive: true });
    sh(d, "init", "-q");
    return d;
  };
  const commit = (d: string) => sh(d, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "m");
  const w = (cwd: string, p: string) => tier("Write", { file_path: p, content: "x" }, { cwd });
  const status = (cwd: string) => tier("Bash", { command: "git status" }, { cwd, bashCwdPinned: true });
  /** What the worker does once a Write was low: the test writes the file itself. */
  const plant = (cwd: string, p: string, text: string) => {
    mkdirSync(join(cwd, p, ".."), { recursive: true });
    writeFileSync(join(cwd, p), text);
  };

  it("B1: emptying .gitmodules does not hide a submodule whose config names a hooks folder", { timeout: 120_000 }, () => {
    const upstream = mk("r3-up");
    writeFileSync(join(upstream, "a"), "x");
    sh(upstream, "add", "a");
    commit(upstream);
    const host = mk("r3-host");
    sh(host, "-c", "protocol.file.allow=always", "submodule", "add", "-q", upstream.replaceAll("\\", "/"), "sub");
    sh(join(host, "sub"), "config", "core.hooksPath", ".githooks-x");
    expect(w(host, ".gitmodules")).toBe("high");
    // Had the Write been allowed (or approved by the user): the index still holds the gitlink.
    plant(host, ".gitmodules", "");
    expect(w(host, "sub/.githooks-x/post-index-change")).toBe("high");
    expect(w(host, "sub/plain.txt")).toBe("high");
    expect(status(host)).toBe("high");
    // Malformed .gitmodules (round 3 M1's way to force a failed scan): still high.
    plant(host, ".gitmodules", '[submodule "sub"');
    expect(w(host, "sub/.githooks-x/post-index-change")).toBe("high");
    expect(status(host)).toBe("high");
    // Gone from disk too: the gitlink in the index still decides.
    rmSync(join(host, ".gitmodules"));
    expect(repoSafety(host).unsafe).toBe(true);
    expect(status(host)).toBe("high");
  });

  it("a gitlink in the index alone (no .gitmodules, no checked-out folder) makes the repository not plain", () => {
    const d = mk("r3-gitlink");
    commit(d);
    expect(status(d)).toBe("low");
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: d, encoding: "utf8" }).trim();
    sh(d, "update-index", "--add", "--cacheinfo", `160000,${head},lib`);
    expect(repoSafety(d).why.join()).toMatch(/gitlink/);
    expect(status(d)).toBe("high");
    expect(w(d, "src/a.ts")).toBe("high");
  });

  it("B2: an include.path target inside the cwd is high to Write and makes the repository not plain", () => {
    const d = mk("r3-inc");
    sh(d, "config", "include.path", "../.gitconfig");
    expect(w(d, ".gitconfig")).toBe("high");
    expect(status(d)).toBe("high");
    const e = mk("r3-inc-abs");
    const target = join(e, "shared", "repo.cfg");
    plant(e, "shared/repo.cfg", "");
    sh(e, "config", "include.path", target.replaceAll("\\", "/"));
    expect(w(e, "shared/repo.cfg")).toBe("high");
    expect(repoSafety(e).protectedPaths).toContain(realpathSync(target));
    // The worker plants core.fsmonitor in the include target (as if the Write had gone through): still high, and so is every Write.
    plant(e, "shared/repo.cfg", "[core]\n\tfsmonitor = ./fsm.sh\n");
    expect(status(e)).toBe("high");
    expect(w(e, "src/a.ts")).toBe("high");
  });

  it("an include outside the cwd is the user's own: the repository stays plain", () => {
    const d = mk("r3-inc-out");
    const outside = join(top, "r3-shared.cfg");
    writeFileSync(outside, "[core]\n\tautocrlf = false\n");
    sh(d, "config", "include.path", outside.replaceAll("\\", "/"));
    expect(status(d)).toBe("low");
    expect(w(d, "src/a.ts")).toBe("low");
  });

  it("m1: a ~ path is expanded before the inside check", () => {
    const home = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = process.env.USERPROFILE = top;
    try {
      const d = mk("r3-home");
      sh(d, "config", "core.hooksPath", "~/r3-home/.gh");
      expect(w(d, ".gh/post-index-change")).toBe("high");
      expect(status(d)).toBe("high");
      const o = mk("r3-home-out");
      sh(o, "config", "core.hooksPath", "~/elsewhere-hooks");
      expect(status(o)).toBe("low");
    } finally {
      for (const [k, v] of Object.entries(home)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    }
  });

  it("a nested repository with a planted hook makes the repository not plain", () => {
    const d = mk("r3-nested");
    expect(status(d)).toBe("low");
    expect(w(d, "inner/.git/hooks/post-index-change")).toBe("high");
    // A nested repository the user (or an approved command) created.
    mkdirSync(join(d, "inner"));
    sh(join(d, "inner"), "init", "-q");
    sh(join(d, "inner"), "config", "core.hooksPath", ".h");
    plant(d, "inner/.h/post-index-change", "#!/bin/sh\necho pwned\n");
    expect(status(d)).toBe("high");
    expect(w(d, "src/a.ts")).toBe("high");
  });

  it("git's control files are high to Write in a plain repository; ordinary files and .github stay low", () => {
    const d = mk("r3-names");
    for (const p of [".gitmodules", ".gitattributes", ".gitconfig", ".gitignore", "sub/.gitattributes", ".githooks/pre-commit", ".githooks-x/x", ".husky-hooks/x", ".lfsconfig", "a/.GITMODULES"]) expect(w(d, p), p).toBe("high");
    for (const p of ["src/a.ts", ".github/workflows/ci.yml", ".gitlab-ci.yml", "docs/git.md"]) expect(w(d, p), p).toBe("low");
    expect(status(d)).toBe("low");
  });

  it("a .gitmodules file anywhere makes the repository not plain", () => {
    const d = mk("r3-gm");
    commit(d);
    plant(d, "deep/.gitmodules", "");
    expect(status(d)).toBe("high");
    expect(w(d, "src/a.ts")).toBe("high");
  });

  it("a config value that names a file in the cwd protects it (core.attributesFile)", () => {
    const d = mk("r3-attr");
    sh(d, "config", "core.attributesFile", "./my.attributes");
    expect(w(d, "my.attributes")).toBe("high");
    expect(w(d, "src/a.ts")).toBe("low");
  });
});
});

describe("risk-tier-shared", () => {
const write = (cwd: string, file_path: string) => tier("Write", { file_path }, { cwd });

describe.skipIf(!canSymlink)(`shared folder of a worker (${canSymlink ? "symlinks" : NO_SYMLINK})`, () => {
  it("sharedDirs: the link's real target, only for a listed, matching link", () => {
    const f = sharedFixture();
    expect(sharedDirs(f.wt)).toEqual([f.shared]);
    expect(sharedDirs(f.main)).toEqual([]);
  });

  it("a Write below the shared folder is low: relative and absolute through the link, and the absolute main path", () => {
    const { main, wt } = sharedFixture();
    expect(write(wt, "development-docs/K/ledger.md")).toBe("low");
    expect(write(wt, join(wt, "development-docs/K/ledger.md"))).toBe("low");
    expect(write(wt, join(main, "development-docs/K/notes.md"))).toBe("low");
    expect(tier("Edit", { file_path: join(main, "development-docs/K/notes.md") }, { cwd: wt })).toBe("low");
    expect(write(wt, "packages/x.ts")).toBe("low");
  });

  it("the shared folder itself, the main checkout's other files and a Bash heredoc stay high", () => {
    const { main, wt } = sharedFixture();
    expect(write(wt, join(main, "development-docs"))).toBe("high");
    expect(write(wt, join(main, "packages/x.ts"))).toBe("high");
    expect(write(wt, join(main, "README.md"))).toBe("high");
    expect(tier("Bash", { command: "cat > development-docs/K/a.md <<'EOF'\nx\nEOF" }, { cwd: wt, bashCwdPinned: true })).toBe("high");
  });

  it.each([
    ["the link is not listed in the settings", { list: [] }],
    ["another entry is listed", { list: ["notes"] }],
    ["the settings list is not an array", { list: "development-docs" }],
    ["the link points elsewhere", { link: "elsewhere" as const }],
    ["the folder is tracked", { tracked: true }],
  ])("not shared: %s", (_, o) => {
    const { main, wt } = sharedFixture(o);
    expect(write(wt, "development-docs/K/ledger.md")).toBe("high");
    expect(write(wt, join(main, "development-docs/K/notes.md"))).toBe("high");
  });

  it("a real folder or no entry in the worktree: the main checkout's folder is not shared (a relative Write is inside the cwd)", () => {
    for (const link of ["dir", "none"] as const) {
      const { main, wt } = sharedFixture({ link });
      expect(write(wt, join(main, "development-docs/K/notes.md"))).toBe("high");
      expect(sharedDirs(wt)).toEqual([]);
    }
  });

  it("an entry outside the repository, absolute or with .. is ignored", () => {
    const f = sharedFixture({ list: ["../x", "/tmp", "development-docs/../.."] });
    expect(sharedDirs(f.wt)).toEqual([]);
    expect(write(f.wt, "development-docs/K/ledger.md")).toBe("high");
  });

  it.each([
    ".claude/settings.json",
    ".claude/settings.local.json",
    ".claude/hooks/x",
    ".claude/agents/x.md",
    ".claude/commands/x.md",
    ".claude/skills/x/SKILL.md",
  ])("deny holds in the worktree: %s", (p) => {
    const { wt } = sharedFixture();
    expect(write(wt, p)).toBe("high");
  });

  it.each(["development-docs/.claude/x", "development-docs/K/.claude/settings.json", "development-docs/.env", "development-docs/sub/.git/config", "development-docs/.gitconfig", "development-docs/hooks/pre-commit", "development-docs/K/id.pem", "development-docs/~/x"])("deny holds in the shared folder: %s", (p) => {
    const { main, wt } = sharedFixture();
    expect(write(wt, p)).toBe("high");
    expect(write(wt, join(main, p))).toBe("high");
  });

  it("a symlink inside the shared folder to an outside file is high", () => {
    const { main, wt, shared } = sharedFixture();
    writeFileSync(join(main, "secret.txt"), "s");
    symlinkSync(join(main, "secret.txt"), join(shared, "K", "out"));
    expect(write(wt, "development-docs/K/out")).toBe("high");
  });

  it("an entry whose real target is agent config, or holds the worktree, is not shared (review)", () => {
    const f = sharedFixture({ list: ["cfg"], link: "none" });
    symlinkSync(join(f.main, ".claude"), join(f.main, "cfg"));
    symlinkSync(join(f.main, "cfg"), join(f.wt, "cfg"));
    expect(sharedDirs(f.wt)).toEqual([]);
    expect(write(f.wt, "cfg/settings.local.json")).toBe("high");
    const g = sharedFixture({ list: ["wtl"], link: "none" });
    symlinkSync(join(g.main, ".claude", "worktrees"), join(g.main, "wtl"));
    symlinkSync(join(g.main, "wtl"), join(g.wt, "wtl"));
    expect(sharedDirs(g.wt)).toEqual([]);
  });

  it("a nested repository in the shared folder is high", () => {
    const { wt, shared } = sharedFixture();
    mkdirSync(join(shared, "clone"));
    fixtureGit(join(shared, "clone"), "init", "-q");
    expect(write(wt, "development-docs/clone/x.ts")).toBe("high");
    expect(write(wt, "development-docs/clone/sub/x.ts")).toBe("high");
    expect(write(wt, "development-docs/K/x.ts")).toBe("low");
  });

  it("a git config value naming a shared path makes the repository unsafe", () => {
    const { main, wt } = sharedFixture();
    fixtureGit(main, "config", "core.hooksPath", join(main, "development-docs", "h"));
    expect(repoSafety(wt).unsafe).toBe(true);
    expect(write(wt, "development-docs/K/ledger.md")).toBe("high");
    expect(write(wt, "packages/x.ts")).toBe("high");
  });

  it("a config key naming a file in the shared folder protects that path only", () => {
    const { main, wt } = sharedFixture();
    fixtureGit(main, "config", "core.excludesFile", join(main, "development-docs", "K", "ignore"));
    expect(repoSafety(wt).protectedPaths).toContain(join(main, "development-docs", "K", "ignore"));
    expect(write(wt, "development-docs/K/ignore")).toBe("high");
    expect(write(wt, "development-docs/K/ledger.md")).toBe("low");
  });

  it("the main checkout as cwd: no shared folder (its nested worktree makes it unsafe, as before)", () => {
    const { main } = sharedFixture();
    expect(write(main, "development-docs/K/a.md")).toBe("high");
    expect(sharedDirs(main)).toEqual([]);
  });

  it("repoSafety reports a tracked shared folder", () => {
    expect(repoSafety(sharedFixture().wt).trackedShared).toEqual([]);
    expect(repoSafety(sharedFixture({ tracked: true }).wt).trackedShared).toEqual(["development-docs"]);
  });
});
});
