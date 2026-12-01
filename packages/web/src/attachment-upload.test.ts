import { File } from "node:buffer";
import { CHUNK_BYTES, parsePromptImageUpload, type WorkspaceUploadResult } from "@claude-ui/protocol";
import { expect, it } from "vitest";
import { stagePromptImages, uploadAttachment } from "./attachment-upload.ts";
import type { Request } from "./client.ts";
import { installMemoryStorage } from "./test-helpers.ts";

installMemoryStorage("sessionStorage");

it("retries a lost attachment reply with the same id and skips confirmed bytes", async () => {
  const file = new File([new Uint8Array(CHUNK_BYTES + 11)], "notes.txt") as globalThis.File;
  const messages: Request[] = [];
  let state: WorkspaceUploadResult = { offset: 0, digest: "" };
  const progress: boolean[] = [];
  async function request<T>(msg: Request): Promise<T> {
    if (msg.type !== "fs.attachmentUpload") throw new Error("wrong message");
    messages.push(msg);
    if (msg.action === "chunk") {
      state = { offset: msg.offset + (msg.data.length * 3) / 4 - (msg.data.match(/=+$/)?.[0]?.length ?? 0), digest: msg.digest };
      if (!msg.offset) throw new Error("disconnected");
    }
    if (msg.action === "finish") state = { ...state, path: "/uploads/u-id/notes.txt" };
    return state as T;
  }
  await expect(uploadAttachment(request, { sessionId: "session", side: "ssh:demo" }, file, { onProgress: (p) => progress.push(p.waiting) })).resolves.toBe("/uploads/u-id/notes.txt");
  const uploads = messages.filter((m) => m.type === "fs.attachmentUpload");
  expect(new Set(uploads.map((m) => m.id)).size).toBe(1);
  expect(uploads.every((m) => m.sessionId === "session" && m.side === "ssh:demo")).toBe(true);
  expect(uploads.filter((m) => m.action === "chunk").map((m) => m.offset)).toEqual([0, CHUNK_BYTES]);
  expect(progress).toContain(true);
});

it("stages large prompt images in bounded pieces and leaves small previews as data URLs", async () => {
  const image = Buffer.alloc(CHUNK_BYTES + 4, 42);
  const small = "data:image/png;base64,YQ==";
  const received: Buffer[] = [];
  let state: WorkspaceUploadResult = { offset: 0, digest: "" };
  async function request<T>(msg: Request): Promise<T> {
    if (msg.type !== "fs.attachmentUpload") throw new Error("wrong message");
    if (msg.action === "chunk") {
      const bytes = Buffer.from(msg.data, "base64");
      expect(bytes.length).toBeLessThanOrEqual(CHUNK_BYTES);
      received.push(bytes);
      state = { offset: msg.offset + bytes.length, digest: msg.digest };
    }
    if (msg.action === "finish") state = { ...state, path: "/uploads/u-id/image" };
    return state as T;
  }
  const wire = await stagePromptImages(request, { sessionId: "session" }, [small, "data:image/png;base64," + image.toString("base64")]);
  expect(wire[0]).toBe(small);
  expect(parsePromptImageUpload(wire[1])).toMatchObject({ mime: "image/png" });
  expect(Buffer.concat(received).equals(image)).toBe(true);
});


it("reselecting the original file reuses the recorded attachment ID and offset", async () => {
  const file = new File([new Uint8Array(CHUNK_BYTES + 3)], "resume.txt") as globalThis.File;
  const offsets: number[] = [];
  const ids = new Set<string>();
  let state: WorkspaceUploadResult = { offset: 0, digest: "" };
  let block = true;
  async function request<T>(msg: Request): Promise<T> {
    if (msg.type !== "fs.attachmentUpload") throw new Error("wrong message");
    ids.add(msg.id);
    if (msg.action === "chunk") {
      if (msg.offset && block) throw Object.assign(new Error("disk full"), { code: "disk_full" });
      offsets.push(msg.offset);
      state = { offset: Math.min(msg.offset + CHUNK_BYTES, file.size), digest: msg.digest };
    }
    if (msg.action === "finish") state.path = "/uploads/u-id/resume.txt";
    return state as T;
  }
  const resumeScope = "same-tab-and-daemon";
  await expect(uploadAttachment(request, { sessionId: "scope" }, file, { resumeScope })).rejects.toThrow("disk full");
  block = false;
  await expect(uploadAttachment(request, { sessionId: "scope" }, file, { resumeScope })).resolves.toBe("/uploads/u-id/resume.txt");
  expect(ids.size).toBe(1);
  expect(offsets).toEqual([0, CHUNK_BYTES]);
});
