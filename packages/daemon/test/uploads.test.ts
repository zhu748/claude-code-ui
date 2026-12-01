import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, utimesSync, writeFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, win32, isAbsolute, relative, sep } from "node:path";
import { describe, expect, it, afterEach, vi } from "vitest";
import { configDir } from "../src/token.ts";
import { createUploads, defaultUploadsDir } from "../src/uploads.ts";
import { MIN_WORKSPACE_UPLOAD_CHUNK_BYTES as PIECE, CHUNK_BYTES } from "@claude-ui/protocol";
import type { Msg } from "../src/dispatch.ts";
import { real } from "../src/fd-check.ts";
import type { FsOpsContext } from "../src/fs-ops.ts";
import { createWorkspaceUploads, WORKSPACE_UPLOAD_PART } from "../src/workspace-uploads.ts";

const posix = process.platform !== "win32";
const tmp = () => mkdtempSync(join(tmpdir(), "uploads-test-"));
const ID_A = "3f2a1b4c-0000-4000-8000-000000000001";
const ID_B = "3f2a1b4c-0000-4000-8000-000000000002";
const T = "a".repeat(64);

describe("uploads", () => {
  it.skipIf(!posix)("creates the parent 0700 and each session folder 0700, files 0600", () => {
    const dir = join(tmp(), "parent");
    const up = createUploads({ dir });
    const folder = up.dirFor(ID_A);
    const file = up.store(ID_A, "a.txt", Buffer.from("x"));
    expect(up.parent).toBe(dir);
    expect(lstatSync(dir).mode & 0o777).toBe(0o700);
    expect(lstatSync(folder).mode & 0o777).toBe(0o700);
    expect(lstatSync(file).mode & 0o777).toBe(0o600);
  });

  it.skipIf(!posix)("uses a parent of another user only as a fallback", () => {
    const dir = tmp();
    const up = createUploads({ dir, uid: process.getuid!() + 1 });
    expect(up.parent).not.toBe(dir);
    expect(createUploads({ dir, uid: process.getuid!() }).parent).toBe(dir);
  });

  it.skipIf(!posix)("tightens an existing parent and session folder to 0700", () => {
    const dir = join(tmp(), "p");
    mkdirSync(dir, { mode: 0o755 });
    chmodSync(dir, 0o755);
    const up = createUploads({ dir });
    expect(lstatSync(dir).mode & 0o777).toBe(0o700);
    mkdirSync(join(dir, ID_A), { mode: 0o755 });
    chmodSync(join(dir, ID_A), 0o755);
    up.dirFor(ID_A);
    expect(lstatSync(join(dir, ID_A)).mode & 0o777).toBe(0o700);
  });

  it("a claimed draft token is refused for uploads", () => {
    const up = createUploads({ dir: tmp() });
    up.ownerOfDraft(T);
    up.claim(T);
    expect(up.ownerOfDraft(T)).toBeUndefined();
    expect(up.draftClaimed(T)).toBe(true);
  });

  it("rejects a session id that is not a lowercase UUID", () => {
    const dir = join(tmp(), "p");
    const up = createUploads({ dir });
    for (const id of ["../x", ID_A.toUpperCase(), "", "..", `${ID_A}/..`]) expect(() => up.dirFor(id)).toThrow();
    expect(() => up.store("../x", "a", Buffer.alloc(0))).toThrow();
    expect(existsSync(join(dir, "..", "x"))).toBe(false);
  });

  it("store keeps the name under u-XXXXXX in the session folder", () => {
    const dir = tmp();
    const up = createUploads({ dir });
    const sep = "[\\\\/]";
    const esc = (s: string) => s.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
    const re = (n: string) => new RegExp(`${esc(dir)}${sep}${ID_A}${sep}u-[A-Za-z0-9]{6}${sep}${esc(n)}$`);
    expect(up.store(ID_A, "notes.txt", Buffer.from("hi"))).toMatch(re("notes.txt"));
    expect(up.store(ID_A, "../notes.txt", Buffer.from("hi"))).toMatch(re("notes.txt"));
    expect(up.store(ID_A, ".env", Buffer.from("hi"))).toMatch(re("env"));
    expect(readFileSync(up.store(ID_A, "c", Buffer.from("body")), "utf8")).toBe("body");
  });

  it("a draft token maps to one id until claimed; a claim is one-shot", () => {
    const up = createUploads({ dir: tmp() });
    const id = up.ownerOfDraft(T);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(up.ownerOfDraft(T)).toBe(id);
    expect(up.hasDraftId(id!)).toBe(true);
    expect(up.claim(T)).toBe(id);
    expect(up.claim(T)).toBeUndefined();
    expect(up.ownerOfDraft(T)).toBeUndefined();
    for (const bad of ["x", "a".repeat(63), "A".repeat(64)]) {
      expect(up.ownerOfDraft(bad)).toBeUndefined();
      expect(up.claim(bad)).toBeUndefined();
    }
    expect(up.claim("b".repeat(64))).toBeUndefined();
  });

  it("resumes a private draft attachment after restart and preserves its owner through the first session claim", async () => {
    const dir = tmp();
    const up = createUploads({ dir });
    const owner = up.ownerOfDraft(T)!;
    const id = "2".repeat(32);
    const first = Buffer.alloc(PIECE, 4);
    const last = Buffer.from("tail");
    const begin = { action: "begin" as const, name: "image", size: first.length + last.length, chunkBytes: PIECE };
    const digest = createHash("sha256").update(first).digest("hex");
    const chunk = { action: "chunk" as const, offset: 0, data: first.toString("base64"), digest };
    expect(await up.transfer(owner, id, begin)).toMatchObject({ offset: 0 });
    await up.transfer(owner, id, chunk);
    const restarted = createUploads({ dir });
    expect(restarted.ownerOfDraft(T)).toBe(owner);
    expect(await restarted.transfer(owner, id, begin)).toMatchObject({ offset: PIECE, digest });
    expect(await restarted.transfer(owner, id, chunk)).toMatchObject({ offset: PIECE, digest });
    const next = createHash("sha256").update(digest).update(last).digest("hex");
    await restarted.transfer(owner, id, { action: "chunk", offset: PIECE, data: last.toString("base64"), digest: next });
    const receipt = await restarted.transfer(owner, id, { action: "finish" });
    expect(receipt).toMatchObject({ offset: begin.size, digest: next });
    const reopened = createUploads({ dir });
    expect(await reopened.transfer(owner, id, { action: "finish" })).toEqual(receipt);
    expect(reopened.readImage(ID_B, id, begin.size)).toBeUndefined();
    expect(reopened.readImage(owner, id, begin.size)).toEqual(Buffer.concat([first, last]));
    expect(reopened.claim(T)).toBe(owner);
    expect(createUploads({ dir }).ownerOfDraft(T)).toBeUndefined();
  });

  it("a draft token expires after 24 h", () => {
    let now = 1_000_000;
    const up = createUploads({ dir: tmp(), now: () => now });
    const id = up.ownerOfDraft(T);
    now += 24 * 3600_000 + 1;
    expect(up.claim(T)).toBeUndefined();
    expect(up.ownerOfDraft(T)).not.toBe(id);
  });

  it("hasDraftId honours the expiry, so an abandoned draft folder can be swept", () => {
    let now = 1_000_000;
    const up = createUploads({ dir: tmp(), now: () => now });
    const id = up.ownerOfDraft(T)!;
    expect(up.hasDraftId(id)).toBe(true);
    now += 24 * 3600_000 + 1;
    expect(up.hasDraftId(id)).toBe(false);
  });

  it("caps the draft map by dropping the oldest", () => {
    let now = 1;
    const up = createUploads({ dir: tmp(), now: () => now++ });
    const first = up.ownerOfDraft("0".repeat(64));
    for (let i = 1; i <= 1000; i++) up.ownerOfDraft(i.toString(16).padStart(64, "0"));
    expect(up.hasDraftId(first!)).toBe(false);
  });

  it.skipIf(!posix)("refuses a symlinked parent or session folder", () => {
    const base = tmp();
    const target = join(base, "target");
    mkdirSync(target);
    const link = join(base, "link");
    symlinkSync(target, link);
    const up = createUploads({ dir: link });
    expect(up.parent).not.toBe(link);
    expect(lstatSync(up.parent).isSymbolicLink()).toBe(false);

    const dir = join(base, "parent");
    const ok = createUploads({ dir });
    symlinkSync(target, join(dir, ID_A));
    expect(() => ok.dirFor(ID_A)).toThrow();
    expect(() => ok.store(ID_A, "a", Buffer.from("x"))).toThrow();
    expect(existsSync(join(target, "a"))).toBe(false);
  });

  it("remove deletes only that session's folder", async () => {
    const base = tmp();
    const dir = join(base, "p");
    const up = createUploads({ dir });
    const a = up.store(ID_A, "a", Buffer.from("x"));
    const b = up.store(ID_B, "b", Buffer.from("x"));
    up.ownerOfDraft(T);
    await up.remove(ID_A);
    expect(existsSync(a)).toBe(false);
    expect(existsSync(join(dir, ID_A))).toBe(false);
    expect(existsSync(b)).toBe(true);
    await up.remove("../p");
    await up.remove("");
    expect(existsSync(b)).toBe(true);
    const outside = join(base, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep"), "k");
    if (posix) {
      const other = "3f2a1b4c-0000-4000-8000-000000000003";
      symlinkSync(outside, join(dir, other));
      await up.remove(other);
      expect(existsSync(join(dir, other))).toBe(false);
      expect(existsSync(join(outside, "keep"))).toBe(true);
    }
  });

  it("remove drops the draft entries of that id", async () => {
    const up = createUploads({ dir: tmp() });
    const id = up.ownerOfDraft(T)!;
    await up.remove(id);
    expect(up.hasDraftId(id)).toBe(false);
  });

  it("sweep removes old unknown folders only", async () => {
    const dir = join(tmp(), "p");
    const up = createUploads({ dir });
    const ids = ["1", "2", "3", "4"].map((n) => `3f2a1b4c-0000-4000-8000-00000000001${n}`);
    const age = (id: string, h: number) => {
      const t = new Date(Date.now() - h * 3600_000);
      const f = up.store(id, "f", Buffer.from("x"));
      for (const p of [f, join(f, ".."), join(f, "..", ".."), ]) utimesSync(p, t, t);
    };
    age(ids[0]!, 25); // known, old
    age(ids[1]!, 1); // unknown, young
    age(ids[2]!, 25); // unknown, old
    mkdirSync(join(dir, "foo"));
    const old = new Date(Date.now() - 48 * 3600_000);
    utimesSync(join(dir, "foo"), old, old);
    const removed = await up.sweep((id) => id === ids[0]);
    expect(removed).toEqual([ids[2]]);
    expect(existsSync(join(dir, ids[0]!))).toBe(true);
    expect(existsSync(join(dir, ids[1]!))).toBe(true);
    expect(existsSync(join(dir, ids[2]!))).toBe(false);
    expect(existsSync(join(dir, "foo"))).toBe(true);
  });

  it("sweep keeps a folder whose draft is live", async () => {
    const dir = join(tmp(), "p");
    const up = createUploads({ dir });
    const id = up.ownerOfDraft(T)!;
    const f = up.store(id, "f", Buffer.from("x"));
    const t = new Date(Date.now() - 48 * 3600_000);
    for (const p of [f, join(f, ".."), join(f, "..", "..")]) utimesSync(p, t, t);
    expect(await up.sweep((i) => up.hasDraftId(i))).toEqual([]);
  });
});

describe("defaultUploadsDir", () => {
  it("is %LOCALAPPDATA%\\claude-ui\\uploads on Windows, else under the config dir", () => {
    expect(defaultUploadsDir({ LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local", APPDATA: "C:\\R" }, "win32")).toBe(win32.join("C:\\Users\\me\\AppData\\Local", "claude-ui", "uploads"));
    const env = { APPDATA: "C:\\R", XDG_CONFIG_HOME: undefined };
    expect(defaultUploadsDir(env, "win32", configDir(env, "win32", () => false))).toBe(join(configDir(env, "win32", () => false), "uploads"));
    expect(defaultUploadsDir({ XDG_CONFIG_HOME: "/x/cfg" }, "linux")).toBe(join("/x/cfg", "claude-ui", "uploads"));
  });
});

describe("workspace-uploads", () => {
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

it("refuses to publish if the staged bytes change after the chunk was acknowledged", async () => {
  const { path, create, message } = setup();
  const bytes = Buffer.from("abc");
  const upload = create();
  const finish = message({ action: "finish" });
  await upload.request(message({ action: "begin", name: "report.txt", size: bytes.length }));
  await upload.request(message({ action: "chunk", offset: 0, data: bytes.toString("base64"), digest: digestOf(bytes) }));
  writeFileSync(join(path, `.claude-ui-upload-${finish.id}.part`), "xyz");
  expect(await create().request(finish)).toMatchObject({ code: "upload_changed" });
  expect(existsSync(join(path, "report.txt"))).toBe(false);
});

it("preserves an edit to the destination made during upload replacement", async () => {
  const { path, create, message, history } = setup();
  const target = join(path, "report.txt");
  writeFileSync(target, "original");
  const upload = create();
  await upload.request(message({ action: "begin", name: "report.txt", size: 0 }));
  history.mockImplementationOnce(() => writeFileSync(target, "edited"));
  expect(await upload.request(message({ action: "finish", replace: true }))).toMatchObject({ code: "exists" });
  expect(readFileSync(target, "utf8")).toBe("edited");
});

it.each(["write", "receipt"])("resumes a copy fallback interrupted during %s without another file", async (phase) => {
  const { path, state, create, message } = setup();
  const target = join(path, "report.txt");
  const bytes = Buffer.from("report contents");
  const upload = create();
  const finish = message({ action: "finish" });
  await upload.request(message({ action: "begin", name: "report.txt", size: bytes.length }));
  await upload.request(message({ action: "chunk", offset: 0, data: bytes.toString("base64"), digest: digestOf(bytes) }));
  const handle = await open(join(path, `.claude-ui-upload-${finish.id}.part`), "r");
  const proto = Object.getPrototypeOf(handle) as typeof handle;
  const write = proto.write as (buffer: Buffer, offset: number, length: number, position: number) => ReturnType<typeof proto.write>;
  await handle.close();

  const require = createRequire(import.meta.url);
  const fs = require("node:fs") as typeof import("node:fs");
  const asyncFs = require("node:fs/promises") as typeof import("node:fs/promises");
  const rename = asyncFs.rename;
  const link = vi.spyOn(fs, "linkSync").mockImplementation(() => { throw Object.assign(new Error("hardlinks unsupported"), { code: "ENOTSUP" }); });
  const save = vi.spyOn(asyncFs, "rename").mockImplementation(async (from, to) => {
    if (phase === "receipt" && to === join(state, `${finish.id}.json`) && JSON.parse(readFileSync(from, "utf8")).result === target) {
      throw Object.assign(new Error("receipt interrupted"), { code: "EIO" });
    }
    return rename(from, to);
  });
  let writes = 0;
  const interrupt = vi.spyOn(proto, "write").mockImplementation(function (this: typeof handle, buffer: Buffer, offset: number, length: number, position: number) {
    if (phase !== "write") return write.call(this, buffer, offset, length, position);
    if (writes++ === 0) return write.call(this, buffer, offset, 3, position);
    throw Object.assign(new Error("write interrupted"), { code: "ENOSPC" });
  } as typeof proto.write);
  syncBuiltinESMExports();
  try {
    expect(await upload.request(finish)).toMatchObject({ code: phase === "write" ? "disk_full" : "fs_error" });
    expect(readFileSync(target)).toEqual(phase === "write" ? bytes.subarray(0, 3) : bytes);
    save.mockRestore();
    interrupt.mockRestore();
    syncBuiltinESMExports();
    expect(await create().request(finish)).toMatchObject({ path: target });
    expect(readFileSync(target)).toEqual(bytes);
    expect(readdirSync(path)).toEqual(["report.txt"]);
  } finally {
    link.mockRestore();
    save.mockRestore();
    interrupt.mockRestore();
    syncBuiltinESMExports();
  }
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
});
