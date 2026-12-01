import { describe, expect, it, afterAll, beforeAll, vi } from "vitest";
import { editorLabel, parseEditorCommand, type ServerMessage, TOKEN_PROTOCOL_PREFIX, WS_PROTOCOL } from "@claude-ui/protocol";
import { customCommand, detectEditors, findOnPath, openCommand, type Launcher, type OpenCommand } from "../src/open-external.ts";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import WebSocket from "ws";
import { EventEmitter } from "node:events";
import { createDaemon } from "../src/server.ts";
import { createSettings } from "../src/settings.ts";
import { permissionQuery } from "./fake-query.ts";
import { canSymlink, needsLinks } from "./symlink-support.ts";

const cli = { cli: "/bin/code" };
describe("openCommand", () => {
  it("reveal; default app: files only", () => {
    {
      expect(openCommand("darwin", "reveal", "/p/a b.txt", "/p", false)).toEqual({ cmd: "open", args: ["-R", "/p/a b.txt"] });
      expect(openCommand("win32", "reveal", "C:\\p\\a b.txt", "C:\\p", false)).toEqual({ cmd: "explorer.exe", args: ['/select,"C:\\p\\a b.txt"'], verbatim: true, ignoreExit: true });
      expect(openCommand("linux", "reveal", "/p/a.txt", "/p", false)).toEqual({ cmd: "xdg-open", args: ["/p"] });
      expect(openCommand("linux", "reveal", "/p/dir", "/p", true)).toEqual({ cmd: "xdg-open", args: ["/p/dir"] });
    }
    {
      expect(openCommand("darwin", "default", "/p/a.pdf", "/p", false)).toEqual({ cmd: "open", args: ["/p/a.pdf"] });
      expect(openCommand("win32", "default", "C:\\p\\a & b.pdf", "C:\\p", false)).toEqual({ cmd: "explorer.exe", args: ['"C:\\p\\a & b.pdf"'], verbatim: true, ignoreExit: true });
      expect(openCommand("linux", "default", "/p/a.pdf", "/p", false)).toEqual({ cmd: "xdg-open", args: ["/p/a.pdf"] });
      expect(() => openCommand("linux", "default", "/p/d", "/p", true)).toThrow(/folder/);
    }
  });
  it("a Windows .cmd editor launcher refuses a path holding %", () => {
    expect(() => openCommand("win32", "code", "C:\\p\\%PATH%.ts", "C:\\p", false, { cli: "C:\\bin\\code.cmd" })).toThrow(/%/);
  });
  it("editor: file beside its root, folder alone, app bundle through open -a; Windows .cmd launcher: cmd.exe with quoted arguments, .exe direct", () => {
    {
      expect(openCommand("linux", "code", "/p/a.ts", "/p", false, cli)).toEqual({ cmd: "/bin/code", args: ["/p", "/p/a.ts"] });
      expect(openCommand("linux", "code", "/p/d", "/p", true, cli)).toEqual({ cmd: "/bin/code", args: ["/p/d"] });
      expect(openCommand("darwin", "cursor", "/p/a.ts", "/p", false, { app: "/Applications/Cursor.app" })).toEqual({ cmd: "open", args: ["-a", "/Applications/Cursor.app", "/p", "/p/a.ts"] });
      expect(() => openCommand("linux", "idea", "/p/a.ts", "/p", false)).toThrow(/not installed/);
    }
    {
      expect(openCommand("win32", "code", "C:\\p\\a & b.ts", "C:\\p", false, { cli: "C:\\bin\\code.cmd" })).toEqual({
        cmd: "cmd.exe",
        args: ["/d", "/s", "/c", '""C:\\bin\\code.cmd" "C:\\p" "C:\\p\\a & b.ts""'],
        verbatim: true,
      });
      expect(openCommand("win32", "idea", "C:\\p\\a.ts", "C:\\p", false, { cli: "C:\\bin\\idea64.exe" })).toEqual({ cmd: "C:\\bin\\idea64.exe", args: ["C:\\p", "C:\\p\\a.ts"] });
    }
  });
});

describe("detectEditors", () => {
  const has = (...f: string[]) => (p: string) => f.includes(p);
  it("detectEditors: finds the CLI on PATH; Windows PATHEXT; macOS app bundle when the CLI is not on PATH; none", () => {
    {
      const m = detectEditors({ platform: "linux", env: { PATH: "/x:/usr/bin" }, exists: has("/usr/bin/code"), home: "/h" });
      expect([...m]).toEqual([["code", { cli: "/usr/bin/code" }]]);
    }
    {
      const m = detectEditors({ platform: "win32", env: { PATH: "C:\\bin", PATHEXT: ".EXE;.CMD" }, exists: has("C:\\bin\\cursor.cmd"), home: "C:\\h" });
      expect(m.get("cursor")).toEqual({ cli: "C:\\bin\\cursor.cmd" });
    }
    {
      const m = detectEditors({ platform: "darwin", env: { PATH: "/usr/bin" }, exists: has("/h/Applications/IntelliJ IDEA CE.app", "/Applications/Cursor.app"), home: "/h" });
      expect([...m]).toEqual([["cursor", { app: "/Applications/Cursor.app" }], ["idea", { app: "/h/Applications/IntelliJ IDEA CE.app" }]]);
    }
    {
      expect(detectEditors({ platform: "linux", env: {}, exists: () => false, home: "/h" }).size).toBe(0);
    }
  });
  it("WSL: reveal and default go to Windows Explorer with the Windows path as one argument; an editor keeps the POSIX paths", () => {
    {
      const w = "\\\\wsl.localhost\\Ubuntu\\p\\a b\\ä.txt";
      expect(openCommand("linux", "reveal", "/p/a b/ä.txt", "/p", false, undefined, w)).toEqual({ cmd: "explorer.exe", args: ["/select," + w], ignoreExit: true });
      expect(openCommand("linux", "reveal", "/p/d", "/p", true, undefined, w)).toEqual({ cmd: "explorer.exe", args: ["/select," + w], ignoreExit: true });
      expect(openCommand("linux", "default", "/p/a.pdf", "/p", false, undefined, w)).toEqual({ cmd: "explorer.exe", args: [w], ignoreExit: true });
      expect(() => openCommand("linux", "default", "/p/d", "/p", true, undefined, w)).toThrow(/folder/);
    }
    {
      expect(openCommand("linux", "code", "/p/a.ts", "/p", false, { cli: "/bin/code" }, "\\\\wsl.localhost\\U\\p\\a.ts")).toEqual({ cmd: "/bin/code", args: ["/p", "/p/a.ts"] });
    }
  });
});

describe("custom editor command (GH-646)", () => {
  const found = (n: string) => (n.startsWith("/") || n.startsWith("C:") ? n : "/usr/bin/" + n);
  it("parseEditorCommand: words, quotes, unbalanced; appends the paths without placeholders; replaces {path} and {root} inside an argument", () => {
    {
      expect(parseEditorCommand('subl  {root} "{path}"')).toEqual(["subl", "{root}", "{path}"]);
      expect(parseEditorCommand('"C:\\Program Files\\S\\subl.exe" --a="b c"')).toEqual(["C:\\Program Files\\S\\subl.exe", "--a=b c"]);
      expect(parseEditorCommand('a "" b')).toEqual(["a", "", "b"]);
      expect(parseEditorCommand('a "b')).toEqual([]);
      expect(parseEditorCommand("  ")).toEqual([]);
    }
    {
      expect(customCommand(["subl"], "/p/a.ts", "/p", false, "linux", found)).toEqual({ cmd: "/usr/bin/subl", args: ["/p", "/p/a.ts"] });
      expect(customCommand(["subl", "-n"], "/p/d", "/p", true, "linux", found)).toEqual({ cmd: "/usr/bin/subl", args: ["-n", "/p/d"] });
    }
    {
      expect(customCommand(["subl", "--goto={path}", "{root}"], "/p/a.ts", "/p", false, "linux", found)).toEqual({ cmd: "/usr/bin/subl", args: ["--goto=/p/a.ts", "/p"] });
    }
  });
  it("a file name holding {root} is not replaced again", () => {
    {
      expect(customCommand(["e", "{path}"], "/p/n-{root}.md", "/p", false, "linux", found).args).toEqual(["/p/n-{root}.md"]);
    }
  });
  it("a custom editor command that resolves to a Windows .cmd refuses a path holding %", () => {
    expect(() => customCommand(["ed", "{path}"], "C:\\p\\%X%.ts", "C:\\p", false, "win32", () => "C:\\bin\\ed.cmd")).toThrow(/%/);
  });
  it("shell metacharacters in a file name stay literal in argv", () => {
    const p = "/p/a;b|c&$(x)`y`'z.ts";
    expect(customCommand(["e", "{path}"], p, "/p", false, "linux", found).args).toEqual([p]);
  });
  it("not found: editor_missing; findOnPath: PATH search with PATHEXT; editorLabel: name, else program name", () => {
    {
      expect(() => customCommand(["nope"], "/p/a", "/p", false, "linux", () => undefined)).toThrow(/not found: nope/);
      expect(customCommand(["ed", "{path}"], "C:\\p\\a & b.ts", "C:\\p", false, "win32", () => "C:\\bin\\ed.cmd")).toEqual({ cmd: "cmd.exe", args: ["/d", "/s", "/c", '""C:\\bin\\ed.cmd" "C:\\p\\a & b.ts""'], verbatim: true });
    }
    {
      const o = { platform: "win32" as const, env: { PATH: "C:\\a;C:\\b", PATHEXT: ".EXE;.CMD" }, exists: (p: string) => p === "C:\\b\\ed.cmd" || p === "C:\\x\\y.exe" };
      expect(findOnPath(o, "ed")).toBe("C:\\b\\ed.cmd");
      expect(findOnPath(o, "C:\\x\\y.exe")).toBe("C:\\x\\y.exe");
      expect(findOnPath({ ...o, platform: "linux", env: { PATH: "/a:/b" }, exists: (p) => p === "/b/ed" }, "ed")).toBe("/b/ed");
    }
    {
      expect(editorLabel({ command: '"C:\\Sublime Text\\subl.exe" {path}', name: "" })).toBe("subl");
      expect(editorLabel({ command: "/usr/bin/subl", name: "S" })).toBe("S");
      expect(editorLabel({ command: "/x/.edit", name: "" })).toBe(".edit");
    }
  });
});

describe("open-external-server", () => {
const token = "t0ken-for-tests_abcdefghijklmnopqrstuvwxyz0";
const dir = realpathSync(mkdtempSync(join(tmpdir(), "oe-")));
const outside = realpathSync(mkdtempSync(join(tmpdir(), "oe-out-")));
const root = join(dir, "root");
mkdirSync(join(root, "sub"), { recursive: true });
writeFileSync(join(root, "a.txt"), "x");
writeFileSync(join(outside, "o.txt"), "x");
if (canSymlink) symlinkSync(join(outside, "o.txt"), join(root, "link.txt"));

const run = vi.fn<(c: OpenCommand) => Promise<void>>(async () => {});
const editors = new Map<"code", Launcher>([["code", { cli: "/bin/code" }]]);
const mk = (extra: object = {}) => createDaemon({ webRoot: dir, roots: [root], query: permissionQuery as never, token, appSettings: createSettings({ file: join(dir, `s${Math.random()}.json`) }), openExternal: { run, editors: () => editors }, ...extra });
const d = mk();
const tail = mk({ hostnames: ["box.tail1234.ts.net"] });
let port = 0;
let tailPort = 0;
beforeAll(async () => {
  for (const h of [d, tail]) await new Promise<void>((r) => h.listen(0, "127.0.0.1", r));
  port = (d.address() as AddressInfo).port;
  tailPort = (tail.address() as AddressInfo).port;
});
afterAll(() => void (d.close(), tail.close()));

async function client(p: number, host?: string) {
  const headers = host ? { host, origin: `http://${host}` } : { origin: `http://127.0.0.1:${p}` };
  const ws = new WebSocket(`ws://127.0.0.1:${p}/ws`, [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${token}`], { headers });
  const inbox: ServerMessage[] = [];
  ws.on("message", (x) => inbox.push(JSON.parse(String(x))));
  await new Promise((r) => ws.once("open", r));
  return async (msg: object) => {
    const reqId = Math.random().toString(36);
    ws.send(JSON.stringify({ ...msg, reqId }));
    return vi.waitFor(() => inbox.find((m) => (m.type === "reply" || m.type === "error") && m.reqId === reqId) ?? Promise.reject(new Error("no reply")), { timeout: 5000 }) as unknown as Promise<any>;
  };
}
const open = (path: string, w: string, cwd = root) => ({ type: "fs.openExternal", path, cwd, with: w });

describe("fs.openExternal", () => {
  it("local connection: spawns the command for the canonical path", async () => {
    run.mockClear();
    const req = await client(port);
    expect(await req(open(join(root, "a.txt"), "reveal"))).toMatchObject({ type: "reply", result: {} });
    expect(run).toHaveBeenCalledOnce();
    const file = join(root, "a.txt");
    expect(run.mock.calls[0]![0].args).toContain(process.platform === "linux" ? root : process.platform === "win32" ? `/select,"${file}"` : file);
    expect(await req(open(join(root, "a.txt"), "code"))).toMatchObject({ type: "reply" });
    expect(run.mock.calls[1]![0]).toMatchObject({ cmd: "/bin/code", args: [root, join(root, "a.txt")] });
    expect(await req(open(join(root, "sub"), "reveal"))).toMatchObject({ type: "reply" });
  });
  it("a Host that is not local (tailscale, LAN) opens the app too (GH-1021)", async () => {
    run.mockClear();
    const req = await client(tailPort, "box.tail1234.ts.net");
    expect(await req(open(join(root, "a.txt"), "reveal"))).toMatchObject({ type: "reply", result: {} });
    expect(run).toHaveBeenCalledOnce();
  });
  it.skipIf(!canSymlink)(needsLinks("refuses a link inside the root that leads out of it"), async () => {
    const req = await client(port);
    expect(await req(open(join(root, "link.txt"), "reveal"))).toMatchObject({ code: "path_not_allowed" });
  });
  it("refuses bad input", async () => {
    run.mockClear();
    const req = await client(port);
    expect(await req(open(join(outside, "o.txt"), "reveal"))).toMatchObject({ code: "path_not_allowed" });
    expect(await req(open("rel.txt", "reveal"))).toMatchObject({ code: "path_not_allowed" });
    expect(await req(open(join(root, "gone.txt"), "reveal"))).toMatchObject({ code: "not_found" });
    expect(await req(open(join(root, "a.txt"), "reveal", outside))).toMatchObject({ code: "cwd_not_allowed" });
    expect(await req(open(join(root, "a.txt"), "rm -rf"))).toMatchObject({ code: "bad_request" });
    expect(await req(open(join(root, "sub"), "default"))).toMatchObject({ code: "bad_request" });
    expect(await req(open(join(root, "a.txt"), "idea"))).toMatchObject({ code: "editor_missing" });
    expect(run).not.toHaveBeenCalled();
  });
  it("a failing spawn is open_failed", async () => {
    run.mockRejectedValueOnce(new Error("boom"));
    expect(await (await client(port))(open(join(root, "a.txt"), "reveal"))).toMatchObject({ code: "open_failed", message: "boom" });
  });
  it("settings.get lists the detected editors; absent without the option", async () => {
    expect((await (await client(port))({ type: "settings.get" })).result.daemon.editors).toEqual([{ id: "code", label: "VS Code" }]);
    const plain = mk({ openExternal: undefined });
    await new Promise<void>((r) => plain.listen(0, "127.0.0.1", r));
    try {
      const req = await client((plain.address() as AddressInfo).port);
      expect((await req({ type: "settings.get" })).result.daemon.editors).toBeUndefined();
    } finally {
      plain.close();
    }
  });
});

describe("fs.openExternal in a WSL daemon (winPath)", () => {
  const winPath = vi.fn(async (p: string) => "\\\\wsl.localhost\\U" + p.replaceAll("/", "\\"));
  const wsl = mk({ openExternal: { run, editors: () => editors, winPath } });
  const plain = mk();
  /** A side's virtual connection (no HTTP request); returns what the daemon sent. */
  const virtual = (daemon: typeof d) => {
    const ws = Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1, bufferedAmount: 0, send: (x: string) => void sent.push(JSON.parse(x)), close() {}, ping() {}, terminate() {} });
    const sent: any[] = [];
    daemon.accept(ws as never);
    return async (msg: object) => {
      const reqId = Math.random().toString(36);
      ws.emit("message", Buffer.from(JSON.stringify({ ...msg, reqId })));
      return vi.waitFor(() => sent.find((m) => m.reqId === reqId && (m.type === "reply" || m.type === "error")) ?? Promise.reject(new Error("no reply")), { timeout: 5000 }) as Promise<any>;
    };
  };
  it("reveal and default run explorer.exe with the converted path; an editor keeps the POSIX paths", async () => {
    run.mockClear();
    const req = virtual(wsl);
    const a = join(root, "a.txt");
    expect(await req(open(a, "reveal"))).toMatchObject({ type: "reply" });
    expect(await req(open(a, "default"))).toMatchObject({ type: "reply" });
    expect(await req(open(a, "code"))).toMatchObject({ type: "reply" });
    const w = await winPath(a);
    expect(run.mock.calls.map((c) => c[0])).toEqual([
      { cmd: "explorer.exe", args: ["/select," + w], ignoreExit: true },
      { cmd: "explorer.exe", args: [w], ignoreExit: true },
      { cmd: "/bin/code", args: [root, a] },
    ]);
  });
  it("a winPath failure is open_failed and runs nothing", async () => {
    run.mockClear();
    winPath.mockRejectedValueOnce(new Error("wslpath: not found"));
    expect(await virtual(wsl)(open(join(root, "a.txt"), "reveal"))).toMatchObject({ type: "error", code: "open_failed", message: "wslpath: not found" });
    expect(run).not.toHaveBeenCalled();
  });
});

describe("fs.openExternal custom editor (GH-646)", () => {
  const prog = process.execPath;
  it("unset: editor_missing, runs nothing", async () => {
    run.mockClear();
    expect(await (await client(port))(open(join(root, "a.txt"), "custom"))).toMatchObject({ type: "error", code: "editor_missing" });
    expect(run).not.toHaveBeenCalled();
  });
  it("a Host that is not local cannot set it (not_local)", async () => {
    const req = await client(tailPort, "box.tail1234.ts.net");
    expect(await req({ type: "settings.set", patch: { editor: { command: "evil" } } })).toMatchObject({ type: "error", code: "not_local" });
    expect((await req({ type: "settings.get" })).result.settings.editor.command).toBe("");
  });
  it("invalid commands are bad_settings", async () => {
    const req = await client(port);
    for (const command of ['a "b', '""', "a\nb", "x".repeat(1025)]) expect(await req({ type: "settings.set", patch: { editor: { command } } })).toMatchObject({ type: "error", code: "bad_settings" });
  });
  it("set: listed in daemon.editors, runs the configured argv with the path; shell characters stay literal", async () => {
    const req = await client(port);
    const r = await req({ type: "settings.set", patch: { editor: { command: `"${prog}" --goto={path}`, name: "My Editor" } } });
    expect(r.result.daemon.editors.at(-1)).toEqual({ id: "custom", label: "My Editor" });
    writeFileSync(join(root, "a;b$(x)`y`'z.txt"), "x");
    run.mockClear();
    expect(await req(open(join(root, "a;b$(x)`y`'z.txt"), "custom"))).toMatchObject({ type: "reply" });
    expect(run.mock.calls[0]![0]).toEqual({ cmd: prog, args: [`--goto=${join(root, "a;b$(x)`y`'z.txt")}`] });
  });
  it("missing program: editor_missing; the command never comes from the message", async () => {
    const req = await client(port);
    await req({ type: "settings.set", patch: { editor: { command: "no-such-editor-xyz" } } });
    run.mockClear();
    expect(await req({ ...open(join(root, "a.txt"), "custom"), command: "evil" })).toMatchObject({ type: "error", code: "editor_missing" });
    expect(run).not.toHaveBeenCalled();
  });
});
});
