// @vitest-environment jsdom
import { File } from "node:buffer";
import { CHUNK_BYTES, LOCAL_SIDE, type WorkspaceUploadResult } from "@claude-ui/protocol";
import { afterEach, expect, it } from "vitest";
import type { Request } from "./client.ts";
import { createWorkspaceUploadQueue } from "./workspace-upload-queue.ts";

afterEach(() => localStorage.clear());

it("restores valid checkpoints even when another saved upload is corrupted", () => {
  const scope = "mixed-records";
  const durableId = "a".repeat(32);
  const prefix = `claude-ui.workspace-upload.${scope}.`;
  localStorage.setItem(prefix + "b".repeat(32), "{");
  localStorage.setItem(prefix + "c".repeat(32), JSON.stringify({
    id: "c".repeat(32), dir: "/work", side: LOCAL_SIDE, name: "invalid.bin", size: 10, offset: 11,
  }));
  localStorage.setItem(prefix + durableId, JSON.stringify({
    id: durableId, dir: "/work", side: LOCAL_SIDE, name: "document.bin", size: 20, offset: 10, phase: "uploading",
  }));
  expect(createWorkspaceUploadQueue(scope, localStorage).get()).toEqual([
    expect.objectContaining({ id: durableId, phase: "needsFile", offset: 10, dir: "/work" }),
  ]);
});

it("continues from the daemon's offset after a lost reply and keeps the original destination", async () => {
  const queue = createWorkspaceUploadQueue("lost-reply", localStorage);
  const file = new File([new Uint8Array(CHUNK_BYTES + 13)], "large.bin") as globalThis.File;
  const sent: number[] = [];
  let state: WorkspaceUploadResult = { offset: 0, digest: "" };
  const client = {
    async request<T>(message: Request): Promise<T> {
      if (message.type !== "fs.workspaceUpload") throw new Error("Unexpected request");
      expect(message.path).toBe("/first-project");
      expect(message.side).toBe("ssh:destination");
      if (message.action === "chunk") {
        sent.push(message.offset);
        state = { offset: Math.min(message.offset + CHUNK_BYTES, file.size), digest: message.digest };
        if (sent.length === 1) {
          queue.connect();
          throw new Error("disconnected");
        }
      }
      if (message.action === "finish") state.path = "/first-project/large.bin";
      return state as T;
    },
  };
  queue.connect(client);
  queue.add([file], "/first-project", "ssh:destination");
  await expect.poll(() => queue.get()[0]?.phase).toBe("waiting");
  queue.connect(client);
  await expect.poll(() => queue.get()[0]?.phase).toBe("done");
  expect(sent).toEqual([0, CHUNK_BYTES]);
  expect(queue.get()[0]?.path).toBe("/first-project/large.bin");
});

it("checks a newly selected file after reload before sending more bytes", async () => {
  const initial = createWorkspaceUploadQueue("reload", localStorage);
  const makeFile = (byte: number) => new File([new Uint8Array(CHUNK_BYTES), new Uint8Array(123).fill(byte)], "same-name.bin") as globalThis.File;
  const file = makeFile(4);
  let state: WorkspaceUploadResult = { offset: 0, digest: "" };
  let written = 0;
  const client = {
    async request<T>(message: Request): Promise<T> {
      if (message.type !== "fs.workspaceUpload") throw new Error("Unexpected request");
      if (message.action === "chunk") {
        written++;
        state = { offset: Math.min(message.offset + CHUNK_BYTES, file.size), digest: message.digest };
        if (written === 1) initial.pause(message.id);
      }
      if (message.action === "finish") state.path = "/work/same-name.bin";
      return state as T;
    },
  };
  initial.connect(client);
  initial.add([file], "/work", LOCAL_SIDE);
  await expect.poll(() => initial.get()[0]?.phase).toBe("paused");
  initial.connect();

  const reloaded = createWorkspaceUploadQueue("reload", localStorage);
  reloaded.connect(client);
  const job = reloaded.get()[0]!;
  expect(job.phase).toBe("needsFile");
  reloaded.resume(job.id, makeFile(7));
  await expect.poll(() => reloaded.get()[0]?.code).toBe("upload_mismatch");
  expect(written).toBe(1);
  reloaded.resume(job.id, file);
  await expect.poll(() => reloaded.get()[0]?.phase).toBe("done");
  expect(written).toBe(2);
});


it("does not reread the confirmed prefix when the newest chunk failed before reaching the daemon", async () => {
  const queue = createWorkspaceUploadQueue("before-write", localStorage);
  const file = new File([new Uint8Array(CHUNK_BYTES * 2 + 1)], "file.bin") as globalThis.File;
  const ranges: number[] = [];
  const original = file.slice.bind(file);
  file.slice = (start = 0, end = file.size) => {
    if (end - start === CHUNK_BYTES) ranges.push(start);
    return original(start, end);
  };
  let state: WorkspaceUploadResult = { offset: 0, digest: "" };
  let interrupted = false;
  const client = {
    async request<T>(msg: Request): Promise<T> {
      if (msg.type !== "fs.workspaceUpload") throw new Error("Unexpected request");
      if (msg.action === "chunk") {
        if (msg.offset === CHUNK_BYTES && !interrupted) {
          interrupted = true;
          queue.connect();
          throw new Error("disconnected");
        }
        state = { offset: Math.min(msg.offset + CHUNK_BYTES, file.size), digest: msg.digest };
      }
      if (msg.action === "finish") state.path = "/work/file.bin";
      return state as T;
    },
  };
  queue.connect(client);
  queue.add([file], "/work", LOCAL_SIDE);
  await expect.poll(() => queue.get()[0]?.phase).toBe("waiting");
  queue.connect(client);
  await expect.poll(() => queue.get()[0]?.phase).toBe("done");
  expect(ranges).toEqual([0, CHUNK_BYTES, CHUNK_BYTES]);
});
