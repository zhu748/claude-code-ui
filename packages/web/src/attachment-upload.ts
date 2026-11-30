import { CHUNK_BYTES, CHUNKED_UPLOAD_ID, imageBlock, MAX_PROMPT_IMAGE_BYTES, MAX_UPLOAD_BYTES, MEDIA_INLINE_MAX, MIN_WORKSPACE_UPLOAD_CHUNK_BYTES, promptImageUpload, type MediaResult, type WorkspaceUploadResult } from "@claude-ui/protocol";
import type { connect, RequestError } from "./client.ts";
import { base64UploadSource, chooseChunkSize, createChunkTransfer, fileUploadSource, isUploadConnectionError, sampleUpload, uploadId, uploadKey, uploadTimeout, waitForUploadRetry, type UploadSource } from "./chunked-upload.ts";
import type { UploadOwner } from "./upload-owner.ts";

type Request = ReturnType<typeof connect>["request"];
type Destination = UploadOwner & { cwd?: string; side?: string };
export type AttachmentProgress = { offset: number; waiting: boolean };
export type AttachmentOptions = { signal?: AbortSignal; onProgress?: (progress: AttachmentProgress) => void; resumeScope?: string };

type Checkpoint = { id: string; chunkBytes: number; expires: number };
const CHECKPOINTS = "claude-ui.attachment-checkpoints";
const DAY = 24 * 60 * 60_000;

function readCheckpoints(): Record<string, Checkpoint> {
  try {
    const raw = JSON.parse(sessionStorage.getItem(CHECKPOINTS) ?? "{}") as Record<string, Checkpoint>;
    return Object.fromEntries(Object.entries(raw).filter(([, entry]) => entry && entry.expires > Date.now() && CHUNKED_UPLOAD_ID.test(entry.id) &&
      Number.isSafeInteger(entry.chunkBytes) && entry.chunkBytes >= MIN_WORKSPACE_UPLOAD_CHUNK_BYTES && entry.chunkBytes <= CHUNK_BYTES));
  } catch {
    return {};
  }
}

function writeCheckpoint(key: string, checkpoint?: Checkpoint) {
  try {
    const entries = readCheckpoints();
    if (checkpoint) entries[key] = checkpoint;
    else delete entries[key];
    const saved = Object.entries(entries).sort((a, b) => b[1].expires - a[1].expires).slice(0, 24);
    sessionStorage.setItem(CHECKPOINTS, JSON.stringify(Object.fromEntries(saved)));
  } catch {
    // Transient disconnects still resume with the in-memory checkpoint if session storage is unavailable.
  }
}

async function upload(request: Request, destination: Destination, source: UploadSource, options: AttachmentOptions) {
  if (source.size > MAX_UPLOAD_BYTES) throw new Error("This attachment exceeds 20 MiB.");
  const signal = options.signal ?? new AbortController().signal;
  const key = options.resumeScope && await uploadKey(JSON.stringify([options.resumeScope, destination, source.name, source.size, await sampleUpload(source, signal)]));
  const saved = key ? readCheckpoints()[key] : undefined;
  const id = saved?.id ?? uploadId();
  const chunkBytes = saved?.chunkBytes ?? chooseChunkSize();
  signal.throwIfAborted();
  if (key) writeCheckpoint(key, { id, chunkBytes, expires: Date.now() + DAY });
  const run = createChunkTransfer(source, chunkBytes);
  let failures = 0;
  let offset = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      try {
        const path = await run((action) => request<WorkspaceUploadResult>({ type: "fs.attachmentUpload", ...destination, id, ...action }, { timeoutMs: uploadTimeout(action), signal }), {
          signal,
          progress(next) {
            if (next > offset) failures = 0;
            offset = next;
            options.onProgress?.({ offset, waiting: false });
          },
        });
        if (key) writeCheckpoint(key);
        return { id, path };
      } catch (err) {
        signal.throwIfAborted();
        if (!isUploadConnectionError(err as RequestError)) throw err;
        options.onProgress?.({ offset, waiting: true });
        failures++;
        if (!options.signal && failures > 5) {
          throw Object.assign(new Error("The attachment could not reconnect. Try attaching it again when the connection returns."), { code: "upload_unavailable" });
        }
        await waitForUploadRetry(Math.min(15_000, 500 * 2 ** Math.min(failures, 5)), signal);
      }
    }
  } catch (err) {
    if (!key || signal.aborted || (err as RequestError).code === "upload_mismatch" || (err as RequestError).code === "draft_claimed") {
      if (key) writeCheckpoint(key);
      void request({ type: "fs.attachmentUpload", ...destination, id, action: "cancel" }, { timeoutMs: 6_000 }).catch(() => {});
    }
    throw err;
  }
}

export async function uploadAttachment(request: Request, destination: Destination, file: File, options: AttachmentOptions = {}) {
  return (await upload(request, destination, fileUploadSource(file), options)).path;
}

/** The composer keeps its data URLs for previews. Only a reference crosses the wire for a large image. */
export async function stagePromptImages(request: Request, destination: Destination, images: string[]) {
  const parsed = images.map((value) => {
    const image = imageBlock(value)?.source;
    return image && { ...image, source: base64UploadSource("image", image.data) };
  });
  if (parsed.reduce((sum, image) => sum + (image?.source.size ?? 0), 0) > MAX_PROMPT_IMAGE_BYTES) {
    throw new Error("The images exceed the combined size limit of 47 MiB.");
  }
  const wire: string[] = [];
  for (const [index, image] of parsed.entries()) {
    const value = images[index]!;
    if (!image || value.length <= MEDIA_INLINE_MAX) {
      wire.push(value);
      continue;
    }
    const { id } = await upload(request, destination, image.source, {});
    wire.push(promptImageUpload(id, image.media_type));
  }
  return wire;
}


/** Fetching a preview in pieces lets control messages and uploads use the same socket. */
export async function readPromptMedia(request: Request, sessionId: string, partId: string, index: number) {
  const length = 256 * 1024;
  const pieces: string[] = [];
  let total: number | undefined;
  let offset = 0;
  do {
    let part: MediaResult;
    for (let attempt = 0; ; attempt++) {
      try {
        part = await request<MediaResult>({ type: "session.media", sessionId, partId, index, offset, length }, { timeoutMs: 30_000 });
        break;
      } catch (err) {
        if (!isUploadConnectionError(err as RequestError) || attempt >= 2) throw err;
      }
    }
    if (part.total === undefined && !offset) return part.dataUrl; // Older daemon sends the whole image.
    total ??= part.total;
    if (total === undefined || part.total !== total || typeof part.dataUrl !== "string" || part.dataUrl.length !== Math.min(length, total - offset) || !part.dataUrl.length) {
      throw new Error("The image changed while it was loading.");
    }
    pieces.push(part.dataUrl);
    offset += part.dataUrl.length;
  } while (offset < total);
  return pieces.join("");
}
