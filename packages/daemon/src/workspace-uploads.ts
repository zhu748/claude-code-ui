import { createHash } from "node:crypto";
import { constants, linkSync, lstatSync, renameSync, statSync, unlinkSync, type BigIntStats } from "node:fs";
import { mkdir, open, readFile, readdir, rename, unlink, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { CHUNK_BYTES, CHUNKED_UPLOAD_ID, fileNameError, MIN_WORKSPACE_UPLOAD_CHUNK_BYTES, type ChunkedUploadAction, type WorkspaceUploadResult } from "@claude-ui/protocol";
import { OPEN_READ, OPEN_WRITE, real, sameFile, writeHandleAll } from "./fd-check.ts";
import { DUPLICATE_MAX, type FsOpResult, type FsOpsContext } from "./fs-ops.ts";

export const WORKSPACE_UPLOAD_PART = /^\.claude-ui-upload-[a-f0-9]{32}\.part$/i;
/** A workspace upload is bounded like Duplicate (the largest file write of the daemon): `begin` sizes were unbounded before,
 *  and `.part` files grow on disk before any content check runs. */
const WORKSPACE_UPLOAD_MAX_BYTES = DUPLICATE_MAX;
const TTL_MS = 24 * 60 * 60_000;
const codeOf = (err: unknown) => (err as NodeJS.ErrnoException).code;
const identity = (st: BigIntStats) => `${st.dev}:${st.ino}`;

type Job = {
  dir: string;
  dirIdentity: string;
  name: string;
  size: number;
  chunkBytes: number;
  offset: number;
  digest: string;
  updated: number;
  stageIdentity?: string;
  publishing?: string;
  copyIdentity?: string;
  result?: string;
};

type PublishedCopy = { path: string; stat: BigIntStats };
const unchanged = (a: BigIntStats, b: BigIntStats) => identity(a) === identity(b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const copyBuffer = (size: number) => Buffer.allocUnsafe(Math.min(Math.max(size, 1), 256 * 1024));

async function readPiece(file: FileHandle, buf: Buffer, pos: number, length: number) {
  let at = 0;
  while (at < length) {
    const { bytesRead } = await file.read(buf, at, length - at, pos + at);
    if (!bytesRead) throw new UploadError("upload_changed", "The upload file changed during publishing.");
    at += bytesRead;
  }
  return buf.subarray(0, length);
}

class UploadError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

const safeName = (name: unknown) => {
  if (typeof name !== "string") throw new UploadError("bad_name", "A name is required.");
  const problem = fileNameError(name, process.platform === "win32");
  if (problem || WORKSPACE_UPLOAD_PART.test(name)) throw new UploadError("bad_name", problem ?? "This name is reserved for uploads.");
  return name;
};

function statEntry(path: string) {
  try {
    return lstatSync(path, { bigint: true });
  } catch (err) {
    if (codeOf(err) !== "ENOENT") throw err;
  }
}

type UploadRequest = { path: string; id: string } & ChunkedUploadAction;

export function createWorkspaceUploads(stateDir: string, fs: Pick<FsOpsContext, "allowed" | "busy">, beforeReplace: (path: string) => void, now = Date.now, removeEmptyDir?: (dir: string) => Promise<void>) {
  const operations = new Map<string, Promise<unknown>>();
  const record = (id: string) => join(stateDir, `${id}.json`);
  const staging = (job: Job, id: string) => join(job.dir, `.claude-ui-upload-${id}.part`);

  function serial<T>(id: string, run: () => Promise<T>): Promise<T> {
    const next = (operations.get(id) ?? Promise.resolve()).catch(() => {}).then(run);
    operations.set(id, next);
    return next.finally(() => {
      if (operations.get(id) === next) operations.delete(id);
    });
  }

  async function load(id: string): Promise<Job | undefined> {
    try {
      return JSON.parse(await readFile(record(id), "utf8")) as Job;
    } catch (err) {
      if (codeOf(err) !== "ENOENT") throw err;
    }
  }

  async function save(id: string, job: Job) {
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    const next = record(id) + ".next";
    await writeFile(next, JSON.stringify({ ...job, updated: now() }), { mode: 0o600, flush: true });
    await rename(next, record(id));
  }

  function checkDir(job: Job) {
    if (fs.allowed(job.dir) !== job.dir || real(job.dir) !== job.dir || identity(statSync(job.dir, { bigint: true })) !== job.dirIdentity) {
      throw new UploadError("path_not_allowed", "The upload directory moved or is no longer allowed.");
    }
  }

  async function removeStage(job: Job, id: string) {
    if (!job.stageIdentity) return;
    try {
      checkDir(job);
    } catch (err) {
      if (err instanceof UploadError || codeOf(err) === "ENOENT") return;
      throw err;
    }
    const part = staging(job, id);
    const found = statEntry(part);
    if (found?.isFile() && identity(found) === job.stageIdentity) await unlink(part);
  }

  async function forget(job: Job, id: string, copy?: PublishedCopy) {
    // Preserve completed copies and anything that changed while the staged upload was being checked.
    if (copy && copy.stat.size < BigInt(job.size)) {
      const entry = statEntry(copy.path);
      if (entry && unchanged(entry, copy.stat) && real(copy.path) === copy.path) unlinkSync(copy.path);
    }
    await removeStage(job, id);
    if (!job.result && real(job.dir) === job.dir) await removeEmptyDir?.(job.dir);
    for (const path of [record(id) + ".next", record(id)]) {
      await unlink(path).catch((err) => {
        if (codeOf(err) !== "ENOENT") throw err;
      });
    }
  }

  async function stage(job: Job, id: string) {
    const part = staging(job, id);
    checkDir(job);
    if (!job.stageIdentity) {
      // After a restart between file creation and saving its identity, the exclusive file is still empty.
      const old = statEntry(part);
      if (old && (!old.isFile() || old.size !== 0n || old.nlink !== 1n || old.uid !== BigInt(process.getuid?.() ?? Number(old.uid)))) {
        throw new UploadError("upload_changed", "The upload's temporary file changed.");
      }
      const fh = await open(part, old ? OPEN_WRITE : OPEN_WRITE | constants.O_CREAT | constants.O_EXCL, 0o600);
      try {
        if (!sameFile(fh.fd, part)) throw new UploadError("upload_changed", "The upload's temporary file changed.");
        job.stageIdentity = identity(await fh.stat({ bigint: true }));
        await save(id, job);
      } finally {
        await fh.close();
      }
    }
    return part;
  }

  const result = (job: Job): WorkspaceUploadResult => ({ offset: job.offset, digest: job.digest, ...(job.result && { path: job.result }) });

  function publishedPath(job: Job) {
    if (!job.publishing || !job.stageIdentity) return;
    const path = join(job.dir, safeName(job.publishing));
    const entry = statEntry(path);
    if (entry?.isFile() && identity(entry) === job.stageIdentity) return path;
  }

  /** A copy has a different inode from the stage. A retry verifies its recorded inode and bytes before using it. */
  async function publishedCopy(job: Job, id: string): Promise<PublishedCopy | undefined> {
    if (!job.copyIdentity || !job.publishing || !job.stageIdentity) return;
    try {
      checkDir(job);
      const path = join(job.dir, safeName(job.publishing));
      const entry = statEntry(path);
      if (!entry?.isFile() || identity(entry) !== job.copyIdentity || entry.size > BigInt(job.size)) return;
      const part = staging(job, id);
      const source = await open(part, OPEN_READ);
      try {
        const st = await source.stat({ bigint: true });
        if (!sameFile(source.fd, part) || !st.isFile() || identity(st) !== job.stageIdentity || st.size !== BigInt(job.size)) return;
        const copy = await open(path, OPEN_READ);
        try {
          if (!sameFile(copy.fd, path) || !unchanged(entry, await copy.stat({ bigint: true }))) return;
          const size = Number(entry.size);
          const a = copyBuffer(size), b = copyBuffer(size);
          for (let pos = 0; pos < size; pos += a.length) {
            const length = Math.min(a.length, size - pos);
            if (!(await readPiece(source, a, pos, length)).equals(await readPiece(copy, b, pos, length))) return;
          }
          if (!unchanged(st, await source.stat({ bigint: true })) || !unchanged(entry, await copy.stat({ bigint: true })) || !sameFile(copy.fd, path)) return;
          return { path, stat: entry };
        } finally {
          await copy.close();
        }
      } finally {
        await source.close();
      }
    } catch (err) {
      if (err instanceof UploadError || codeOf(err) === "ENOENT") return;
      throw err;
    }
  }

  async function publishCopy(job: Job, id: string, source: FileHandle, target: string, previous?: PublishedCopy) {
    const out = await open(target, previous ? OPEN_WRITE : OPEN_WRITE | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      const st = await out.stat({ bigint: true });
      if (!sameFile(out.fd, target) || (previous && !unchanged(previous.stat, st))) {
        throw new UploadError("upload_changed", "The upload destination changed during publishing.");
      }
      if (!previous) {
        job.copyIdentity = identity(st);
        try {
          // Persist the destination identity before the first byte is written.
          await save(id, job);
        } catch (err) {
          if (sameFile(out.fd, target)) unlinkSync(target);
          throw err;
        }
      }
      checkDir(job);
      if (!sameFile(out.fd, target)) throw new UploadError("upload_changed", "The upload destination changed during publishing.");
      const buf = copyBuffer(job.size - Number(st.size));
      for (let pos = Number(st.size); pos < job.size; pos += buf.length) {
        const bytes = await readPiece(source, buf, pos, Math.min(buf.length, job.size - pos));
        await writeHandleAll(out, bytes, pos);
      }
      await out.datasync();
      if (!sameFile(out.fd, target)) throw new UploadError("upload_changed", "The upload destination changed during publishing.");
    } finally {
      await out.close();
    }
  }

  /** Recompute the chained digest once, just before publishing. A matching inode and size alone do not prove the bytes are unchanged. */
  async function verifyStage(job: Job, file: FileHandle) {
    const chunkBytes = job.chunkBytes ?? CHUNK_BYTES;
    const buf = Buffer.allocUnsafe(Math.min(job.size, chunkBytes));
    let digest = "";
    for (let offset = 0; offset < job.size; offset += chunkBytes) {
      const bytes = await readPiece(file, buf, offset, Math.min(chunkBytes, job.size - offset));
      digest = createHash("sha256").update(digest).update(bytes).digest("hex");
    }
    if (digest !== job.digest) throw new UploadError("upload_changed", "The upload's temporary file contents changed.");
  }

  async function finish(job: Job, id: string, msg: Extract<UploadRequest, { action: "finish" }>) {
    if (job.offset !== job.size) throw new UploadError("upload_offset", "The upload is incomplete.");
    // A lost reply or daemon restart after publishing still returns the original receipt.
    const published = publishedPath(job);
    if (published) {
      job.result = published;
    } else {
      const copy = await publishedCopy(job, id);
      const name = safeName(copy ? job.publishing : msg.name ?? job.name);
      const target = join(job.dir, name);
      if (!copy && job.copyIdentity && job.publishing === name && statEntry(target)) {
        throw new UploadError("exists", "The upload destination changed during publishing.");
      }
      const part = await stage(job, id);
      const fh = await open(part, OPEN_READ);
      let closed = false;
      const closeFh = async () => {
        if (closed) return;
        closed = true;
        await fh.close();
      };
      try {
        const st = await fh.stat({ bigint: true });
        if (!sameFile(fh.fd, part) || !st.isFile() || identity(st) !== job.stageIdentity || st.size !== BigInt(job.size)) {
          throw new UploadError("upload_changed", "The upload's temporary file changed.");
        }
        job.publishing = name;
        if (!copy) {
          job.copyIdentity = undefined;
          await save(id, job);
        }
        checkDir(job);
        if (!sameFile(fh.fd, part)) throw new UploadError("upload_changed", "The upload's temporary file changed.");
        const existing = statEntry(target);
        if (!copy && existing && !(msg.replace === true && existing.isFile())) throw new UploadError("exists", "A file or folder with this name already exists.");
        await verifyStage(job, fh);
        checkDir(job);
        const verified = statEntry(part);
        if (!verified || !unchanged(st, verified)) throw new UploadError("upload_changed", "The upload's temporary file changed.");
        if (copy) {
          await publishCopy(job, id, fh, target, copy);
        } else if (msg.replace === true && existing?.isFile()) {
          if (fs.busy(target)) throw new UploadError("in_use", "The upload destination is in use.");
          beforeReplace(target);
          // Close the stage handle before rename so Windows does not fail with EBUSY/EPERM.
          await closeFh();
          checkDir(job);
          const stageNow = statEntry(part);
          if (!stageNow || !unchanged(st, stageNow)) throw new UploadError("upload_changed", "The upload's temporary file changed.");
          if (fs.busy(target)) throw new UploadError("in_use", "The upload destination is in use.");
          const targetNow = statEntry(target);
          if (!targetNow || !unchanged(existing, targetNow)) throw new UploadError("exists", "The upload destination changed during publishing.");
          renameSync(part, target);
        } else {
          // Exclusive and atomic. A concurrently created name (including a symlink) is preserved.
          try {
            linkSync(part, target);
          } catch (err) {
            const c = codeOf(err);
            // Filesystems without hardlink support (exFAT, SMB, 9p): copy into an exclusively opened destination.
            if (c !== "EXDEV" && c !== "EPERM" && c !== "ENOTSUP" && c !== "EOPNOTSUPP" && c !== "EINVAL") throw err;
            await publishCopy(job, id, fh, target);
          }
        }
        job.result = target;
      } finally {
        await closeFh();
      }
    }
    await save(id, job);
    await removeStage(job, id);
    return result(job);
  }

  async function request(msg: UploadRequest): Promise<FsOpResult<WorkspaceUploadResult>> {
    if (typeof msg.id !== "string" || !CHUNKED_UPLOAD_ID.test(msg.id) || typeof msg.path !== "string") return { code: "bad_request", message: "A valid upload ID and directory are required." };
    const { id } = msg;
    return serial(id, async () => {
      try {
        // Cancel first, before the directory checks: a job whose target folder was moved or deleted must still be
        // cancellable (its stage and receipt go; `forget` tolerates a vanished directory), or it could only age out.
        if (msg.action === "cancel") {
          const job = await load(id);
          if (job) {
            if (job.result) return result(job);
            const direct = publishedPath(job);
            const copy = direct ? undefined : await publishedCopy(job, id);
            const published = direct ?? (copy?.stat.size === BigInt(job.size) ? copy.path : undefined);
            if (published) {
              job.result = published;
              await save(id, job);
              await removeStage(job, id);
              return result(job);
            }
            await forget(job, id, copy);
          }
          return { offset: 0, digest: "" };
        }
        const dir = fs.allowed(msg.path);
        if (!dir) throw new UploadError("path_not_allowed", "The upload directory is no longer allowed.");
        let job = await load(id);
        if (job && job.dir !== dir) throw new UploadError("path_not_allowed", "The upload belongs to another directory.");
        if (msg.action === "begin") {
          const name = safeName(msg.name);
          if (!Number.isSafeInteger(msg.size) || msg.size < 0) throw new UploadError("bad_request", "The upload size is invalid.");
          // Bounded like every other file write of the daemon (Duplicate's limit): an unauthenticated-size begin could
          // fill the disk with .part files before any content check ran.
          if (msg.size > WORKSPACE_UPLOAD_MAX_BYTES) throw new UploadError("too_large", `This upload is larger than ${Math.floor(WORKSPACE_UPLOAD_MAX_BYTES / 1024 / 1024)} MiB.`);
          const chunkBytes = msg.chunkBytes ?? CHUNK_BYTES;
          if (!Number.isSafeInteger(chunkBytes) || chunkBytes < MIN_WORKSPACE_UPLOAD_CHUNK_BYTES || chunkBytes > CHUNK_BYTES) throw new UploadError("bad_request", "The upload chunk size is invalid.");
          if (!job) {
            const st = statSync(dir, { bigint: true });
            if (!st.isDirectory()) throw new UploadError("not_a_dir", "The upload destination is not a directory.");
            job = { dir, dirIdentity: identity(st), name, size: msg.size, chunkBytes, offset: 0, digest: "", updated: now() };
            await save(id, job);
          }
          if (job.name !== name || job.size !== msg.size || (job.chunkBytes ?? CHUNK_BYTES) !== chunkBytes) throw new UploadError("upload_mismatch", "This upload ID belongs to another file.");
          checkDir(job);
          return result(job);
        }
        if (!job) throw new UploadError("upload_missing", "The upload has expired or was cancelled.");
        checkDir(job);
        if (job.result) return result(job);
        if (msg.action === "finish") return await finish(job, id, msg);
        if (msg.action !== "chunk") throw new UploadError("bad_request", "Unknown upload action.");
        if (!Number.isSafeInteger(msg.offset) || msg.offset < 0) throw new UploadError("bad_request", "The upload offset is invalid.");
        if (msg.offset !== job.offset) return result(job);
        const length = Math.min(job.chunkBytes ?? CHUNK_BYTES, job.size - job.offset);
        if (length === 0 || typeof msg.data !== "string" || msg.data.length !== Math.ceil(length / 3) * 4) {
          throw new UploadError("bad_request", "The upload chunk has an invalid length.");
        }
        const data = Buffer.from(msg.data, "base64");
        const digest = createHash("sha256").update(job.digest).update(data).digest("hex");
        if (data.length !== length || digest !== msg.digest) throw new UploadError("upload_checksum", "The upload chunk failed its integrity check.");
        const part = await stage(job, id);
        const fh = await open(part, OPEN_WRITE);
        try {
          const st = await fh.stat({ bigint: true });
          if (!sameFile(fh.fd, part) || !st.isFile() || identity(st) !== job.stageIdentity || st.size < BigInt(job.offset)) {
            throw new UploadError("upload_changed", "The upload's temporary file changed.");
          }
          // A partial write or a lost checkpoint is rolled back to the last acknowledged position.
          if (st.size !== BigInt(job.offset)) await fh.truncate(job.offset);
          await writeHandleAll(fh, data, job.offset);
          await fh.datasync();
          job.offset += length;
          job.digest = digest;
          await save(id, job);
        } finally {
          await fh.close();
        }
        return result(job);
      } catch (err) {
        if (err instanceof UploadError) return { code: err.code, message: err.message };
        const code = codeOf(err);
        if (code === "EEXIST") return { code: "exists", message: "A file or folder with this name already exists." };
        if (code === "ENOSPC" || code === "EDQUOT") return { code: "disk_full", message: "The destination has no space left for this upload." };
        if (code === "EACCES" || code === "EPERM" || code === "ENOTSUP" || code === "EOPNOTSUPP") return { code: "no_access", message: "The destination does not allow this upload or does not support publishing it." };
        return { code: code === "ENOENT" ? "not_found" : "fs_error", message: (err as Error).message };
      }
    });
  }

  async function sweep() {
    const entries = await readdir(stateDir).catch((err) => {
      if (codeOf(err) === "ENOENT") return [];
      throw err;
    });
    for (const entry of entries) {
      const id = entry.endsWith(".json") ? entry.slice(0, -5) : "";
      if (!CHUNKED_UPLOAD_ID.test(id) || operations.has(id)) continue;
      await serial(id, async () => {
        const job = await load(id);
        if (job && now() - job.updated > TTL_MS) await forget(job, id, job.result ? undefined : await publishedCopy(job, id));
      }).catch((err) => console.warn("workspace upload cleanup:", (err as Error).message));
    }
  }

  return { request, sweep };
}
