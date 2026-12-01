// Leaf path/name classification rules for permission tiers (extracted from risk-tier.ts to break circular imports with git-readonly.ts and shared-dirs.ts).
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { foreignPointer } from "./remote-path.ts";

/** Agent config, git internals (hooks, core.fsmonitor), editor tasks, secrets: high at any depth, any case. */
const DENY_DIRS = new Set([".git", ".claude", ".vscode", ".idea"]);
// HEAD, packed-refs, commondir, gitdir: git repo control files; with objects/ and refs/ they make a folder a repo for a later git command.
const DENY_NAMES = new Set([".mcp.json", "claude.md", "claude.local.md", "agents.md", ".envrc", ".npmrc", "head", "packed-refs", "commondir", "gitdir", "token", "vapid.json", "push-subscriptions.json"]);
// token, vapid.json, push-subscriptions.json: the daemon config folder (a test daemon with XDG_CONFIG_HOME in a scratch folder): its token controls the daemon, and WebSearch (low) could carry a read secret out.
const GIT_LAYOUT = new Set(["head", "packed-refs", "commondir", "gitdir"]);
/** Agent docs: readable although `.claude` and `claude.md` / `agents.md` are denied (reads only, GH-163). */
const AGENT_DOCS = new Set(["claude.md", "agents.md"]);
/** Windows/macOS aliasing: NTFS streams (a:b), 8.3 names (PROGRA~1), trailing dot or space, HFS+ ignorable code points. */
const aliased = (seg: string) => /[:~]|[. ]$|\p{Default_Ignorable_Code_Point}/u.test(seg.toLowerCase());
/** The name rules without the aliasing ones. */
export const deniedName = (seg: string, revision = false) => {
  const s = seg.toLowerCase();
  // `revision`: a git revision token, where HEAD is the usual name (those four names matter for writes: a bare repo layout).
  return DENY_DIRS.has(s) || (DENY_NAMES.has(s) && !(revision && GIT_LAYOUT.has(s))) || s.startsWith(".env") || s.endsWith(".pem") || s.endsWith(".key");
};
export const denied = (seg: string) => deniedName(seg) || aliased(seg);
/**
 * Reads: `.claude/skills/**` below a root (those first two segments) and CLAUDE.md / AGENTS.md as the last segment are agent
 * docs; every other segment, and the aliasing rules for every segment, hold as for writes. `nameOnly`: skip the aliasing
 * rules (a git revision such as HEAD~1 is not a path).
 */
export function deniedRead(segs: string[], nameOnly = false): boolean {
  const skills = segs[0]?.toLowerCase() === ".claude" && segs[1]?.toLowerCase() === "skills";
  return segs.some((seg, i) => {
    const exempt = (skills && i < 2) || (i === segs.length - 1 && AGENT_DOCS.has(seg.toLowerCase()));
    return exempt ? !nameOnly && aliased(seg) : nameOnly ? deniedName(seg, true) : denied(seg);
  });
}

/**
 * `<main>` when the real cwd is `<main>/.claude/worktrees/<name>`, `<main>/.git` is a directory and the cwd's `.git` file points
 * into `<main>/.git/worktrees/` (the layout the daemon creates). The `.git` file is not low-writable, so a worker cannot forge it.
 * Any throw is the caller's: tier() turns it into high.
 */
export function mainCheckoutOf(cwd: string): string | undefined {
  const real = realpathSync(cwd);
  const wt = dirname(real);
  if (basename(wt).toLowerCase() !== "worktrees" || basename(dirname(wt)).toLowerCase() !== ".claude") return;
  const main = dirname(dirname(wt));
  if (!lstatSync(join(main, ".git"), { throwIfNoEntry: false })?.isDirectory()) return;
  const dotGit = lstatSync(join(real, ".git"), { throwIfNoEntry: false });
  if (!dotGit?.isFile() || dotGit.size > 4096) return;
  const m = /^gitdir: (.+?)\s*$/m.exec(readFileSync(join(real, ".git"), "utf8"));
  if (!m) return;
  if (foreignPointer(m[1]!, real)) return;
  const rel = relative(realpathSync(join(main, ".git", "worktrees")), realpathSync(resolve(real, m[1]!)));
  return rel && !rel.startsWith("..") && !isAbsolute(rel) && !rel.includes(sep) ? main : undefined;
}

export const dotdot = (p: string) => p.split(/[/\\]/).includes("..");

const isDir = (p: string) => lstatSync(p, { throwIfNoEntry: false })?.isDirectory() === true;
const TREE_LIMIT = 3000;
/** Whether the folder holds (below it) an entry on the deny list, or too many to look: a Grep of it would read those files. */
function treeHasDenied(dir: string): boolean {
  let seen = 0;
  const walk = (d: string): boolean => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (++seen > TREE_LIMIT || (deniedName(e.name, true) && !AGENT_DOCS.has(e.name.toLowerCase()))) return true;
      if (e.isDirectory() && walk(join(d, e.name))) return true;
    }
    return false;
  };
  return walk(dir);
}

/**
 * Git's own control files and hook folders, by name at any depth: .gitmodules, .gitattributes, .gitconfig, .gitignore, .githooks*,
 * .husky*, hooks, .lfsconfig. `.github` and `.gitlab*` hold CI files, not git's: a push (high) is what runs them.
 */
export const gitControl = (seg: string) => {
  const g = seg.toLowerCase();
  return g === "hooks" || g.startsWith(".husky") || g === ".lfsconfig" || (g.startsWith(".git") && g !== ".github" && !g.startsWith(".gitlab"));
};

/** Read-only half of `pathLow`: checks path containment under `roots`, `deniedRead`, and `treeHasDenied`. */
export function readPathLow(p: unknown, cwd: string, cwdOk = true, roots: string[] = [cwd]): boolean {
  if (typeof p !== "string" || !p || p.includes("\0") || dotdot(p)) return false;
  // A UNC or device path would reach the network (NTLM) in the lstat below: high without a file call.
  if (foreignPointer(p, cwd)) return false;
  const target = resolve(cwd, p);
  let base = target;
  const rest: string[] = [];
  while (!lstatSync(base, { throwIfNoEntry: false })) {
    rest.unshift(basename(base));
    if (dirname(base) === base) return false;
    base = dirname(base);
  }
  // Throws on a dangling symlink: caught by tier() -> high.
  const real = join(realpathSync(base), ...rest);
  for (const root of roots) {
    const realRoot = realpathSync(root);
    const rel = relative(realRoot, real);
    if (rel === "") return cwdOk;
    if (rel.split(sep)[0] === ".." || isAbsolute(rel)) continue;
    // Both the real path and the path as written (a symlinked `.git` inside the root): either denied = high.
    const raw = relative(root, target);
    const rawSegs = raw.startsWith("..") || isAbsolute(raw) ? [] : raw.split(sep);
    if (deniedRead(rel.split(sep)) || (rawSegs.length > 0 && deniedRead(rawSegs))) return false;
    return !(isDir(real) && treeHasDenied(real));
  }
  return false;
}
