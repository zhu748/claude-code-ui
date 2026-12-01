import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, chmodSync, statSync, existsSync, realpathSync } from "node:fs";
import { createServer, type Server, connect } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi, describe, afterAll } from "vitest";
import { writeDaemonFile } from "../src/ctl/daemon-file.ts";
import { claimSocket, liveInstall, prepareSockDir, runAttach, attachSocketPath } from "../src/side-attach.ts";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import type { PushPayload, ServerMessage } from "@claude-ui/protocol";
import { createProjects } from "../src/projects.ts";
import { createDaemon } from "../src/server.ts";
import { createSettings } from "../src/settings.ts";
import { createSides, forwardSidePush, runSide, wslSide, type SideProcess, mismatchMessage, MAX_SIDE_LINE_CHARS, type SideSocket } from "../src/sides.ts";
import { permissionQuery } from "./fake-query.ts";
import { parseSideFrame, schemaOverlap } from "../src/side-frame.ts";
import { sideTarget } from "../src/side-kinds.ts";
import { daemon, pipe } from "./ssh-side-harness.ts";
import { createPush } from "../src/push.ts";

describe("side-attach", () => {
let dir: string;
let server: Server | undefined;
const servers: Server[] = [];
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "side-attach-"))));
afterEach(() => (servers.forEach((x) => x.close()), servers.length = 0, rmSync(dir, { recursive: true, force: true })));

/** Where a test socket lives: a file in `dir`; Windows has no socket files, a named pipe stands in (the pipe vanishes with its server, no stale file). */
const sockPath = (name: string) => (process.platform === "win32" ? `\\\\.\\pipe\\${basename(dir)}-${name}` : join(dir, name));
const uid = process.getuid?.() ?? 0; // Windows reports st.uid 0 for every file
const posixOnly = process.platform !== "win32"; // file modes (0700, 0600) do not exist on Windows

const listen = (sock: string) =>
  new Promise<void>((ok) => {
    servers.push((server = createServer((c) => c.on("data", (d) => c.write(`echo:${d}`))).listen(sock, ok)));
  });

const info = (attach?: string, pid = process.pid) => ({ port: 1, pid, version: "1.1.0", startedAt: "2026-01-01T00:00:00Z", ...(attach && { attach }) });
const alive = (pid: number) => pid === process.pid;
const run = (o: Partial<Parameters<typeof runAttach>[0]> = {}) => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  return { stdin, stdout, done: runAttach({ dir, stdin, stdout, alive, waitMs: 3000, gapMs: 150, ...o }) };
};
/** Writes a line and waits for the echo; then ends stdin. */
const bridged = async (r: ReturnType<typeof run>) => {
  r.stdin.write("hello");
  await new Promise((ok) => r.stdout.once("data", ok));
  r.stdin.end();
  expect(await r.done).toBe(0);
};

it("a live Hub with an attach socket: bridges stdin to the socket and back; ends when stdin ends", async () => {
  const sock = sockPath("d.sock");
  await listen(sock);
  writeDaemonFile(dir, info(sock));
  const r = run();
  const got: string[] = [];
  r.stdout.on("data", (b) => got.push(String(b)));
  await bridged(r);
  expect(got.join("")).toBe("echo:hello");
});

it("a live Hub without an attach socket: prints hub_no_attach with its version and exits 3", async () => {
  writeDaemonFile(dir, info());
  const r = run();
  expect(await r.done).toBe(3);
  expect(String(r.stdout.read())).toBe("CLAUDE_UI_SETUP hub_no_attach 1.1.0\n");
});

it("a dead pid and --start: starts a Hub, then connects once its daemon.json appears", async () => {
  const sock = sockPath("s.sock");
  writeDaemonFile(dir, info(sock, 999999));
  let started = 0;
  const r = run({ start: () => (started++, void listen(sock).then(() => writeDaemonFile(dir, info(sock)))) });
  await bridged(r);
  expect(started).toBe(1);
});

it("no Hub and no --start: no_daemon, exit 3", async () => {
  const r = run();
  expect(await r.done).toBe(3);
  expect(String(r.stdout.read())).toBe("CLAUDE_UI_SETUP no_daemon\n");
});

it("a live Hub whose socket refuses, then a new daemon.json with a listening socket: bridges, never starts a second Hub", async () => {
  const gone = sockPath("gone.sock");
  const fresh = sockPath("fresh.sock");
  writeDaemonFile(dir, info(gone));
  setTimeout(() => void listen(fresh).then(() => writeDaemonFile(dir, info(fresh))), 250);
  const start = vi.fn();
  await bridged(run({ start }));
  expect(start).not.toHaveBeenCalled();
});

it("nothing appears within waitMs: --start ran once, then no_daemon", async () => {
  const start = vi.fn();
  const r = run({ start, waitMs: 300 });
  expect(await r.done).toBe(3);
  expect(start).toHaveBeenCalledTimes(1);
  expect(String(r.stdout.read())).toBe("CLAUDE_UI_SETUP no_daemon\n");
});

it("the attach socket path is CLAUDE_UI_ATTACH_SOCK, else next to daemon.json", () => {
  expect(attachSocketPath({}, "/home/u/.config/claude-ui", 1, "linux")).toBe(join("/home/u/.config/claude-ui", "attach.sock"));
  expect(attachSocketPath({ CLAUDE_UI_ATTACH_SOCK: "/x/y.sock" }, "/home/u/.config/claude-ui")).toBe("/x/y.sock");
});

it("a too long path falls back to XDG_RUNTIME_DIR, else /tmp/claude-ui-<uid>", () => {
  const cfg = "/h/" + "x".repeat(100);
  expect(attachSocketPath({ XDG_RUNTIME_DIR: "/run/user/1000" }, cfg, 1000, "linux")).toBe(join("/run/user/1000/claude-ui-attach.sock"));
  expect(attachSocketPath({}, cfg, 1000, "linux")).toBe(join("/tmp/claude-ui-1000/attach.sock"));
  expect(attachSocketPath({ XDG_RUNTIME_DIR: "/r/" + "y".repeat(100) }, cfg, 7, "darwin")).toBe(join("/tmp/claude-ui-7/attach.sock"));
  // The limit is 103 bytes on macOS, 107 on Linux.
  const at = (n: number) => "/" + "h".repeat(n - "/attach.sock".length - 1);
  expect(attachSocketPath({}, at(103), 1, "darwin")).toContain("attach.sock");
  expect(attachSocketPath({}, at(104), 1, "darwin")).toBe(join("/tmp/claude-ui-1/attach.sock"));
  expect(attachSocketPath({}, at(107), 1, "linux")).toContain("hhh");
  expect(attachSocketPath({}, at(108), 1, "linux")).toBe(join("/tmp/claude-ui-1/attach.sock"));
});

it("a Daemon records its install folder next to the installs, for the sweep", () => {
  expect(liveInstall(join("/h/.local/share/claude-ui/side/1.2-3/node_modules/claude-code-ui/dist/cli.js"))).toEqual({ file: join("/h/.local/share/claude-ui/side/.live"), dir: join("/h/.local/share/claude-ui/side/1.2-3") });
  expect(liveInstall(join("/src/packages/daemon/src/main.ts"))).toBeUndefined();
});

it("the socket folder is made mode 0700 and a folder of another user is refused", () => {
  const d = join(dir, "a", "b");
  prepareSockDir(d, uid);
  if (posixOnly) expect(statSync(d).mode & 0o777).toBe(0o700);
  chmodSync(d, 0o755);
  prepareSockDir(d, uid);
  if (posixOnly) expect(statSync(d).mode & 0o777).toBe(0o700);
  expect(() => prepareSockDir(d, uid + 1)).toThrow("another user");
});

it("listenPrivate: the socket is 0600 and the process umask is restored (children must not inherit 0177)", async () => {
  const before = process.umask();
  const { listenPrivate } = await import("../src/side-attach.ts");
  const { statSync } = await import("node:fs");
  const sock = sockPath("p.sock");
  server = createServer();
  await new Promise<void>((ok) => (listenPrivate(server!, sock), server!.once("listening", ok)));
  if (posixOnly) expect(statSync(sock).mode & 0o777).toBe(0o600);
  expect(process.umask()).toBe(before);
});

it("prepareSockDir refuses a symlink in place of the folder", () => {
  const real = join(dir, "real");
  mkdirSync(real);
  const link = join(dir, "link");
  symlinkSync(real, link, "junction");
  expect(() => prepareSockDir(link, uid)).toThrow("not a folder");
  writeFileSync(join(dir, "file"), "");
  expect(() => prepareSockDir(join(dir, "file"), uid)).toThrow();
});

it("claimSocket: two Daemons that meet a stale socket file: exactly one owns the socket, the other leaves", async () => {
  const sock = sockPath("c.sock");
  if (posixOnly) writeFileSync(sock, ""); // stale: a regular file of a dead Daemon (a Windows pipe dies with its process: nothing stale to meet, the two just race)
  if (posixOnly) {
    // A real stale file is seconds old. Kernels before 6.13 stamp ctime from a coarse clock (1-10 ms): wait until a new file gets a later one than the stale file.
    const stale = statSync(sock, { bigint: true }).ctimeNs;
    const tick = join(dir, "tick");
    while ((writeFileSync(tick, ""), statSync(tick, { bigint: true }).ctimeNs) <= stale) await new Promise((r) => setTimeout(r, 1));
  }
  const a = createServer();
  const b = createServer();
  const live: string[] = [];
  const errors: Error[] = [];
  // Each claim ends in exactly one of: listening, onLive, onError.
  const claim = (s: Server, name: string) =>
    new Promise<void>((ok) => {
      s.once("listening", () => ok());
      claimSocket(s, sock, { onLive: () => (live.push(name), ok()), onError: (e) => (errors.push(e), ok()) });
    });
  await Promise.all([claim(a, "a"), claim(b, "b")]);
  expect(errors).toEqual([]);
  expect([a.listening, b.listening].filter(Boolean).length).toBe(1);
  expect(live).toHaveLength(1);
  a.close();
  b.close();
});

it("claimSocket: a live Daemon owns the socket: the second start leaves it alone", async () => {
  const sock = sockPath("l.sock");
  await listen(sock);
  const second = createServer();
  const live = await new Promise<boolean>((ok) => claimSocket(second, sock, { onLive: () => ok(true), onError: () => ok(false) }));
  expect(live).toBe(true);
  expect(second.listening).toBe(false);
  if (posixOnly) expect(statSync(sock).isSocket()).toBe(true); // not removed
});
});

describe("side-coexist", () => {
const main = join(import.meta.dirname, "../src/main.ts");
const dirs: string[] = [];
afterEach(() => void dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })));

describe.skipIf(process.platform === "win32")("a Hub started by an attach", () => {
  it("accepts a Hub on its attach socket, then exits after Grace and removes daemon.json and the socket", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "cx-home-")));
    const sockDir = realpathSync(mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "cx-"))); // short: a socket path holds 103 bytes on macOS
    dirs.push(home, sockDir);
    const cfg = join(home, "cfg");
    const sock = join(sockDir, "a.sock");
    const child = spawn(process.execPath, ["--import", "tsx", main, "--no-open", "--port", "0"], { env: { ...process.env, HOME: home, XDG_CONFIG_HOME: cfg, CLAUDE_UI_CONFIG_DIR: join(cfg, "claude-ui"), CLAUDE_UI_ATTACH_SOCK: sock, CLAUDE_UI_STARTED_BY: "attach" }, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (b) => (err += b));
    const exited = new Promise<number | null>((ok) => child.on("exit", ok));
    try {
      for (let i = 0; i < 300 && !existsSync(sock); i++) await new Promise((r) => setTimeout(r, 100));
      expect(existsSync(sock), err).toBe(true);
      const lines: string[] = [];
      const s = connect(sock).on("data", (b) => lines.push(String(b)));
      s.write('{"hello":{"schema":[1,1]}}\n{"grace":1}\n');
      for (let i = 0; i < 50 && !lines.join("").includes("ready"); i++) await new Promise((r) => setTimeout(r, 100));
      expect(lines.join("")).toMatch(/"ready":true.*"schema":\[1,1\].*"startedBy":"attach"/);
      s.end();
      expect(await exited).toBe(0);
      expect(existsSync(sock)).toBe(false);
    } finally {
      child.kill("SIGKILL");
      await exited.catch(() => {});
    }
  }, 60_000);
});
});

describe("side-worker-notifications", () => {
const dir = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
const webRoot = dir("swn-web-");
writeFileSync(join(webRoot, "index.html"), "<h1>app</h1>");
const root = dir("swn-side-");
const cfg = dir("swn-cfg-");

const settings = createSettings({ file: join(cfg, "settings.json") });
settings.set({ orchestration: { enabled: true, workerNotifications: false } });
let hostPush: (p: PushPayload) => void = () => {};
const side = createDaemon({
  webRoot,
  token: "",
  roots: [root],
  appSettings: settings,
  query: permissionQuery as never,
  projects: createProjects(),
  settingsFile: join(cfg, "sessions.json"),
  push: { publicKey: "", subscribe: () => false, send: async (p: PushPayload) => hostPush(p) },
  history: { listSessions: (async () => []) as never, getSessionInfo: (async () => undefined) as never, getSessionMessages: (async () => []) as never },
});
const spawnSide = async (): Promise<SideProcess> => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const exit = new EventEmitter();
  hostPush = runSide({ ready: { schema: [1, 1], version: "1.0.0" },  input: stdin, output: stdout, accept: side.accept, onEnd: () => exit.emit("exit", 0) }).push;
  return { stdin, stdout, stderr: new PassThrough(), kill: () => stdin.end(), on: (e, l) => exit.on(e, l) };
};
const hubPushes: PushPayload[] = [];
const hub = createSides({ targets: [wslSide("Ubuntu")], spawn: spawnSide, onPush: forwardSidePush({ send: async (p) => void hubPushes.push(p) }), posixLocal: true });
afterAll(() => {
  side.close();
  hub.close();
  for (const d of [webRoot, root, cfg]) rmSync(d, { recursive: true, force: true });
});

it("a worker on a side with the setting off sends no finish push through the hub; its request still pushes (GH-387, GH-835)", async () => {
  await hub.start("wsl:Ubuntu");
  const coord = side.orchestration.tools("00000000-0000-4000-8000-0000000000c0");
  const call = async (name: string, input: object) => JSON.parse(((await coord.find((t) => t.name === name)!.handler(input as never, {})) as { content: { text: string }[] }).content[0]!.text);
  const w = await call("worker_start", { name: "w1", cwd: root, prompt: "run tests" });
  expect(w.sessionId).toBeTruthy();
  // The request goes to the user at once: one push through the hub, no coordinator step.
  await vi.waitFor(() => expect(hubPushes.map((p) => p.body)).toEqual([expect.stringMatching(/^Needs input · /)]), { timeout: 5000 });
}, 20000);
});

describe("side-frame-compat", () => {
/** Daemon -> Hub lines of the previous build. */
const OLD_TO_HUB: [string, string][] = [
  ['{"ready":true,"killTree":true,"hb":true}', "ready"],
  ['{"ready":true}', "ready"],
  ['{"hb":1}', "hb"],
  ['{"running":true}', "running"],
  ['{"push":{"sessionId":"s","title":"t","body":"b"}}', "push"],
  ['{"c":1,"m":{"type":"x"}}', "message"],
  ['{"g":1,"out":"","err":""}', "git"],
  ['{"g":2,"out":"","err":"x","error":{"message":"m","code":1,"killed":false,"signal":null}}', "git"],
];

describe("frames stay readable", () => {
  it("a Hub parses every pinned Daemon line; a ready without build names none", () => {
    for (const [line, kind] of OLD_TO_HUB) {
      const r = parseSideFrame(line);
      expect(r, line).toMatchObject({ frame: { kind } });
    }
    expect(parseSideFrame('{"ready":true,"killTree":true,"hb":true}')).toMatchObject({ frame: { build: undefined } });
    expect(parseSideFrame('{"running":true}')).toEqual({ frame: { kind: "running", running: true } });
  });
  it("a Daemon line of the next build that this build does not know is dropped, not fatal; so are the frames of the old protocol (terminals, taken)", () => {
    for (const line of ['{"future":1}', '{"terminals":2}', '{"taken":1}']) expect(parseSideFrame(line), line).toEqual({ error: "unknown frame" });
  });
  it("ready with schema, version and startedBy parses; ready without schema parses too (the Hub then shows a mismatch)", () => {
    expect(parseSideFrame('{"ready":true,"killTree":true,"hb":true,"build":"1.2-3","schema":[1,2],"version":"1.1.0","startedBy":"attach"}')).toMatchObject({ frame: { kind: "ready", build: "1.2-3", schema: [1, 2], version: "1.1.0", startedBy: "attach" } });
    expect(parseSideFrame('{"ready":true}')).toMatchObject({ frame: { kind: "ready", schema: undefined, version: undefined, startedBy: undefined } });
  });
});

describe("an attach server serves the lines a Hub writes", () => {
  it("open, message, close, git, grace and heartbeat", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const opened: string[] = [];
    const msgs: string[] = [];
    const closed: string[] = [];
    let grace = 0;
    const git = vi.fn().mockResolvedValue({ stdout: Buffer.from("ok"), stderr: "" });
    const out: string[] = [];
    output.on("data", (b) => out.push(String(b)));
    runSide({ input, output, accept: (ws) => (opened.push("o"), ws.on("message", (m: string) => msgs.push(m)), ws.on("close", () => closed.push("x"))), git, onGrace: (ms) => (grace = ms) });
    for (const l of ['{"c":1,"o":1}', '{"c":1,"m":{"type":"ping"}}', '{"hb":1}', '{"grace":1800000}', '{"g":1,"git":{"cwd":"/r","args":["status"],"env":{}}}', '{"c":1,"x":1}']) input.write(l + "\n");
    await new Promise((r) => setTimeout(r, 20));
    expect(opened).toEqual(["o"]);
    expect(msgs).toEqual(['{"type":"ping"}']);
    expect(closed).toEqual(["x"]);
    expect(grace).toBe(1_800_000);
    expect(git).toHaveBeenCalledTimes(1);
    expect(out.join("")).toContain('{"g":1,"out":"b2s=","err":""}');
  });

  it("every line a Hub writes (hello, open, send, close, git, grace, heartbeat) has a pinned shape; the hello names the schema range", async () => {
    const SHAPES = ['["c","o"]', '["c","m"]', '["c","x"]', '["g","git"]', '["hb"]', '["grace"]', '["hello"]'];
    const stdin = new PassThrough();
    const sent: string[] = [];
    stdin.on("data", (b) => sent.push(...String(b).split("\n").filter(Boolean)));
    const stdout = new PassThrough();
    stdout.write('{"ready":true,"killTree":true,"hb":true,"build":"old","schema":[1,1],"version":"1.1.0"}\n{"running":false}\n');
    const proc: SideProcess = { stdin, stdout, stderr: new PassThrough(), kill: () => {}, on: () => {} };
    vi.useFakeTimers();
    try {
      const sides = createSides({ targets: [sideTarget("ssh", "box")], spawn: () => proc, key: () => "new", heartbeatMs: 1_000, grace: { read: () => ({}), write: () => {} } });
      await sides.start("ssh:box");
      const c = sides.open("ssh:box", () => {})!;
      c.send({ type: "session.list" } as never);
      c.close();
      void sides.git("ssh:box", { cwd: "/r", args: ["status"], env: {} } as never).catch(() => {});
      await vi.advanceTimersByTimeAsync(2_000); // heartbeats
      const shapes = new Set(sent.map((l) => JSON.stringify(Object.keys(JSON.parse(l)).sort())));
      expect([...shapes].every((x) => SHAPES.includes(x)), [...shapes].join(" ")).toBe(true);
      expect(sent[0]).toBe('{"hello":{"schema":[1,1]}}');
      sides.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a Hub attaches to an attach server of this build: ready", async () => {
    vi.useFakeTimers();
    try {
      const { d } = daemon();
      const sides = createSides({ targets: [sideTarget("ssh", "box")], spawn: () => pipe(d), heartbeatMs: 1e9 });
      await sides.start("ssh:box");
      expect(sides.list()[0]).toMatchObject({ state: "ready" });
      sides.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

// ADR 0009: the range of side frame schemas decides whether two Hubs can attach; a mismatch row names which side updates.
it("schemaOverlap: ranges that share a number overlap", () => {
  expect(schemaOverlap([1, 1], [1, 1])).toBe(true);
  expect(schemaOverlap([1, 2], [2, 3])).toBe(true);
  expect(schemaOverlap([1, 1], [2, 2])).toBe(false);
  expect(schemaOverlap([3, 4], [1, 2])).toBe(false);
});

const mismatch = (remoteOlder: boolean) => ({ local: "1.2.0", remote: "1.0.0", localSchema: [1, 1] as [number, number], remoteOlder });
it("mismatchMessage: an older remote is updated there, a newer remote means updating this Hub", () => {
  expect(mismatchMessage("SSH: box", mismatch(true))).toBe("SSH: box runs Claude UI 1.0.0, this is 1.2.0: they cannot work together. Update it there; it attaches by itself afterwards.");
  expect(mismatchMessage("SSH: box", mismatch(false))).toBe("SSH: box runs Claude UI 1.0.0, newer than this 1.2.0: they cannot work together. Update this Claude UI.");
});
});

describe("side-frames", () => {
const valid = { sessionId: "s1", title: "Done", body: "finished" };

async function setup(o: { before?: string; maxLineChars?: number } = {}) {
  const stdout = new PassThrough();
  const proc = { stdin: new PassThrough(), stdout, stderr: new PassThrough(), kill: () => {}, on: (e: "exit", l: (c: number | null) => void) => new EventEmitter().on(e, l) };
  const shown: PushPayload[] = [];
  // Wired as main.ts does: a push that fails must only be logged.
  const push = createPush({ dir: mkdtempSync(join(tmpdir(), "side-frames-")), notify: async (p) => void shown.push(p) });
  const sides = createSides({
    targets: [wslSide("Ubuntu")],
    spawn: async () => proc,
    onPush: forwardSidePush(push),
    ...(o.maxLineChars && { maxLineChars: o.maxLineChars }),
  });
  if (o.before) stdout.write(o.before);
  stdout.write('{"ready":true,"schema":[1,1],"version":"1.0.0"}\n');
  await sides.start("wsl:Ubuntu");
  const got: ServerMessage[] = [];
  const conn = sides.open("wsl:Ubuntu", (m) => got.push(m))!;
  const c = 1;
  /** Writes the text and waits until it was processed. */
  const feed = async (text: string | Buffer) => (stdout.write(text), await new Promise((r) => setTimeout(r, 20)));
  /** A good frame after the bad one: the side still works. */
  const proves = async () => {
    const before = got.length;
    await feed(JSON.stringify({ c, m: { type: "reply", reqId: "ok", result: 1 } }) + "\n");
    expect(got.length).toBe(before + 1);
  };
  return { sides, feed, got, shown, proves, conn, stdout };
}

describe("side frames (GH-278)", () => {
  let err: ReturnType<typeof vi.spyOn>;
  const rejections: unknown[] = [];
  const onRejection = (e: unknown) => rejections.push(e);
  beforeEach(() => {
    err = vi.spyOn(console, "error").mockImplementation(() => {});
    process.on("unhandledRejection", onRejection);
  });
  afterEach(() => {
    process.off("unhandledRejection", onRejection);
    err.mockRestore();
    rejections.length = 0;
  });
  const logged = () => err.mock.calls.map((a: unknown[]) => a.join(" ")).join("\n");

  it.each([
    ["null", "null"],
    ["number", "42"],
    ["string", '"x"'],
    ["array", '[{"c":1,"m":{}}]'],
    ["empty push", '{"push":{}}'],
    ["push without body", '{"push":{"sessionId":"s","title":"t"}}'],
    ["push of wrong types", '{"push":{"sessionId":1,"title":2,"body":3}}'],
    ["push null", '{"push":null}'],
    ["string c", '{"c":"x"}'],
    ["c without m", '{"c":1}'],
    ["null m", '{"c":1,"m":null}'],
    ["array m", '{"c":1,"m":[1]}'],
    ["fractional c", '{"c":1.5,"m":{}}'],
    ["ready false-like", '{"ready":"yes"}'],
    ["running non-boolean", '{"running":"yes"}'],
    ["unknown key", '{"zzz":1}'],
    ["deeply nested", "[".repeat(100_000) + "]".repeat(100_000)],
  ])("drops %s, logs it, keeps working", async (_n, line) => {
    const t = await setup();
    await t.feed(line + "\n");
    expect(t.got).toEqual([]);
    expect(t.shown).toEqual([]);
    expect(logged()).toMatch(/side wsl:Ubuntu/);
    expect(rejections).toEqual([]);
    await t.proves();
  });

  it("drops a non-JSON line after ready and logs a short prefix only", async () => {
    const t = await setup();
    await t.feed("Welcome to the shell " + "x".repeat(500) + "\n");
    expect(logged()).toMatch(/not JSON/);
    expect(logged().length).toBeLessThan(300);
    await t.proves();
  });

  it("does not log the content of a dropped frame beyond a short prefix", async () => {
    const t = await setup();
    await t.feed(JSON.stringify({ c: "x", secret: "PROMPT-" + "s".repeat(200) }) + "\n");
    expect(logged()).not.toContain("s".repeat(60));
  });

  it("delivers a valid push, also after a bad one", async () => {
    const t = await setup();
    await t.feed('{"push":{}}\n');
    await t.feed(JSON.stringify({ push: valid }) + "\n");
    expect(t.shown).toEqual([valid]);
  });

  it("keeps optional push fields", async () => {
    const t = await setup();
    await t.feed(JSON.stringify({ push: { ...valid, tag: "t", silent: true, replace: false } }) + "\n");
    expect(t.shown).toEqual([{ ...valid, tag: "t", silent: true, replace: false }]);
  });

  it("covers the largest legitimate frame: the cap is at least 128 MiB", () => {
    expect(MAX_SIDE_LINE_CHARS).toBeGreaterThanOrEqual(128 * 1024 * 1024);
  });

  it("accepts a 66 MiB frame (a prompt with images echoed as one event)", async () => {
    const t = await setup();
    await t.feed(JSON.stringify({ c: 1, m: { type: "event", part: { type: "user_text", images: ["x".repeat(66 * 1024 * 1024)] } } }) + "\n");
    expect(t.got).toHaveLength(1);
    expect(logged()).toBe("");
  });

  it("drops a line over the cap, logs it once, recovers on the next line", async () => {
    const t = await setup({ maxLineChars: 1000 });
    await t.feed(JSON.stringify({ c: 1, m: { type: "reply", reqId: "big", result: "x".repeat(5000) } }) + "\n");
    expect(t.got).toEqual([]);
    expect(logged()).toMatch(/too long/);
    await t.proves();
  });

  it("stops buffering at the cap while a line is still arriving, logs once", async () => {
    const t = await setup({ maxLineChars: 1000 });
    for (let i = 0; i < 12; i++) await t.feed("y".repeat(400));
    expect(logged().match(/too long/g)).toHaveLength(1);
    await t.feed("tail\n");
    await t.proves();
  });

  it("does not parse the tail of a dropped long line as a frame", async () => {
    const t = await setup({ maxLineChars: 1000 });
    await t.feed("z".repeat(2000)); // over the cap, no newline yet
    await t.feed(JSON.stringify({ push: valid }) + "\n"); // the end of the same line
    expect(t.shown).toEqual([]);
    await t.feed(JSON.stringify({ push: valid }) + "\n");
    expect(t.shown).toEqual([valid]);
  });

  it("does not parse the tail of a dropped long line sent in one chunk with the next line", async () => {
    const t = await setup({ maxLineChars: 1000 });
    await t.feed("z".repeat(2000));
    await t.feed(JSON.stringify({ push: valid }) + "\n" + JSON.stringify({ push: { ...valid, title: "second" } }) + "\n");
    expect(t.shown).toEqual([{ ...valid, title: "second" }]);
  });

  it("logs a dropped line with at most 32 characters of it", async () => {
    const t = await setup();
    await t.feed("A".repeat(10) + "B".repeat(100) + "\n");
    expect(logged()).toContain("A".repeat(10) + "B".repeat(22) + '"…');
    expect(logged()).not.toContain("B".repeat(23));
  });

  it("logs an over-long line once, not again when its newline arrives", async () => {
    const t = await setup({ maxLineChars: 1000 });
    await t.feed("q".repeat(1500));
    await t.feed("q".repeat(500) + "\n");
    expect(logged().match(/dropped a line/g)).toHaveLength(1);
    await t.proves();
  });

  it("does not log shell start-up output before ready", async () => {
    const t = await setup({ before: "Welcome to Ubuntu\nlast login: today\n" });
    expect(logged()).toBe("");
    await t.feed("still not a frame\n");
    expect(logged()).toMatch(/not JSON/);
  });

  it("logs at most 20 dropped lines per run", async () => {
    const t = await setup();
    for (let i = 0; i < 30; i++) t.stdout.write("garbage " + i + "\n");
    await t.feed("");
    expect(logged().match(/dropped a line/g)).toHaveLength(20);
  });

  it("logs control characters escaped, never raw", async () => {
    const t = await setup();
    await t.feed("\x1b[31mred\x07\r\u0000 text\n");
    expect(logged()).toContain("dropped a line");
    expect(logged()).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f]/);
  });

  it("a push that fails is logged, never an unhandled rejection (hub wiring)", async () => {
    const forward = forwardSidePush({ send: async () => Promise.reject(new Error("boom")) });
    forward(valid);
    await new Promise((r) => setTimeout(r, 20));
    expect(rejections).toEqual([]);
    expect(logged()).toMatch(/push from a side failed: boom/);
  });

  it("runSide (side process) ignores a null, number or array line from the hub", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const accepted: unknown[] = [];
    runSide({ ready: { schema: [1, 1], version: "1.0.0" },  input, output, accept: (ws) => accepted.push(ws) });
    expect(() => input.write('null\n42\n[1]\n"s"\n{"c":1,"o":1}\n')).not.toThrow();
    await new Promise((r) => setTimeout(r, 20));
    expect(accepted).toHaveLength(1);
  });

  it("joins a valid frame split across chunks", async () => {
    const t = await setup();
    const line = JSON.stringify({ c: 1, m: { type: "reply", reqId: "split", result: "é€😀" } }) + "\n";
    const b = Buffer.from(line);
    await t.feed(b.subarray(0, 20));
    await t.feed(b.subarray(20, 47));
    await t.feed(b.subarray(47));
    expect(t.got).toHaveLength(1);
  });

  // EPIPE on the pipe's socket (a killed bridge, a dead ssh) must end the pipe, never crash the daemon as an unhandled 'error'.
  it("runSide ends the pipe (closes its virtual connections, onEnd) when the input side errors", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const accepted: SideSocket[] = [];
    let ended = 0;
    runSide({ ready: { schema: [1, 1], version: "1.0.0" }, input, output, accept: (ws) => accepted.push(ws), onEnd: () => ended++ });
    input.write(JSON.stringify({ c: 1, o: 1 }) + "\n");
    await new Promise((r) => setTimeout(r, 20));
    expect(accepted).toHaveLength(1);
    const closed = new Promise<void>((r) => accepted[0]!.once("close", () => r()));
    input.destroy(new Error("EPIPE: the bridge was killed"));
    await closed;
    await new Promise((r) => setTimeout(r, 20));
    expect(ended).toBe(1);
    expect(rejections).toEqual([]);
  });

  it("runSide ends the pipe when the output side errors (a write to a dead socket)", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let ended = 0;
    runSide({ ready: { schema: [1, 1], version: "1.0.0" }, input, output, accept: () => {}, onEnd: () => ended++ });
    await new Promise((r) => setTimeout(r, 20));
    output.destroy(new Error("write EPIPE"));
    await new Promise((r) => setTimeout(r, 20));
    expect(ended).toBe(1);
    expect(rejections).toEqual([]);
  });
});

it("runSide().running(true) writes a running frame (GH-523)", () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const io = runSide({ input, output, accept: () => {} });
  output.read();
  io.running(true);
  expect(String(output.read())).toBe('{"running":true}\n');
});
});
