import { CHUNK_BYTES, MIN_WORKSPACE_UPLOAD_CHUNK_BYTES, copyName, type ChunkedUploadAction, type WorkspaceUploadResult } from "@claude-ui/protocol";
import type { connect, Request, RequestError } from "./client.ts";
import { treeClipboard } from "./tree-clipboard.ts";
import { chooseChunkSize, createChunkTransfer, fileUploadSource, isUploadConnectionError, sampleUpload, uploadError, uploadId, uploadTimeout } from "./chunked-upload.ts";

type Client = Pick<ReturnType<typeof connect>, "request">;
type UploadAction = Extract<Request, { type: "fs.workspaceUpload" }>;
type Phase = "queued" | "uploading" | "checking" | "waiting" | "paused" | "needsFile" | "error" | "done" | "cancelling";

export type UploadJob = {
  id: string;
  dir: string;
  side: string;
  name: string;
  size: number;
  chunkBytes?: number;
  phase: Phase;
  offset: number;
  sample?: string;
  output?: string;
  copy?: number;
  replace?: boolean;
  code?: string;
  message?: string;
  path?: string;
};

const STORAGE_PREFIX = "claude-ui.workspace-upload.";
const EMPTY: readonly UploadJob[] = [];
function restore(prefix: string, storage?: Storage) {
  if (!storage) return [];
  let keys: string[];
  try { keys = Object.keys(storage); } catch { return []; }
  const jobs: UploadJob[] = [];
  for (const key of keys) {
    if (!key.startsWith(prefix)) continue;
    try {
      const job = JSON.parse(storage.getItem(key) ?? "null") as UploadJob | null;
      if (!job || typeof job.id !== "string" || !/^[a-f0-9]{32}$/.test(job.id) || key !== prefix + job.id ||
        typeof job.dir !== "string" || !job.dir || typeof job.side !== "string" || !job.side || typeof job.name !== "string" || !job.name ||
        !Number.isSafeInteger(job.size) || job.size < 0 || !Number.isSafeInteger(job.offset) || job.offset < 0 || job.offset > job.size ||
        (job.chunkBytes !== undefined && (!Number.isSafeInteger(job.chunkBytes) || job.chunkBytes < MIN_WORKSPACE_UPLOAD_CHUNK_BYTES || job.chunkBytes > CHUNK_BYTES)) ||
        (job.sample !== undefined && (typeof job.sample !== "string" || !/^[a-f0-9]{64}$/.test(job.sample))) ||
        (job.output !== undefined && typeof job.output !== "string") ||
        (job.copy !== undefined && (!Number.isSafeInteger(job.copy) || job.copy < 1)) ||
        (job.replace !== undefined && typeof job.replace !== "boolean") || job.phase === "done") continue;
      jobs.push({ ...job, phase: job.phase === "cancelling" ? "cancelling" : "needsFile" });
    } catch {
      // A damaged checkpoint must not hide the other recoverable uploads.
    }
  }
  return jobs;
}

export function createWorkspaceUploadQueue(scope: string, storage?: Storage) {
  const prefix = STORAGE_PREFIX + scope + ".";
  let jobs: readonly UploadJob[] = scope ? restore(prefix, storage) : EMPTY;
  let client: Client | undefined;
  let active: { id: string; controller: AbortController } | undefined;
  const listeners = new Set<() => void>();
  const files = new Map<string, File>();
  const transfers = new Map<string, ReturnType<typeof createChunkTransfer>>();
  const retries = new Map<string, { count: number; timer?: ReturnType<typeof setTimeout> }>();
  const get = (id: string) => jobs.find((job) => job.id === id);
  const emit = () => listeners.forEach((listener) => listener());

  function persist(job: UploadJob) {
    try {
      if (job.phase === "done") storage?.removeItem(prefix + job.id);
      else storage?.setItem(prefix + job.id, JSON.stringify({
        id: job.id, dir: job.dir, side: job.side, name: job.name, size: job.size, chunkBytes: job.chunkBytes, phase: job.phase,
        output: job.output, copy: job.copy, replace: job.replace, offset: job.offset, sample: job.sample,
      }));
    } catch {
      // A storage quota or private mode only affects recovery after a page reload.
    }
  }

  function update(id: string, change: Partial<UploadJob>, save = true) {
    const current = get(id);
    if (!current) return;
    const job = { ...current, ...change };
    jobs = jobs.map((entry) => entry.id === id ? job : entry);
    if (save) persist(job);
    emit();
  }

  function clearRetry(id: string) {
    clearTimeout(retries.get(id)?.timer);
    retries.delete(id);
  }

  function remove(id: string) {
    clearRetry(id);
    files.delete(id);
    transfers.delete(id);
    try { storage?.removeItem(prefix + id); } catch {}
    jobs = jobs.filter((job) => job.id !== id);
    emit();
  }

  function complete(job: UploadJob, path: string) {
    files.delete(job.id);
    transfers.delete(job.id);
    clearRetry(job.id);
    treeClipboard.notifyChanged(job.side, job.dir);
    update(job.id, { phase: "done", offset: job.size, path });
  }

  async function send(connection: Client, job: UploadJob, action: ChunkedUploadAction, signal: AbortSignal) {
    const message: UploadAction = { type: "fs.workspaceUpload", id: job.id, path: job.dir, side: job.side, ...action };
    return connection.request<WorkspaceUploadResult>(message, { timeoutMs: uploadTimeout(action), signal });
  }

  async function transfer(job: UploadJob, connection: Client, signal: AbortSignal) {
    const file = files.get(job.id)!;
    update(job.id, { phase: "uploading", code: undefined, message: undefined }, false);
    let run = transfers.get(job.id);
    if (!run) {
      const source = fileUploadSource(file);
      const sample = await sampleUpload(source, signal);
      if (job.sample && sample !== job.sample) throw uploadError("upload_mismatch");
      if (!job.sample) update(job.id, { sample });
      run = createChunkTransfer(source, job.chunkBytes ?? CHUNK_BYTES);
      transfers.set(job.id, run);
    }
    let previous = job.offset;
    const path = await run((action) => send(connection, job, action, signal), {
      signal,
      progress: (offset, checking) => {
        if (!checking && offset > previous) clearRetry(job.id);
        previous = offset;
        update(job.id, { phase: checking ? "checking" : "uploading", offset }, offset === job.size || (offset > 0 && offset % (8 * CHUNK_BYTES) === 0));
      },
      finish: { name: job.output, replace: job.replace },
    });
    complete(job, path);
  }

  function retry(id: string, cancelling: boolean) {
    if (!client) {
      if (!cancelling) update(id, { phase: "waiting" }, false);
      return;
    }
    const count = (retries.get(id)?.count ?? 0) + 1;
    const wait = Math.min(15_000, 500 * 2 ** Math.min(count, 5));
    const timer = setTimeout(() => {
      retries.set(id, { count });
      if (get(id)?.phase === "waiting") update(id, { phase: "queued" }, false);
      pump();
    }, wait);
    retries.set(id, { count, timer });
    if (!cancelling) update(id, { phase: "waiting" }, false);
  }

  function pump() {
    if (!client || active) return;
    const connection = client;
    const job = jobs.find((item) => (item.phase === "queued" || item.phase === "cancelling") && !retries.get(item.id)?.timer);
    if (!job) return;
    const controller = new AbortController();
    active = { id: job.id, controller };
    void (async () => {
      try {
        if (job.phase === "cancelling") {
          const result = await send(connection, job, { action: "cancel" }, controller.signal);
          if (result.path) complete(job, result.path);
          else remove(job.id);
        } else await transfer(job, connection, controller.signal);
      } catch (err) {
        const current = get(job.id);
        if (!current || current.phase === "paused" || (current.phase === "cancelling" && job.phase !== "cancelling")) return;
        const error = err as RequestError;
        if (error.name === "AbortError") return;
        if (isUploadConnectionError(error) || client !== connection) return retry(job.id, job.phase === "cancelling");
        if (error.code === "upload_mismatch" || error.name === "NotReadableError" || error.name === "NotFoundError") {
          files.delete(job.id);
          transfers.delete(job.id);
          return update(job.id, { phase: "needsFile", code: error.code, message: error.message });
        }
        if (job.phase === "cancelling" && (error.code === "path_not_allowed" || error.code === "not_found" || error.code === "unknown_type")) return remove(job.id);
        update(job.id, { phase: "error", code: error.code, message: error.message });
      } finally {
        if (get(job.id)?.phase === "uploading" || get(job.id)?.phase === "checking") update(job.id, { phase: "queued" }, false);
        active = undefined;
        pump();
      }
    })();
  }

  return {
    get: () => jobs,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    connect(next?: Client) {
      if (client && client !== next) active?.controller.abort();
      client = next;
      if (!client) for (const id of retries.keys()) clearRetry(id);
      if (client) {
        for (const job of jobs) {
          if (job.phase !== "waiting" && job.phase !== "cancelling") continue;
          clearRetry(job.id);
          if (job.phase === "waiting") update(job.id, { phase: "queued" }, false);
        }
        pump();
      }
    },
    add(selected: readonly File[], dir: string, side: string) {
      const chunkBytes = chooseChunkSize();
      const incoming = selected.map((file): UploadJob => {
        const id = uploadId();
        files.set(id, file);
        return { id, dir, side, name: file.name, size: file.size, chunkBytes, phase: "queued", offset: 0 };
      });
      jobs = [...jobs, ...incoming];
      incoming.forEach(persist);
      emit();
      pump();
    },
    pause(id: string) {
      clearRetry(id);
      update(id, { phase: "paused" });
      if (active?.id === id) active.controller.abort();
      pump();
    },
    resume(id: string, file?: File) {
      const job = get(id);
      if (!job) return;
      if (file) {
        if (file.name !== job.name || file.size !== job.size) return update(id, { phase: "needsFile", code: "upload_mismatch" });
        files.set(id, file);
        transfers.delete(id);
      }
      clearRetry(id);
      update(id, { phase: files.has(id) ? "queued" : "needsFile", code: undefined, message: undefined });
      pump();
    },
    resolve(id: string, replace: boolean) {
      const job = get(id);
      if (!job) return;
      const copy = replace ? job.copy : (job.copy ?? 0) + 1;
      update(id, { output: replace ? job.name : copyName(job.name, copy!), copy, replace, code: undefined, message: undefined, phase: files.has(id) ? "queued" : "needsFile" });
      pump();
    },
    cancel(id: string) {
      if (get(id)?.phase === "done") return remove(id);
      clearRetry(id);
      update(id, { phase: "cancelling", code: undefined, message: undefined });
      if (active?.id === id) active.controller.abort();
      files.delete(id);
      transfers.delete(id);
      pump();
    },
  };
}
