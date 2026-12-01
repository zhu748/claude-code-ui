// Fuzzy file search for @-mention autocomplete and quick open (`fs.search`).
import { readdir } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import fuzzysort from "fuzzysort";
import type { GitRepo } from "@claude-ui/protocol";
import { limiter, pinEnv, topIn } from "./git.ts";
import { runGit } from "./git-runner.ts";

const SKIP = new Set([".git", "node_modules"]);
export const searchLimits = { entries: 20_000, ttl: 10_000, cached: 64 };
const gitSlot = limiter(4);

/** Paths under `dir`, relative, folders with a trailing slash, breadth-first. Symlinked folders are listed, not entered; neither are the `stop` folders (repositories, listed by git). */
async function walk(dir: string, stop: Set<string>): Promise<string[]> {
  const out: string[] = [];
  const queue = [""];
  for (let next = 0; next < queue.length && out.length < searchLimits.entries; next++) {
    const rel = queue[next]!;
    let entries;
    try {
      entries = await readdir(join(dir, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (out.length >= searchLimits.entries) break;
      if (SKIP.has(e.name)) continue;
      const p = rel + e.name;
      if (e.isDirectory()) {
        out.push(`${p}/`);
        if (!stop.has(p)) queue.push(`${p}/`);
      } else out.push(p);
    }
  }
  return out;
}

const listings = new Map<string, { at?: number; files: Promise<string[] | undefined> }>();
const contains = (dir: string, path: string) => {
  const rel = relative(dir, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};
/** Drops listings containing `path` and listings inside it when a whole directory is moved or removed. */
export const clearSearchCache = (path?: string) => {
  if (path === undefined) return void listings.clear();
  for (const dir of listings.keys()) if (contains(dir, path) || contains(path, dir)) listings.delete(dir);
};

/** Cached listing per repository: `ttl` ms, the in-flight load is shared, a failed load is not kept, at most `cached` repositories. */
function gitFiles(dir: string, allowed: (p: string) => boolean): Promise<string[] | undefined> {
  const hit = listings.get(dir);
  if (hit && (hit.at === undefined || Date.now() - hit.at < searchLimits.ttl)) return hit.files;
  const files = gitSlot(() => loadGitFiles(dir, allowed)).then((files) => {
    entry.at = Date.now();
    return files;
  }, () => {
    if (listings.get(dir) === entry) listings.delete(dir);
    return undefined;
  });
  const entry: { at?: number; files: Promise<string[] | undefined> } = { files };
  listings.delete(dir);
  listings.set(dir, entry);
  for (const k of listings.keys()) if (listings.size > searchLimits.cached) listings.delete(k);
  return files;
}

/** Undefined outside a readable worktree or in an explicitly opened ignored folder. A valid empty listing still respects ignore rules. */
async function loadGitFiles(dir: string, allowed: (p: string) => boolean): Promise<string[] | undefined> {
  const top = await topIn(dir, allowed);
  if (!top) return undefined;
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", ...(await pinEnv(top)) };
  const git = (args: string[]) => runGit({ cwd: dir, args: ["-c", "core.fsmonitor=false", "-c", "protocol.allow=never", ...args], env, maxBuffer: 64 << 20, idempotent: true });
  const ls = (...args: string[]) => git(["ls-files", "-z", ...args]).then((r) => r.stdout.toString("utf8").split("\0").filter(Boolean));
  const [files, del] = await Promise.all([ls("--cached", "--others", "--exclude-standard"), ls("--deleted")]);
  if (!files.length && dir !== top) return git(["check-ignore", "--quiet", "--", "."]).then(() => undefined, () => files);
  const deleted = new Set(del);
  return files.filter((f) => !deleted.has(f) && !f.split("/").some((s) => SKIP.has(s))).slice(0, searchLimits.entries);
}

const depth = (p: string) => p.replace(/\/$/, "").split("/").length;

/**
 * Prepared fuzzysort targets of the last searched folders, current paths only. Passing string targets to fuzzysort.go would fill its global
 * cache with every path ever searched for the daemon's lifetime (~37 MB per 20 000 paths); preparing is what makes a repeat search fast.
 */
const PREPARED_DIRS = 2;
const prepared = new Map<string, { paths: string[]; byPath: Map<string, Fuzzysort.Prepared>; targets: Fuzzysort.Prepared[] }>();

/** Total prepared targets kept (tests). */
export const preparedCount = () => [...prepared.values()].reduce((n, m) => n + m.byPath.size, 0);

function targets(dir: string, paths: string[]) {
  const old = prepared.get(dir);
  const reuse = old && paths.length === old.paths.length && paths.every((p, i) => p === old.paths[i]);
  const byPath = reuse ? old.byPath : new Map(paths.map((p) => [p, old?.byPath.get(p) ?? fuzzysort.prepare(p)]));
  const next = reuse ? old : { paths: [...paths], byPath, targets: [...byPath.values()] };
  prepared.delete(dir);
  prepared.set(dir, next);
  for (const d of prepared.keys()) if (prepared.size > PREPARED_DIRS) prepared.delete(d);
  return next.targets;
}

/** fuzzysort, as OpenCode's file search: case-insensitive, contiguous and word-start matches first. An empty query lists shallow and short paths first. */
export function fuzzyRank(paths: string[], query: string, dir?: string, limit?: number): string[] {
  if (limit === 0) return [];
  if (query) return fuzzysort.go(query, dir ? targets(dir, paths) : paths.map((p) => fuzzysort.prepare(p)), { limit }).map((r) => r.target);
  return paths.map((path) => ({ path, depth: depth(path) }))
    .sort((a, b) => a.depth - b.depth || a.path.length - b.path.length || a.path.localeCompare(b.path))
    .slice(0, limit).map(({ path }) => path);
}

/**
 * Respects .gitignore inside a git work tree; a folder git lists nothing for (not a repo, or ignored as a whole) is walked.
 * `repos` (git.repos of `dir`): each repository strictly under `dir` is listed by its own git, a nested folder or gitlink is replaced by its files.
 */
export async function searchFiles(dir: string, query: string, limit = 50, repos: GitRepo[] = [], allowed: (p: string) => boolean = () => true): Promise<string[]> {
  const inner = repos.filter((r) => !r.outsideRoots && r.rel !== "" && r.rel !== ".." && !r.rel.startsWith("../")).sort((a, b) => b.rel.length - a.rel.length);
  const byPath = new Map(inner.map((r) => [r.rel, r]));
  const ownerOf = (p: string) => {
    for (let end = p.length; end > 0; end = p.lastIndexOf("/", end - 1)) {
      const owner = byPath.get(p.slice(0, end));
      if (owner) return owner;
    }
  };
  const [rootFiles, ...nested] = await Promise.all([
    gitFiles(dir, allowed).then((top) => top ? (inner.length ? top.filter((p) => !ownerOf(p)) : top) : walk(dir, new Set(byPath.keys()))),
    ...inner.map(async (r) => (await gitFiles(r.path, allowed) ?? []).map((f) => `${r.rel}/${f}`).filter((p) => ownerOf(p) === r)),
  ]);
  // Fair share: a huge parent must not starve the nested repositories of the cap.
  const lists = [rootFiles!, ...nested];
  const share = Math.ceil(searchLimits.entries / lists.length);
  const taken = lists.map((l) => l.slice(0, share));
  let room = searchLimits.entries - taken.reduce((n, l) => n + l.length, 0);
  const files = taken.map((t, i) => {
    const extra = lists[i]!.slice(t.length, t.length + Math.max(room, 0));
    room -= extra.length;
    return [...t, ...extra];
  });
  const out = new Set<string>(inner.map((r) => `${r.rel}/`));
  for (const f of files.flat()) {
    for (let i = f.indexOf("/"); i > 0; i = f.indexOf("/", i + 1)) out.add(f.slice(0, i + 1));
    out.add(f);
  }
  for (const r of inner) for (let i = r.rel.indexOf("/"); i > 0; i = r.rel.indexOf("/", i + 1)) out.add(r.rel.slice(0, i + 1));
  return fuzzyRank([...out].slice(0, searchLimits.entries), query, dir, limit);
}
