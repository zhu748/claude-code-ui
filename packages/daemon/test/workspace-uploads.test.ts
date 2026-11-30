import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CHUNK_BYTES } from "@claude-ui/protocol";
import type { Msg } from "../src/dispatch.ts";
import { real } from "../src/fd-check.ts";
import type { FsOpsContext } from "../src/fs-ops.ts";
import { createWorkspaceUploads, WORKSPACE_UPLOAD_PART } from "../src/workspace-uploads.ts";

const tempDirs: string[] = [];
afterEach(() => tempDirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function setup() {
  const base = real(mkdtempSync(join(tmpdir(), "workspace-uploads-")))!;
  tempDirs.push(base);
  const path = join(base, "root");
  const state = join(base, "state");
  mkdirSync(path);
  const fs: FsOpsContext = {
    roots: [path],
    allowed(p) {
      if (typeof p !== "string" || !isAbsolute(p)) return;
      const canonical = real(p);
      if (canonical === path || canonical?.startsWith(path + sep)) return canonical;
    },
    refused: () => false,
    missingInRoots: (p) => typeof p === "string" && !relative(path, p).startsWith("..") && !existsSync(p),
    busy: () => false,
  };
  const id = randomBytes(16).toString("hex");
  const history = vi.fn();
  const create = (now?: () => number) => createWorkspaceUploads(state, fs, history, now);
  type Request = Msg<"fs.workspaceUpload">;
  const message = (action: Omit<Extract<Request, { action: "begin" }>, "type" | "id" | "reqId" | "path"> | Omit<Extract<Request, { action: "chunk" }>, "type" | "id" | "reqId" | "path"> | { action: "cancel" | "finish"; name?: string; replace?: boolean }) =>
    ({ type: "fs.workspaceUpload", reqId: "", id, path, ...action }) as Request;
  return { path, base, state, create, message, history };
}

const digestOf = (data: Buffer, previous = "") => createHash("sha256").update(previous).update(data).digest("hex");

it("resumes a recorded upload after restart and acknowledges duplicate chunks and finish without writing twice", async () => {
  const { path, create, message } = setup();
  const first = Buffer.alloc(CHUNK_BYTES, 5);
  const last = Buffer.from("last");
  const digest = digestOf(first);
  const begin = message({ action: "begin", name: "files.bin", size: first.length + last.length });
  const chunk = message({ action: "chunk", offset: 0, data: first.toString("base64"), digest });
  const upload = create();
  expect(await upload.request(begin)).toEqual({ offset: 0, digest: "" });
  await upload.request(chunk); // The receiver wrote it; the browser lost this reply.
  expect(existsSync(join(path, "files.bin"))).toBe(false);
  const afterRestart = create();
  expect(await afterRestart.request(begin)).toEqual({ offset: first.length, digest });
  expect(await afterRestart.request(chunk)).toEqual({ offset: first.length, digest });
  const finalDigest = digestOf(last, digest);
  expect(await afterRestart.request(message({ action: "chunk", offset: first.length, data: last.toString("base64"), digest: finalDigest }))).toEqual({ offset: first.length + last.length, digest: finalDigest });
  const done = message({ action: "finish" });
  const target = join(path, "files.bin");
  expect(await afterRestart.request(done)).toMatchObject({ path: target });
  expect(await create().request(done)).toMatchObject({ path: target });
  expect(readFileSync(target).equals(Buffer.concat([first, last]))).toBe(true);
  expect(readdirSync(path)).toEqual(["files.bin"]);
});

it("keeps a concurrently created destination and can publish under another name", async () => {
  const { path, create, message, history } = setup();
  const upload = create();
  await upload.request(message({ action: "begin", name: "report.txt", size: 0 }));
  writeFileSync(join(path, "report.txt"), "original");
  expect(await upload.request(message({ action: "finish" }))).toMatchObject({ code: "exists" });
  expect(readFileSync(join(path, "report.txt"), "utf8")).toBe("original");
  expect(await upload.request(message({ action: "finish", name: "report copy.txt" }))).toMatchObject({ path: join(path, "report copy.txt") });
  expect(readFileSync(join(path, "report copy.txt"), "utf8")).toBe("");
  expect(history).not.toHaveBeenCalled();
  expect(readdirSync(path).some((name) => WORKSPACE_UPLOAD_PART.test(name))).toBe(false);
});

it("rejects bad names and corrupted chunks, and sweeps abandoned temporary data", async () => {
  const { path, create, message } = setup();
  let now = 0;
  const upload = create(() => now);
  expect(await upload.request(message({ action: "begin", name: "../elsewhere", size: 3 }))).toMatchObject({ code: "bad_name" });
  await upload.request(message({ action: "begin", name: "abandoned", size: 3 }));
  const bytes = Buffer.from("abc");
  expect(await upload.request(message({ action: "chunk", offset: 0, data: bytes.toString("base64"), digest: "bad" }))).toMatchObject({ code: "upload_checksum" });
  await upload.request(message({ action: "chunk", offset: 0, data: bytes.toString("base64"), digest: digestOf(bytes) }));
  expect(readdirSync(path).some((name) => WORKSPACE_UPLOAD_PART.test(name))).toBe(true);
  now = 25 * 60 * 60_000;
  await upload.sweep();
  expect(readdirSync(path)).toEqual([]);
  expect(await upload.request(message({ action: "finish" }))).toMatchObject({ code: "upload_missing" });
});

it("never publishes into a destination directory replaced after the upload started", async () => {
  const { path, create, message, base } = setup();
  const upload = create();
  const dir = join(path, "target");
  mkdirSync(dir);
  const begin = { ...message({ action: "begin", name: "zero", size: 0 }), path: dir };
  await upload.request(begin);
  renameSync(dir, join(path, "old-target"));
  mkdirSync(dir);
  if (process.platform !== "win32") {
    rmSync(dir, { recursive: true });
    symlinkSync(base, dir, "dir");
  }
  expect(await upload.request({ ...message({ action: "finish" }), path: dir })).toMatchObject({ code: "path_not_allowed" });
  expect(existsSync(join(dir, "zero"))).toBe(false);
});
