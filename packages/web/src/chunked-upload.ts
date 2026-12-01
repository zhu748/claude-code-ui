import { CHUNK_BYTES, MIN_WORKSPACE_UPLOAD_CHUNK_BYTES, type ChunkedUploadAction, type WorkspaceUploadResult } from "@claude-ui/protocol";
import type { RequestError } from "./client.ts";
import { toBase64 } from "./bytes-base64.ts";

export const uploadError = (code: string) => Object.assign(new Error(code), { code });
export const uploadId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, "0")).join("");
export const uploadTimeout = (action: ChunkedUploadAction) => action.action === "chunk" ? 155_000 : 20_000;
export function isUploadConnectionError(error: RequestError) {
  return error.code === "side_not_ready" || error.code === "side_timeout" || error.code === "upload_resync" || error.message === "disconnected" || error.message === "timed out";
}

export function waitForUploadRetry(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted();
    const abort = () => {
      clearTimeout(handle);
      reject(signal?.reason);
    };
    const handle = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export function chooseChunkSize() {
  const connection = typeof navigator === "undefined" ? undefined : (navigator as Navigator & { connection?: { effectiveType?: string } }).connection;
  if (connection?.effectiveType?.endsWith("2g")) return MIN_WORKSPACE_UPLOAD_CHUNK_BYTES;
  return connection?.effectiveType === "3g" || (typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches) ? CHUNK_BYTES / 4 : CHUNK_BYTES;
}

export type UploadSource = { name: string; size: number; read(offset: number, length: number): Promise<Uint8Array> };
export function fileUploadSource(file: File): UploadSource {
  return {
    name: file.name,
    size: file.size,
    read: async (offset, length) => new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()),
  };
}

export function base64UploadSource(name: string, base64: string): UploadSource {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return {
    name,
    size: Math.floor(base64.length * 3 / 4) - padding,
    async read(offset, length) {
      const first = Math.floor(offset / 3) * 4;
      const last = Math.ceil((offset + length) / 3) * 4;
      const trim = offset % 3;
      const binary = atob(base64.slice(first, last));
      const bytes = new Uint8Array(Math.min(length, Math.max(0, binary.length - trim)));
      for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i + trim);
      return bytes;
    },
  };
}

type Send = (action: ChunkedUploadAction) => Promise<WorkspaceUploadResult>;
type Checkpoint = Pick<WorkspaceUploadResult, "offset" | "digest">;
const EMPTY: Checkpoint = { offset: 0, digest: "" };
const same = (a: Checkpoint, b?: Checkpoint) => a.offset === b?.offset && a.digest === b.digest;

const hashing = () => import("@noble/hashes/sha2.js").then(({ sha256 }) => sha256);
const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
export const uploadKey = async (value: string) => hex((await hashing())(new TextEncoder().encode(value)));

export async function sampleUpload(source: UploadSource, signal: AbortSignal) {
  const sha256 = await hashing();
  const length = 64 * 1024;
  const positions = new Set([0, Math.max(0, Math.floor((source.size - length) / 2)), Math.max(0, source.size - length)]);
  const hash = sha256.create();
  for (const offset of positions) {
    signal.throwIfAborted();
    hash.update(await source.read(offset, length));
  }
  signal.throwIfAborted();
  return hex(hash.digest());
}

/** A transfer keeps the acknowledged chunk and the chunk sent after it. Either can be the server's position after a disconnect. */
export function createChunkTransfer(source: UploadSource, chunkBytes: number) {
  let confirmed = EMPTY;
  let sent: Checkpoint | undefined;

  return async (send: Send, options: { signal: AbortSignal; progress?: (offset: number, checking?: boolean) => void; finish?: { name?: string; replace?: boolean } }) => {
    const { signal, progress, finish } = options;
    const sha256 = await hashing();
    const encoder = new TextEncoder();
    const digestOf = (previous: string, bytes: Uint8Array) => hex(sha256.create().update(encoder.encode(previous)).update(bytes).digest());
    const call: Send = async (action) => {
      signal.throwIfAborted();
      const reply = await send(action);
      signal.throwIfAborted();
      return reply;
    };
    const ack = await call({ action: "begin", name: source.name, size: source.size, chunkBytes });
    if (!Number.isSafeInteger(ack.offset) || ack.offset < 0 || ack.offset > source.size ||
      (ack.offset !== source.size && (ack.path || ack.offset % chunkBytes !== 0)) ||
      (ack.offset === 0 ? ack.digest !== "" : !/^[0-9a-f]{64}$/.test(ack.digest))) throw uploadError("upload_offset");

    if (ack.offset && !same(ack, confirmed) && !same(ack, sent)) {
      progress?.(ack.offset, true);
      // A concurrent resume or daemon restart can report another checkpoint. Verify only the unknown suffix.
      const base = confirmed.offset < ack.offset ? confirmed : EMPTY;
      let digest = base.digest;
      for (let at = base.offset; at < ack.offset; at += chunkBytes) {
        const bytes = await source.read(at, Math.min(chunkBytes, ack.offset - at));
        signal.throwIfAborted();
        digest = digestOf(digest, bytes);
      }
      if (digest !== ack.digest) throw uploadError("upload_mismatch");
    }
    confirmed = ack;
    sent = undefined;
    progress?.(confirmed.offset);
    if (ack.path) return ack.path;

    while (confirmed.offset < source.size) {
      const length = Math.min(chunkBytes, source.size - confirmed.offset);
      const bytes = await source.read(confirmed.offset, length);
      if (bytes.length !== length) throw uploadError("upload_mismatch");
      sent = { offset: confirmed.offset + length, digest: digestOf(confirmed.digest, bytes) };
      const reply = await call({ action: "chunk", offset: confirmed.offset, data: toBase64(bytes), digest: sent.digest });
      if (!same(reply, sent)) throw uploadError("upload_resync");
      confirmed = sent;
      sent = undefined;
      progress?.(confirmed.offset);
    }
    const done = await call({ action: "finish", ...finish });
    if (!done.path || !same(done, confirmed)) throw uploadError("upload_offset");
    return done.path;
  };
}
