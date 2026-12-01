// fs.upload storage: one private folder per session under a stable parent (docs/spec.md "Uploads").
import { CHUNKED_UPLOAD_ID, DRAFT_TOKEN, MAX_UPLOAD_BYTES, type AttachmentEntry, type AttachmentKey, type AttachmentReadResult, type ChunkedUploadAction, type WorkspaceUploadResult } from "@claude-ui/protocol";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync, type BigIntStats } from "node:fs";
import { lstat, readdir, rm, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative, sep, win32 } from "node:path";
import { configDir } from "./token.ts";
import { openChecked, OPEN_READ, readAll, readAt, readdirChecked, real } from "./fd-check.ts";
import type { FsOpResult } from "./fs-ops.ts";
import { WORKSPACE_UPLOAD_PART, createWorkspaceUploads } from "./workspace-uploads.ts";

/** A session id as a folder name: lowercase only (Windows and macOS file systems ignore case). */
export const SESSION_DIR = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const DRAFT_TTL_MS = 24 * 3600_000;
export const ORPHAN_AGE_MS = 24 * 3600_000;
export const MAX_DRAFTS = 1000;

/** Default parent: %LOCALAPPDATA%\claude-ui\uploads on Windows (configDir()/uploads without it), configDir()/uploads elsewhere. */
export function defaultUploadsDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, config: string = configDir(env, platform)): string {
  return platform === "win32" && env.LOCALAPPDATA ? win32.join(env.LOCALAPPDATA, "claude-ui", "uploads") : join(config, "uploads");
}

type Draft = { id: string; at: number; claimed: boolean };
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const BUCKET_ID = /^(?:[A-Za-z0-9]{6}|[a-f0-9]{32})$/;
const versionOf = (stat: BigIntStats) => hash(`${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`).slice(0, 24);
const gone = (error: unknown) => ["ENOENT", "ECHANGED", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "");

function displayName(name: string, head: Buffer) {
  if (head.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return name + ".png";
  if (head[0] === 255 && head[1] === 216 && head[2] === 255) return name + ".jpg";
  if (/^GIF8[79]a/.test(head.toString("ascii", 0, 6))) return name + ".gif";
  if (head.toString("ascii", 0, 4) === "RIFF" && head.toString("ascii", 8, 12) === "WEBP") return name + ".webp";
  return name;
}

/** Keeps the filesystem namespace UUID-shaped for OpenCode's session IDs as well. */
export function uploadStorageId(session: string) {
  return SESSION_DIR.test(session) ? session : hash(`session:${session}`).slice(0, 32).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

export function createUploads(o: { dir?: string; now?: () => number; uid?: number | undefined } = {}) {
  const now = o.now ?? Date.now;
  const uid = "uid" in o ? o.uid : process.getuid?.();

  /** A directory made by us: not a symlink, ours, 0700. Throws otherwise. */
  const verify = (path: string, fixMode = true) => {
    const st = lstatSync(path);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`not a plain directory: ${path}`);
    if (uid !== undefined && st.uid !== uid) throw new Error(`not owned by this user: ${path}`);
    if (fixMode) chmodSync(path, 0o700);
  };
  const open = (dir: string) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    verify(dir);
    return dir;
  };
  const parent = (() => {
    if (o.dir === undefined) return mkdtempSync(join(tmpdir(), "claude-ui-"));
    try {
      return open(o.dir);
    } catch (e) {
      console.error(`uploads: ${o.dir} is not usable, using a temporary folder:`, e);
      return mkdtempSync(join(tmpdir(), "claude-ui-"));
    }
  })();

  const check = (id: string) => {
    if (typeof id !== "string" || !SESSION_DIR.test(id)) throw new Error("invalid session id");
    return join(parent, id);
  };
  const canonicalParent = real(parent) ?? parent;
  const drafts = new Map<string, Draft>();
  const expired = (d: Draft) => now() - d.at > DRAFT_TTL_MS;
  const draftDir = join(parent, ".drafts");
  const draftFile = (key: string) => join(draftDir, key + ".json");
  function saveDraft(key: string, draft: Draft) {
    open(draftDir);
    const file = draftFile(key);
    const next = file + ".next";
    writeFileSync(next, JSON.stringify(draft), { mode: 0o600 });
    renameSync(next, file);
    drafts.set(key, draft);
  }
  function dropDraft(key: string) {
    drafts.delete(key);
    rmSync(draftFile(key), { force: true });
  }
  try {
    verify(draftDir);
    for (const entry of readdirSync(draftDir)) {
      if (!/^[a-f0-9]{64}\.json$/.test(entry)) continue;
      const key = entry.slice(0, -5);
      try {
        const file = draftFile(key);
        if (!lstatSync(file).isFile()) continue;
        const draft = JSON.parse(readFileSync(file, "utf8")) as Draft;
        if (SESSION_DIR.test(draft.id) && Number.isFinite(draft.at) && typeof draft.claimed === "boolean" && !expired(draft)) drafts.set(key, draft);
        else dropDraft(key);
      } catch (err) {
        console.warn("uploads: could not restore a draft checkpoint:", (err as Error).message);
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.warn("uploads: draft checkpoints unavailable:", (err as Error).message);
  }

  function allowedChunkDir(value: unknown) {
    if (typeof value !== "string") return;
    const [owner, leaf, extra] = relative(canonicalParent, value).split(sep);
    if (!owner || !SESSION_DIR.test(owner) || !leaf?.startsWith("u-") || !CHUNKED_UPLOAD_ID.test(leaf.slice(2)) || extra !== undefined) return;
    if (real(value) !== value) return;
    verify(join(canonicalParent, owner), false);
    verify(value, false);
    return value;
  }
  const chunked = createWorkspaceUploads(join(parent, ".jobs"), { allowed: allowedChunkDir, busy: () => false }, () => {}, now,
    (dir) => rmdir(dir).catch(() => {}));

  function privateAttachmentDir(owner: string, id: string, create: boolean) {
    check(owner);
    const root = join(canonicalParent, owner);
    const dir = join(root, `u-${id}`);
    if (create) {
      open(root);
      open(dir);
    }
    return allowedChunkDir(dir);
  }

  function managedDirectory(owner: string, id?: string) {
    check(owner);
    if (id !== undefined && (typeof id !== "string" || !BUCKET_ID.test(id))) return;
    const root = join(canonicalParent, owner);
    const dir = id === undefined ? root : join(root, `u-${id}`);
    if (real(dir) !== dir) return;
    verify(root, false);
    if (id !== undefined) verify(dir, false);
    return dir;
  }

  /** Each upload has one published file. Partial uploads and other session-generated files have no catalog entry. */
  function managedEntry(owner: string, id: string): AttachmentEntry | undefined {
    if (typeof id !== "string" || !BUCKET_ID.test(id)) return;
    const dir = managedDirectory(owner, id);
    if (!dir) return;
    const files = readdirChecked(dir).filter((entry) => entry.isFile() && !WORKSPACE_UPLOAD_PART.test(entry.name));
    if (files.length !== 1) return;
    const raw = files[0]!.name;
    const path = join(dir, raw);
    const st = lstatSync(path, { bigint: true });
    if (!st.isFile() || real(path) !== path) return;
    let name = raw;
    if (raw === "image" && CHUNKED_UPLOAD_ID.test(id)) {
      const fd = openChecked(path, OPEN_READ);
      try { name = displayName(raw, readAt(fd, 0, 12)); } finally { closeSync(fd); }
    }
    return { id, name, path, version: versionOf(st), size: Number(st.size), mtime: Number(st.mtimeMs) };
  }

  return {
    parent,
    /** <parent>/<id>, created and verified 0700; throws on a bad id or a folder that is not ours. */
    dirFor(id: string): string {
      const dir = check(id);
      try {
        mkdirSync(dir, { mode: 0o700 });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
      verify(dir);
      return dir;
    },
    /** Writes `data` as <parent>/<id>/u-XXXXXX/<name> (0600); returns the path. */
    store(id: string, name: string, data: Buffer): string {
      const dir = this.dirFor(id);
      // basename: the name must not climb out of the upload folder.
      const file = join(mkdtempSync(join(dir, "u-")), basename(name).replace(/^\.+/, "") || "file");
      writeFileSync(file, data, { mode: 0o600 });
      return file;
    },
    async transfer(owner: string, id: string, action: ChunkedUploadAction): Promise<FsOpResult<WorkspaceUploadResult>> {
      if (typeof id !== "string" || !CHUNKED_UPLOAD_ID.test(id)) return { code: "bad_upload", message: "Invalid attachment ID." };
      if (action.action === "begin" && action.size > MAX_UPLOAD_BYTES) return { code: "too_large", message: "This attachment is larger than 20 MiB." };
      // The client gives the file name once. Attachment commits always keep the private directory's existing contents.
      const path = privateAttachmentDir(owner, id, action.action === "begin");
      if (!path) return action.action === "cancel" ? { offset: 0, digest: "" } : { code: "upload_missing", message: "This attachment upload is missing." };
      return chunked.request({ ...(action.action === "finish" ? { action: "finish" as const } : action), id, path });
    },
    readImage(owner: string, id: string, max: number) {
      const dir = privateAttachmentDir(owner, id, false);
      if (!dir) return;
      const path = join(dir, "image");
      const fd = openChecked(path, OPEN_READ);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || !stat.size || stat.size > max) return;
        const data = readAll(fd, stat.size);
        if (data.length === stat.size) return data;
      } finally {
        closeSync(fd);
      }
    },
    listAttachments(owner: string): AttachmentEntry[] {
      const dir = managedDirectory(owner);
      if (!dir) return [];
      const entries: AttachmentEntry[] = [];
      for (const bucket of readdirChecked(dir)) {
        if (!bucket.isDirectory() || !bucket.name.startsWith("u-")) continue;
        try {
          const entry = managedEntry(owner, bucket.name.slice(2));
          if (entry) entries.push(entry);
        } catch (error) {
          if (!gone(error)) throw error;
        }
      }
      return entries;
    },
    readAttachment(owner: string, key: AttachmentKey, offset: number, length: number): AttachmentReadResult | undefined {
      try {
        const entry = managedEntry(owner, key.id);
        if (!entry || entry.version !== key.version) return;
        const fd = openChecked(entry.path, OPEN_READ);
        try {
          const st = fstatSync(fd, { bigint: true });
          if (!st.isFile() || versionOf(st) !== entry.version) return;
          const data = readAt(fd, offset, Math.max(0, Math.min(length, entry.size - offset)));
          return { name: entry.name, size: entry.size, mtime: entry.mtime, mime: "application/octet-stream", data: data.toString("base64") };
        } finally {
          closeSync(fd);
        }
      } catch (error) {
        if (!gone(error)) throw error;
      }
    },
    deleteAttachment(owner: string, key: AttachmentKey) {
      try {
        const entry = managedEntry(owner, key.id);
        if (!entry || entry.version !== key.version) return false;
        unlinkSync(entry.path);
      } catch (error) {
        if (gone(error)) return false;
        throw error;
      }
      try { rmdirSync(join(canonicalParent, owner, `u-${key.id}`)); } catch {}
      return true;
    },
    sweepChunks: chunked.sweep,
    /** The id behind a draft token, made on first use. Synchronous: concurrent uploads of one attach share the id. */
    ownerOfDraft(token: string): string | undefined {
      if (typeof token !== "string" || !DRAFT_TOKEN.test(token)) return undefined;
      const key = hash(token);
      const t = now();
      const d = drafts.get(key);
      // A claimed token is spent: the session has an id of its own to upload with (a copy of the token must not reach its folder).
      if (d?.claimed && !expired(d)) return undefined;
      if (d && !expired(d)) {
        if (t - d.at >= 60_000) saveDraft(key, { ...d, at: t });
        return d.id;
      }
      if (d) dropDraft(key);
      if (drafts.size >= MAX_DRAFTS) {
        let oldest: string | undefined;
        for (const [k, v] of drafts) if (oldest === undefined || v.at < drafts.get(oldest)!.at) oldest = k;
        if (oldest !== undefined) dropDraft(oldest);
      }
      const id = randomUUID();
      saveDraft(key, { id, at: t, claimed: false });
      return id;
    },
    /** One claim per token: the id of its uploads, for the session that is being created. */
    claim(token: string): string | undefined {
      if (typeof token !== "string" || !DRAFT_TOKEN.test(token)) return undefined;
      const key = hash(token);
      const d = drafts.get(key);
      if (!d || d.claimed || expired(d)) return undefined;
      saveDraft(key, { ...d, claimed: true, at: now() });
      return d.id;
    },
    draftClaimed(token: string): boolean {
      const d = drafts.get(hash(token));
      return !!d?.claimed && !expired(d);
    },
    knownDraft(token: string): string | undefined {
      const d = drafts.get(hash(token));
      return d && !d.claimed && !expired(d) ? d.id : undefined;
    },
    hasDraftId(id: string): boolean {
      for (const d of drafts.values()) if (d.id === id && !expired(d)) return true;
      return false;
    },
    /** Deletes <parent>/<id> (a symlink there: only the link). Never touches anything outside the parent. */
    async remove(id: string): Promise<void> {
      if (typeof id !== "string" || !SESSION_DIR.test(id)) return;
      for (const [k, d] of drafts) if (d.id === id) dropDraft(k);
      const dir = join(parent, id);
      const st = await lstat(dir).catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? undefined : Promise.reject(e)));
      if (!st) return;
      if (st.isSymbolicLink() || !st.isDirectory()) await unlink(dir);
      else await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    },
    /** Removes folders of no known session that nothing wrote to for ORPHAN_AGE_MS; returns their ids. */
    async sweep(known: (id: string) => boolean | Promise<boolean>): Promise<string[]> {
      const removed: string[] = [];
      for (const [key, draft] of drafts) if (expired(draft)) dropDraft(key);
      let names: string[];
      try {
        names = readdirSync(parent);
      } catch (e) {
        // The uploads folder went away (a daemon closing in a scratch dir): nothing to sweep.
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return removed;
        throw e;
      }
      for (const name of names) {
        try {
          if (!SESSION_DIR.test(name)) continue;
          const dir = join(parent, name);
          const st = await lstat(dir);
          if (st.isSymbolicLink() || !st.isDirectory()) {
            await unlink(dir);
            continue;
          }
          if (await known(name)) continue;
          let newest = st.mtimeMs;
          for (const c of await readdir(dir)) if (c.startsWith("u-")) newest = Math.max(newest, (await lstat(join(dir, c))).mtimeMs);
          if (now() - newest < ORPHAN_AGE_MS) continue;
          await this.remove(name);
          removed.push(name);
        } catch (e) {
          console.error(`uploads: sweep of ${name} failed:`, e);
        }
      }
      return removed;
    },
  };
}
