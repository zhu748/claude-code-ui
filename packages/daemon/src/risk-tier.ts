// The permission tier of a request (docs/spec.md "Permission tiers"): the Focus page offers Always allow and a notification card
// offers Allow once / Deny inline only for `low`. No coordinator settles a request (GH-835). Unknown -> high. Any error -> high.
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { foreignPointer } from "./remote-path.ts";
import { gitReadOnly, repoSafety, repoSafetyAsync, type RepoSafety } from "./git-readonly.ts";
import { denied, deniedName, deniedRead, dotdot, gitControl, mainCheckoutOf, readPathLow } from "./risk-paths.ts";
import { sharedLinks, under } from "./shared-dirs.ts";

export { denied, deniedName, deniedRead, gitControl, mainCheckoutOf };

export type Tier = "low" | "high";
export type TierContext = {
  cwd: string;
  blockedPath?: string;
  defaultToNo?: boolean;
  requiresUserInteraction?: boolean;
  /** The CLI runs with CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR=1: every Bash command starts in `cwd`, so a read-only git command is judged by it. */
  bashCwdPinned?: boolean;
  /** The repository facts for this decision (repoSafetyAsync, via tierAsync). Absent: read synchronously (tests, direct calls). */
  safety?: RepoSafety;
  /** tierAsync: share a repository scan in flight only if it started after this (performance.now()). */
  since?: number;
};

/** Read-only tools and the input field holding their path (absent field = the cwd for Glob; Grep needs one). */
const READ_FIELD: Record<string, string> = { Read: "file_path", NotebookRead: "notebook_path", LS: "path", Glob: "path", Grep: "path" };
const WRITE_FIELD: Record<string, string> = { Edit: "file_path", Write: "file_path", NotebookEdit: "notebook_path" };

/**
 * Inside the real cwd (symlinks resolved, a missing tail resolved through its nearest existing ancestor) and not denied.
 * ponytail: checked at settle time, the CLI writes later; a path swapped to a symlink in between escapes (TOCTOU). Closing it
 * needs the write itself to go through the daemon. `cwdOk`: the cwd itself passes (a read; not a write, not a Grep of every file).
 * A `~` path is never expanded here: its first segment holds `~`, which the deny rule refuses.
 */
export function pathLow(p: unknown, cwd: string, write: boolean, cwdOk = !write, roots: string[] = [cwd], safety?: RepoSafety): boolean {
  if (!write) return readPathLow(p, cwd, cwdOk, roots);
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
  // Writes: the cwd, then the shared folders of a worker (shared-dirs.ts): its scratch files in the main checkout, never a tracked folder.
  let facts = safety;
  const links = sharedLinks(cwd);
  for (const root of [cwd, ...links.map((d) => d.real)]) {
    const realRoot = realpathSync(root);
    const link = links.find((d) => d.real === root);
    if (link) {
      if (!under(realRoot, real)) continue;
      // A tracked folder is not scratch (RepoSafety.trackedShared): no low Write there.
      if ((facts ??= repoSafety(cwd)).trackedShared.includes(link.rel)) continue;
    }
    const rel = relative(realRoot, real);
    if (rel === "") return cwdOk;
    if (rel.split(sep)[0] === ".." || isAbsolute(rel)) continue;
    // Both the real path and the path as written (a symlinked `.git` inside the root): either denied = high.
    const raw = relative(root, target);
    const rawSegs = raw.startsWith("..") || isAbsolute(raw) ? [] : raw.split(sep);
    const segs0 = rel.split(sep);
    if ([...segs0, ...rawSegs].some(denied)) return false;
    // A repo layout: `config` next to HEAD, objects or refs, or objects/refs next to a `config` (in either order the config
    // would be repo config: core.fsmonitor, diff.external run on a later git command the user approves).
    // Git's control files and hook folders by name, at any depth (a submodule's `sub/.husky/_` too); then no Write is low in a
    // repository that is not plain (hooks, programs or includes in its config, submodules, nested repositories, unreadable), nor into what its config names.
    if ([...segs0, ...rawSegs].some(gitControl) || gitRunsIt(real, cwd, facts)) return false;
    const has = (dir: string, n: string) => !!lstatSync(join(dir, n), { throwIfNoEntry: false });
    const segs = segs0;
    for (let i = 0; i < segs.length; i++) {
      const dir = join(realRoot, ...segs.slice(0, i));
      const seg = segs[i]!.toLowerCase();
      // A nested repository below a shared folder (a clone): its config and hooks are its own.
      if (link && has(dir, ".git")) return false;
      if (seg === "config" && i === segs.length - 1 && ["HEAD", "objects", "refs"].some((n) => has(dir, n))) return false;
      if ((seg === "objects" || seg === "refs") && has(dir, "config")) return false;
    }
    // A hard link shares its content with a file that may be outside the cwd.
    return !(!rest.length && lstatSync(real).nlink > 1);
  }
  return false;
}
/** Whether a Write must be high because git could run it: the repository is not plain (repoSafety), or its config names the path. */
function gitRunsIt(real: string, cwd: string, safety?: RepoSafety): boolean {
  const s = safety ?? repoSafety(cwd);
  return (
    s.unsafe ||
    s.protectedPaths.some((d) => {
      const rel = relative(d, real);
      return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
    })
  );
}

/** A glob relative to the cwd: no absolute start, no `..`, no `~`. */
const globLow = (g: unknown) => g === undefined || (typeof g === "string" && !!g && !isAbsolute(g) && !/^([\\/]|[A-Za-z]:)/.test(g) && !dotdot(g) && !g.startsWith("~"));

function classify(tool: string, input: Record<string, unknown>, ctx: TierContext): Tier {
  if (ctx.blockedPath || ctx.defaultToNo === true || ctx.requiresUserInteraction === true) return "high";
  if (tool === "TodoWrite" || tool === "WebSearch") return "low";
  if (Object.hasOwn(READ_FIELD, tool)) {
    const p = input[READ_FIELD[tool]!];
    const main = mainCheckoutOf(ctx.cwd);
    // Grep reads file contents: a search of the whole root may hit `.env` and other denied files, so it names a path below it.
    const pathOk = tool === "Glob" && p === undefined ? true : pathLow(p, ctx.cwd, false, tool !== "Grep", main ? [ctx.cwd, main] : [ctx.cwd]);
    const globOk =
      tool === "Glob" ? input.pattern !== undefined && globLow(input.pattern) : tool === "Grep" ? input.glob === undefined || (globLow(input.glob) && !(input.glob as string).split(/[/\\]/).some(denied)) : true;
    return pathOk && globOk ? "low" : "high";
  }
  if (Object.hasOwn(WRITE_FIELD, tool)) return pathLow(input[WRITE_FIELD[tool]!], ctx.cwd, true, false, [ctx.cwd], ctx.safety) ? "low" : "high";
  // Bash: only a read-only git command, and only when the CLI's shell cwd is pinned to the cwd (git-readonly.ts). Every other
  // command can run code the worker wrote. mcp__*, ExitPlanMode, Agent, WebFetch, Skill and every unknown name: high.
  if (tool === "Bash") return ctx.bashCwdPinned === true && gitReadOnly(input, ctx.cwd, ctx.safety) ? "low" : "high";
  return "high";
}

export function tier(tool: string, input: unknown, ctx: TierContext): Tier {
  try {
    if (!input || typeof input !== "object" || Array.isArray(input)) return "high";
    return classify(tool, input as Record<string, unknown>, ctx);
  } catch {
    return "high";
  }
}

/**
 * tier() with the repository facts read off the event loop (repoSafetyAsync) when the tool needs them (a write, a pinned Bash).
 * Never rejects: any error is high. What the daemon calls; tier() with `ctx.safety` then decides synchronously.
 */
export async function tierAsync(tool: string, input: unknown, ctx: TierContext): Promise<Tier> {
  try {
    const needs = Object.hasOwn(WRITE_FIELD, tool) || (tool === "Bash" && ctx.bashCwdPinned === true);
    const safety = needs && !ctx.safety ? await repoSafetyAsync(ctx.cwd, ctx.since) : ctx.safety;
    return tier(tool, input, { ...ctx, ...(safety ? { safety } : {}) });
  } catch {
    return "high";
  }
}
