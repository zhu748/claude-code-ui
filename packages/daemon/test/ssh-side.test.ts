import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NODE_MIN, NODE_MIN_MAJOR } from "@claude-ui/protocol";
import { describe, expect, it, afterEach, beforeEach, vi } from "vitest";
import type { Exec } from "../src/docker-side.ts";
import type { Runner } from "../src/update.ts";
import { kindOf, nameOf, sideTarget, startOptIn } from "../src/side-kinds.ts";
import { addSshHost, checkSshSide, includeFiles, isWindowsHost, listSshHosts, parseSshCommand, parseSshConfig, loginEnvScript, prepareSshSide, sshArgs, sshConfigPath, sshError } from "../src/ssh-side.ts";
import { checkScript, setupMessage, setupScript, SWEEP_LINE, attachArgs, createSides, wslSide, type SavedSide, type SideProcess, isNewerBuild } from "../src/sides.ts";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { safeKey } from "../src/side-bundle.ts";
import { daemon, hub, noDaemon, pipe } from "./ssh-side-harness.ts";

const dir = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
const decode = (remote: string) => Buffer.from(/echo (\S+) \|/.exec(remote)![1]!, "base64").toString();

describe("side kinds", () => {
  it("kindOf, nameOf and sideTarget agree; only ssh is opt-in", () => {
    expect(["wsl:Ubuntu", "docker:dev", "ssh:box", "ssh:a:b", "other:x", "plain"].map(kindOf)).toEqual(["wsl", "docker", "ssh", "ssh", undefined, undefined]);
    expect(nameOf("ssh:a:b")).toBe("a:b");
    expect(sideTarget("ssh", "box")).toEqual({ id: "ssh:box", label: "SSH: box" });
    expect(sideTarget("docker", "dev")).toEqual({ id: "docker:dev", label: "Docker: dev" });
    expect([startOptIn("ssh:box"), startOptIn("docker:dev"), startOptIn("wsl:U")]).toEqual([true, false, false]);
  });
});

describe("parseSshConfig", () => {
  it("parseSshConfig: lists Host aliases (several per line, Host=, any case, comments, quotes, first occurrence only); skips wildcards, negations, option-like and spaced tokens; listSshHosts reads no file as none", () => {
    {
      const text = ["# Host nope", "Host box other # trailing", "  host=third", "HOST   \"quoted\"", "Host box", "Hostname 1.2.3.4", "Match host x"].join("\n");
      expect(parseSshConfig(text)).toEqual(["box", "other", "third", "quoted"]);
    }
    {
      expect(parseSshConfig("Host * *.corp ?x !bad \"a b\" good\r\nHost\tok")).toEqual(["good", "ok"]);
    }
    {
      expect(listSshHosts(undefined, { read: () => undefined })).toEqual([]);
      expect(listSshHosts(undefined, { read: () => "Host a\nHost b" })).toEqual(["a", "b"]);
    }
  });
  it("parseSshConfig skips an option-like alias (-oProxyCommand=x)", () => {
    expect(parseSshConfig("Host -oProxyCommand=x good")).toEqual(["good"]);
  });
  it("CLAUDE_UI_SSH_CONFIG names the file the hosts are read from", () => {
    expect(sshConfigPath({ CLAUDE_UI_SSH_CONFIG: "/x/cfg" })).toBe("/x/cfg");
    expect(sshConfigPath({ CLAUDE_UI_SSH_CONFIG: "" })).toBeUndefined();
    expect(sshConfigPath({})).toBeUndefined();
    const f = join(dir("cfg-"), "config");
    writeFileSync(f, "Host only-here\n");
    expect(listSshHosts(f)).toEqual(["only-here"]);
    expect(listSshHosts(join(dir("cfg-"), "missing"))).toEqual([]);
  });
});

describe("sshArgs", () => {
  it("sshArgs puts -- right before the alias, also after -F", () => {
    for (const a of [sshArgs("box", "x"), sshArgs("box", "x", [], "/s/ssh_config")]) expect(a.slice(a.indexOf("--"), a.indexOf("--") + 2)).toEqual(["--", "box"]);
  });
  it("sshArgs: a config file goes in as -F before --, none: no -F; the fixed options, -- before the alias, and a script that round-trips through base64", () => {
    {
      const a = sshArgs("box", "x", [], "/s/ssh_config");
      expect(a.slice(6, 9)).toEqual(["ServerAliveCountMax=3", "-F", "/s/ssh_config"]);
      expect(sshArgs("box", "x")).not.toContain("-F");
    }
    {
      const script = "echo 'a b'\nexit 3";
      const a = sshArgs("box", script, ["x y", "it's"]);
      expect(a.slice(0, 8)).toEqual(["-T", "-o", "BatchMode=yes", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "--"]);
      expect(a[8]).toBe("box");
      expect(a).toHaveLength(10);
      expect(decode(a[9]!)).toBe(`${loginEnvScript()}\n${script}`);
      expect(a[9]).not.toContain("\n");
      expect(a[9]!.endsWith(`sh 'x y' 'it'\\''s'`)).toBe(true);
    }
  });
});

describe.skipIf(process.platform === "win32")("loginEnvScript", () => {
  const home = (profile: string) => {
    const h = dir("login-");
    writeFileSync(join(h, ".bash_profile"), profile);
    return h;
  };
  const run = (env: Record<string, string | undefined>, seconds?: number) => {
    const t0 = Date.now();
    const out = execFileSync("sh", ["-c", `${loginEnvScript(seconds)}; printf '%s|%s' "$PATH" "$CUI_Q"`], { env: { PATH: process.env.PATH, ...env } as NodeJS.ProcessEnv, encoding: "utf8", timeout: 20_000 });
    return { out, ms: Date.now() - t0 };
  };
  const bash = existsSync("/bin/bash") ? "/bin/bash" : "/usr/bin/bash";
  it("imports PATH and quoted values of the login profile; its output is discarded", () => {
    const HOME = home(`echo noise; echo err >&2; export PATH=/gh592/bin:$PATH; export CUI_Q="a b'c"`);
    const { out } = run({ HOME, SHELL: bash });
    expect(out.startsWith("/gh592/bin:")).toBe(true);
    expect(out.endsWith("|a b'c")).toBe(true);
    expect(out).not.toContain("noise");
  });
  it("a readonly variable in the dump skips the import without stopping the script", () => {
    const HOME = home("export CUI_RO=2; export CUI_Q=x");
    const out = execFileSync("sh", ["-c", `readonly CUI_RO=1; ${loginEnvScript()}; printf 'after|%s' "$CUI_Q"`], { env: { PATH: process.env.PATH, HOME, SHELL: bash } as NodeJS.ProcessEnv, encoding: "utf8" });
    expect(out).toBe("after|");
  });
  it("PWD is not imported: a profile that cd's leaves the script's PWD alone", () => {
    const HOME = home("cd /; export CUI_Q=x");
    const out = execFileSync("sh", ["-c", `${loginEnvScript()}; printf '%s|%s' "$CUI_Q" "$PWD"`], { env: { PATH: process.env.PATH, HOME, SHELL: bash } as NodeJS.ProcessEnv, cwd: HOME, encoding: "utf8" });
    expect(out).toBe(`x|${HOME}`);
  });
  it("a profile that hangs is killed after the limit; the plain environment stays", () => {
    const { out, ms } = run({ HOME: home("sleep 30"), SHELL: bash }, 1);
    expect(ms).toBeLessThan(5_000);
    expect(out).toBe(`${process.env.PATH}|`);
  });
  it("fish is skipped", () => {
    const HOME = home("export CUI_Q=x");
    expect(run({ HOME, SHELL: "/usr/bin/fish" }).out).toBe(`${process.env.PATH}|`);
  });
  it.skipIf(!existsSync("/bin/zsh"))("zsh: ~/.zprofile is read", () => {
    const HOME = dir("login-");
    writeFileSync(join(HOME, ".zprofile"), "export PATH=/gh592/zsh:$PATH");
    expect(run({ HOME, SHELL: "/bin/zsh" }).out.startsWith("/gh592/zsh:")).toBe(true);
  });
});

describe("sshError", () => {
  const e = (stderr: string, code: number | null = 255) => sshError("box", { code, stderr });
  it("sshError: auth and host key failures tell to run ssh once in a terminal; unreachable keeps the last stderr line, no answer, the remote's own exit is not ssh's", () => {
    {
      expect(e("box: Permission denied (publickey).")).toBe("SSH: box: the host refused the login (key or password needed). Run `ssh box` once in a terminal, then retry.");
      expect(e("Too many authentication failures")).toContain("refused the login");
      expect(e("Host key verification failed.")).toBe("SSH: box: the host key is not trusted yet. Run `ssh box` once in a terminal to check and accept it, then retry.");
      expect(e("WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!")).toContain("host key is not trusted");
      expect(e("No ED25519 host key is known for box and you have requested strict checking.")).toContain("host key is not trusted");
    }
    {
      expect(e("ssh: Could not resolve hostname box: nodename nor servname provided\n")).toBe("SSH: box is not reachable: ssh: Could not resolve hostname box: nodename nor servname provided.");
      expect(e("ssh: connect to host box port 22: Connection refused")).toContain("Connection refused");
      expect(e("")).toBe("SSH: box is not reachable: ssh failed.");
      expect(e("", null)).toBe("SSH: box did not answer in time.");
      expect(e("Permission denied", 1)).toBeUndefined();
    }
  });
});

describe("prepareSshSide", () => {
  const probeOut = (arch: string, libc = "glibc", os?: string) => ["arch=" + arch, "libc=" + libc, "glibc=2.36", "cxxrt=1", ...(os ? ["os=" + os] : [])].map((l) => `CLAUDE_UI_CHECK ${l}`).join("\n");
  const pkg = () => {
    const d = dir("pkg-");
    mkdirSync(join(d, "dist", "side"), { recursive: true });
    mkdirSync(join(d, "dist", "web"));
    writeFileSync(join(d, "dist", "cli.js"), "");
    writeFileSync(join(d, "dist", "web", "index.html"), "");
    writeFileSync(join(d, "dist", "side", "cli.js"), "side");
    writeFileSync(join(d, "dist", "side", "side.json"), JSON.stringify({ sdk: "0.3.1" }));
    return d;
  };
  const sha = (b: string) => createHash("sha256").update(b).digest("hex");
  const parts = () => [{ file: "node.tar.gz", label: "Node.js", url: "https://n/node", sha256: sha("node") }];
  const okFetch = (async () => new Response("node")) as unknown as typeof fetch;
  function run(o: { probe?: { code: number | null; stdout?: string; stderr?: string }; copy?: (n: number, dest: string) => { code: number; stdout?: string; stderr?: string }; setup?: "never" | "needed" | "force"; pinned?: boolean; bundleOnly?: boolean; installed?: "current" | "other"; arch?: string; libc?: string; os?: string; config?: string } = {}) {
    const calls: { cmd: string; args: string[]; script: string; stdin?: string }[] = [];
    let copies = 0;
    const exec: Exec = async (cmd, args, _t, stdin) => {
      const script = decode(args.at(-1)!);
      calls.push({ cmd, args, script, stdin });
      if (script.includes("uname -m")) return { code: 0, stdout: probeOut(o.arch ?? "x86_64", o.libc, o.os) + (o.installed ? `\nCLAUDE_UI_CHECK installed=${o.installed}` : ""), stderr: "", ...o.probe } as { code: number | null; stdout: string; stderr: string };
      const dest = /sh '([^']*)' '[^']*' '[^']*'$/.exec(args.at(-1)!)?.[1] ?? "";
      const r = o.copy?.(copies++, dest) ?? { code: 0, stdout: `${dest}/f\n` };
      return { stdout: "", stderr: "", ...r };
    };
    const phases: string[] = [];
    const cacheRoot = join(dir("home-"), "claude-ui", "side");
    const installs: unknown[] = [];
    const npm: Runner = async (_c, args) => {
      writeFileSync(join(args[args.indexOf("--pack-destination") + 1]!, "claude-code-ui-1.0.0.tgz"), "tgz");
      return { code: 0, output: "" };
    };
    const result = prepareSshSide({ alias: "box", pkgDir: pkg(), key: "1.0.0-1", cacheDir: join(dir("pack-"), "side-pack"), npm, exec, config: o.config, setup: o.setup, pinned: o.pinned, bundleOnly: o.bundleOnly, onPhase: (p) => phases.push(p), onInstall: (i) => installs.push(i), bundle: { cacheRoot, version: "1.0.0", fetch: okFetch, parts } });
    return { calls, phases, installs, result };
  }

  it("probes over ssh, then streams the assembled tar as stdin of ssh, with the phases; with a config file every ssh run passes -F before --; a /tmp that fails moves on to /dev/shm", async () => {
    {
      const r = run();
      const out = await r.result;
      expect(out.path).toBe("/tmp/f");
      expect(out.bundle?.target).toBe("linux-x64");
      expect(r.phases).toEqual(["downloading", "packing", "copying"]);
      expect(r.calls.every((c) => c.cmd === "ssh" && c.args.includes("BatchMode=yes"))).toBe(true);
      expect(r.calls[0]!.script).toContain("uname -m");
      expect(r.calls[0]!.stdin).toBeUndefined();
      expect(r.calls[1]!.stdin).toMatch(/bundle-.*\.tar$/);
      expect(r.calls[1]!.script).toContain("cat >");
    }
    {
      const r = run({ config: "/s/cfg" });
      await r.result;
      expect(r.calls.length).toBeGreaterThan(1);
      for (const c of r.calls) expect(c.args.slice(c.args.indexOf("-F"), c.args.indexOf("--"))).toEqual(["-F", "/s/cfg"]);
    }
    {
      const r = run({ copy: (n, d) => (n === 0 ? { code: 1, stderr: "Read-only file system" } : { code: 0, stdout: `${d}/x.tar\n` }) });
      expect((await r.result).path).toBe("/dev/shm/x.tar");
    }
  });
  it("auth failure at the probe rejects with the next step; a Windows host is refused", async () => {
    {
      const r = run({ probe: { code: 255, stdout: "", stderr: "box: Permission denied (publickey)." } });
      await expect(r.result).rejects.toThrow("Run `ssh box` once in a terminal");
      expect(r.calls).toHaveLength(1);
    }
    {
      await expect(run({ probe: { code: 0, stdout: "CLAUDE_UI_CHECK os=MINGW64_NT-10.0" } }).result).rejects.toThrow("Windows SSH hosts are not supported yet");
      await expect(run({ probe: { code: 1, stdout: "", stderr: "'sh' is not recognized as an internal or external command," } }).result).rejects.toThrow("Windows SSH hosts are not supported yet");
      await expect(run({ probe: { code: 1, stdout: "", stderr: "sh : The term 'sh' is not recognized as the name of a cmdlet" } }).result).rejects.toThrow("Windows SSH hosts are not supported yet");
      expect(isWindowsHost({ stdout: "CLAUDE_UI_CHECK os=Linux", stderr: "" })).toBe(false);
    }
  });
  it("a host the bundle does not cover (musl) gets the npm tarball over ssh stdin, with the reason; another arch, a host without a known libc and a BSD install with npm too", async () => {
    {
      const r = run({ libc: "musl" });
      const out = await r.result;
      expect(out.path).toBe("/tmp/f");
      expect(out.bundle).toBeUndefined();
      expect(r.installs).toEqual([{ fallback: expect.stringContaining("the host uses musl") }]);
      expect(r.phases).toEqual(["packing", "copying"]);
      expect(r.calls[1]!.stdin).toMatch(/\.tgz$/);
      expect(r.calls[1]!.script).toContain("cat >");
    }
    {
      expect((await run({ arch: "riscv64" }).result).bundle).toBeUndefined();
      expect((await run({ arch: "arm64", libc: "unknown" }).result).bundle).toBeUndefined();
      const bsd = run({ arch: "amd64", libc: "unknown", os: "FreeBSD" });
      expect((await bsd.result).bundle).toBeUndefined();
      expect(bsd.installs).toEqual([{ fallback: "the host runs FreeBSD; the bundle covers Linux and macOS only" }]);
    }
  });
  it("a macOS host gets the darwin bundle over ssh stdin, no npm; a macOS host with a usable Node.js gets the darwin bundle without Node.js, the pinned retry carries it", async () => {
    {
      const r = run({ arch: "arm64", libc: "unknown", os: "Darwin" });
      const out = await r.result;
      expect(out.bundle).toMatchObject({ target: "darwin-arm64", claudePackage: "claude-agent-sdk-darwin-arm64" });
      expect(r.installs).toEqual([{ bundle: true }]);
      expect(r.calls[1]!.stdin).toMatch(/bundle-.*\.tar$/);
    }
    {
      const os = "Darwin\nCLAUDE_UI_CHECK foundnode=1";
      expect((await run({ arch: "arm64", libc: "unknown", os }).result).bundle).toEqual({ target: "darwin-arm64", claudePackage: "claude-agent-sdk-darwin-arm64" });
      expect((await run({ arch: "arm64", libc: "unknown", os, pinned: true }).result).bundle).toEqual({ target: "darwin-arm64", nodeDir: expect.stringMatching(/^node-v[\d.]+-darwin-arm64$/), claudePackage: "claude-agent-sdk-darwin-arm64" });
    }
  });
  it("an automatic update (bundleOnly) never uses npm; this build already installed: nothing is packed or sent; setup never runs nothing over ssh", async () => {
    {
      const r = run({ libc: "musl", bundleOnly: true });
      expect(await r.result).toEqual({ path: "", never: true });
      expect(r.calls).toHaveLength(1);
    }
    {
      const same = run({ installed: "current" });
      expect(await same.result).toEqual({ path: "", never: true });
      expect(same.calls).toHaveLength(1);
      expect(same.phases).toEqual([]);
      expect((await run({ installed: "current", setup: "force" }).result).path).toBe("/tmp/f");
      expect((await run({ installed: "current", pinned: true }).result).path).toBe("/tmp/f");
      expect((await run({ installed: "other" }).result).path).toBe("/tmp/f");
    }
    {
      const r = run({ setup: "never" });
      expect(await r.result).toEqual({ path: "" });
      expect(r.calls).toEqual([]);
    }
  });
});

describe("checkSshSide", () => {
  const check = (r: { code: number | null; stdout?: string; stderr?: string }) => checkSshSide({ alias: "box", pkgDir: dir("pkg-"), key: "k", exec: async () => ({ stdout: "", stderr: "", ...r }) as { code: number | null; stdout: string; stderr: string } });
  it("checkSshSide: ssh failures are blocked as unreachable; the check passes -F too; a running compatible Hub is installed; an answer that is no check output is check_failed", async () => {
    {
      const c = await check({ code: 255, stderr: "Host key verification failed." });
      expect(c).toMatchObject({ verdict: "blocked", reason: "unreachable" });
      expect(c.message).toContain("Run `ssh box` once in a terminal");
    }
    {
      let args: string[] = [];
      await checkSshSide({ alias: "box", config: "/s/cfg", pkgDir: dir("pkg-"), key: "k", exec: async (_c, a) => ((args = a), { code: 255, stdout: "", stderr: "x" }) });
      expect(args.slice(args.indexOf("-F"), args.indexOf("--"))).toEqual(["-F", "/s/cfg"]);
    }
    {
      const hub = Buffer.from(JSON.stringify({ port: 1, pid: 2, version: "1.2.1", startedAt: "x", attach: "/s", schema: [1, 1], exec: ["/n", "/c.js"] })).toString("base64");
      const c = await check({ code: 0, stdout: `CLAUDE_UI_CHECK installed=none\nCLAUDE_UI_CHECK os=Linux\nCLAUDE_UI_CHECK hub=${hub}\n` });
      expect(c).toMatchObject({ verdict: "installed", facts: { hub: { version: "1.2.1" } } });
    }
    {
      expect(await check({ code: 0, stdout: "hello" })).toMatchObject({ verdict: "blocked", reason: "check_failed" });
    }
  });
});

describe("prepareSshSide: ssh failing during the copy", () => {
  it("is reported as the ssh message, not retried as no writable path", async () => {
    const d = dir("pkg-");
    mkdirSync(join(d, "dist", "side"), { recursive: true });
    mkdirSync(join(d, "dist", "web"));
    for (const [f, c] of [["cli.js", ""], ["web/index.html", ""], ["side/cli.js", "side"], ["side/side.json", '{"sdk":"0.3.1"}']] as const) writeFileSync(join(d, "dist", f), c);
    let copies = 0;
    const exec: Exec = async (_c, args) => {
      const script = decode(args.at(-1)!);
      if (script.includes("uname -m")) return { code: 0, stdout: ["arch=x86_64", "libc=glibc", "glibc=2.36", "cxxrt=1"].map((l) => `CLAUDE_UI_CHECK ${l}`).join("\n"), stderr: "" };
      copies++;
      return { code: 255, stdout: "", stderr: "Connection reset by peer" };
    };
    const sha = createHash("sha256").update("node").digest("hex");
    await expect(prepareSshSide({ alias: "box", pkgDir: d, key: "k", cacheDir: join(dir("p-"), "pack"), exec, bundle: { cacheRoot: join(dir("h-"), "claude-ui", "side"), version: "1.0.0", fetch: (async () => new Response("node")) as unknown as typeof fetch, parts: () => [{ file: "node.tar.gz", label: "Node.js", url: "https://n/node", sha256: sha }] } })).rejects.toThrow("is not reachable: Connection reset by peer");
    expect(copies).toBe(1);
  });
});

describe("the side's version check", () => {
  it.skipIf(process.platform === "win32")("accepts a release number and the `dev` of a source checkout, nothing else", async () => {
    const { VER_FN } = await import("../src/side-bundle.ts");
    const { execFileSync } = await import("node:child_process");
    const ok = (out: string) => { try { execFileSync("sh", ["-c", `${VER_FN}\nv() { echo "$OUT"; }\nver v x`], { stdio: "ignore", env: { OUT: out } }); return true; } catch { return false; } };
    expect([ok("1.2.3"), ok("dev"), ok("error"), ok("")]).toEqual([true, true, false, false]);
  });
});

describe("Include", () => {
  const tree = () => {
    const home = dir("home-");
    const ssh = join(home, ".ssh");
    mkdirSync(join(ssh, "conf.d"), { recursive: true });
    const w = (f: string, t: string) => writeFileSync(join(ssh, f), t);
    return { home, ssh, w, cfg: join(ssh, "config") };
  };
  it("follows relative globs in order, wildcards skipped, the first alias wins, a missing include is ignored", () => {
    const t = tree();
    t.w("config", "Include conf.d/*.conf missing/*.conf\nHost main *.corp !x\nHost a");
    t.w("conf.d/a.conf", "Host a *.x ?y\n");
    t.w("conf.d/b.conf", "Host main b !neg\n");
    t.w("conf.d/skip.txt", "Host skipped\n");
    expect(listSshHosts(t.cfg, {}, t.home)).toEqual(["a", "main", "b"]);
  });
  it("follows ~ and absolute paths, nested includes, and stops on a cycle", () => {
    const t = tree();
    const other = join(dir("abs-"), "extra");
    writeFileSync(other, "Host abs\n");
    t.w("config", `Include ~/.ssh/more "${other}"\nHost top`);
    t.w("more", "Host mid\nInclude config conf.d/n\n");
    t.w("conf.d/n", "Host nested\n");
    expect(listSshHosts(t.cfg, {}, t.home)).toEqual(["mid", "nested", "abs", "top"]);
  });
  it("a custom config file resolves relative includes against its own folder", () => {
    const d = dir("cfg-");
    writeFileSync(join(d, "inc"), "Host inc\n");
    writeFileSync(join(d, "c"), "Include inc\n");
    expect(listSshHosts(join(d, "c"))).toEqual(["inc"]);
  });
  it("hand edits show on the next read", () => {
    const t = tree();
    t.w("config", "Host one\n");
    expect(listSshHosts(t.cfg, {}, t.home)).toEqual(["one"]);
    t.w("config", "Host one two\n");
    expect(listSshHosts(t.cfg, {}, t.home)).toEqual(["one", "two"]);
  });
  it("includeFiles: * and ? match within a segment, dot files only by a dot pattern", () => {
    const t = tree();
    for (const f of ["a1.conf", "a2.conf", "b.conf", ".hid.conf"]) t.w(`conf.d/${f}`, "");
    const names = (p: string) => includeFiles(p, t.ssh, t.home).map((f) => f.slice(t.ssh.length + 1).replaceAll("\\", "/"));
    expect(names("conf.d/a?.conf")).toEqual(["conf.d/a1.conf", "conf.d/a2.conf"]);
    expect(names("conf.d/*.conf")).toEqual(["conf.d/a1.conf", "conf.d/a2.conf", "conf.d/b.conf"]);
    expect(names("conf.d/.*.conf")).toEqual(["conf.d/.hid.conf"]);
    expect(names("*/b.conf")).toEqual(["conf.d/b.conf"]);
  });
});

describe("parseSshCommand", () => {
  it("reads user@host with -p, -i, -J and -l, with or without the leading ssh and attached values", () => {
    expect(parseSshCommand("ssh dev@example.com -p 2222 -i ~/.ssh/key -J jump@bastion:22")).toEqual({ host: "example.com", user: "dev", port: 2222, identity: "~/.ssh/key", jump: "jump@bastion:22" });
    expect(parseSshCommand("example.com")).toEqual({ host: "example.com" });
    expect(parseSshCommand("-p2200 -l bob -Jj ssh-host")).toEqual({ host: "ssh-host", user: "bob", port: 2200, jump: "j" });
    expect(parseSshCommand('ssh -i "/Users/a b/key" box')).toMatchObject({ identity: "/Users/a b/key" });
    expect(parseSshCommand("ssh a@b@host")).toMatchObject({ user: "a@b", host: "host" });
  });
  it("refuses what it cannot write safely, with the reason", () => {
    expect(() => parseSshCommand("ssh")).toThrow("No host found");
    expect(() => parseSshCommand("ssh -p")).toThrow("needs a value");
    expect(() => parseSshCommand("ssh -p abc host")).toThrow('"abc" is not a port');
    expect(() => parseSshCommand("ssh -p 70000 host")).toThrow("not a port");
    expect(() => parseSshCommand("ssh -X host")).toThrow("-X is not supported");
    expect(() => parseSshCommand("ssh host ls -la")).toThrow('Unexpected "ls"');
    expect(() => parseSshCommand("ssh -oProxyCommand=x host")).toThrow("-o is not supported");
    expect(() => parseSshCommand("ssh bad/host")).toThrow("not a valid host name");
    expect(() => parseSshCommand("ssh -J -oX host")).toThrow("characters that are not allowed");
    expect(() => parseSshCommand('ssh -i "k\nProxyCommand x" host')).toThrow("not allowed");
    expect(() => parseSshCommand("ssh o'b@example.com")).toThrow("not allowed");
    expect(() => parseSshCommand("ssh a%r@example.com")).toThrow("not allowed");
    expect(() => parseSshCommand("ssh -i ${HOME}/k example.com")).toThrow("not allowed");
    expect(() => parseSshCommand("ssh fe80::1%en0")).toThrow("not a valid host");
    expect(() => parseSshCommand('ssh -i "/home/o\'b/key" example.com')).toThrow("not allowed");
    expect(() => parseSshCommand("ssh -J a\\b host")).toThrow("not allowed");
  });
});

describe("addSshHost", () => {
  const files = () => {
    const home = dir("home-");
    return { home, cfg: join(home, ".ssh", "config") };
  };
  it("creates ~/.ssh/config with safe permissions and writes the Host block; the host is listed at once", () => {
    const { home, cfg } = files();
    expect(addSshHost({ command: "ssh dev@example.com -p 2222 -i ~/.ssh/key -J jump", home })).toBe("example.com");
    expect(readFileSync(cfg, "utf8")).toBe("# Added by Claude UI\nHost example.com\n  HostName example.com\n  User dev\n  Port 2222\n  IdentityFile ~/.ssh/key\n  ProxyJump jump\n");
    if (process.platform !== "win32") expect([statSync(cfg).mode & 0o777, statSync(join(home, ".ssh")).mode & 0o777]).toEqual([0o600, 0o700]);
    expect(listSshHosts(undefined, {}, home)).toEqual(["example.com"]);
  });
  it("a given alias is used; the file is appended to, not rewritten, and keeps its mode", () => {
    const { home, cfg } = files();
    addSshHost({ command: "ssh a.example.com", alias: "first", home });
    writeFileSync(cfg, "Host old\n  HostName x", { mode: 0o644 });
    addSshHost({ command: "ssh b.example.com -i '/p q/key'", alias: " second ", home });
    expect(readFileSync(cfg, "utf8")).toBe('Host old\n  HostName x\n\n# Added by Claude UI\nHost second\n  HostName b.example.com\n  IdentityFile "/p q/key"\n');
    expect(listSshHosts(undefined, {}, home)).toEqual(["old", "second"]);
  });
  it("refuses an alias that exists, also one of an included file, and writes nothing", () => {
    const { home, cfg } = files();
    mkdirSync(join(home, ".ssh"), { recursive: true });
    writeFileSync(join(home, ".ssh", "extra"), "Host inc\n");
    writeFileSync(cfg, "Include extra\nHost box\n");
    const before = readFileSync(cfg, "utf8");
    expect(() => addSshHost({ command: "ssh box", home })).toThrow('The host "box" already exists in the ssh config');
    expect(() => addSshHost({ command: "ssh other.example.com", alias: "inc", home })).toThrow('"inc" already exists');
    expect(readFileSync(cfg, "utf8")).toBe(before);
  });
  it("refuses a bad command or alias and creates no file", () => {
    const { home, cfg } = files();
    expect(() => addSshHost({ command: "ssh -X host", home })).toThrow("not supported");
    expect(() => addSshHost({ command: "ssh host", alias: "a b", home })).toThrow("cannot be a host alias");
    expect(() => addSshHost({ command: "ssh host", alias: "*", home })).toThrow("cannot be a host alias");
    expect(() => addSshHost({ command: "ssh host", alias: "a;b", home })).toThrow("cannot be a host alias");
    expect(() => addSshHost({ command: "ssh host", alias: "-oX", home })).toThrow("cannot be a host alias");
    expect(existsSync(cfg)).toBe(false);
  });
  it("a custom config path (CLAUDE_UI_SSH_CONFIG) is the file written", () => {
    const f = join(dir("c-"), "sub", "cfg");
    addSshHost({ command: "ssh h.example.com", config: f });
    expect(listSshHosts(f)).toEqual(["h.example.com"]);
  });
});

describe("checkSshSide: hosts the bundle does not cover", () => {
  const out = (o: Record<string, string>) => Object.entries({ node: "24.1.0", foundnode: "1", make: "1", python3: "1", cxx: "1", writable: "/tmp,$HOME", arch: "arm64", libc: "unknown", cxxrt: "0", tar: "1", gzip: "1", git: "1", npm: "1", bundled: "0", installed: "none", os: "Darwin", ...o }).map(([k, v]) => `CLAUDE_UI_CHECK ${k}=${v}`).join("\n");
  const pkg = () => {
    const d = dir("pkg-");
    mkdirSync(join(d, "dist", "web"), { recursive: true });
    mkdirSync(join(d, "dist", "side"));
    for (const [f, c] of [["cli.js", ""], ["web/index.html", ""], ["side/cli.js", "x"], ["side/side.json", '{"sdk":"0.3.1"}']] as const) writeFileSync(join(d, "dist", f), c);
    return d;
  };
  const check = (o: Record<string, string>, raw?: { code: number; stdout: string; stderr: string }) => checkSshSide({ alias: "box", pkgDir: pkg(), key: "k", exec: async () => raw ?? { code: 0, stdout: out(o), stderr: "" } });
  it("macOS: install with the bundle; BSD with Node.js and npm: install with npm; Windows is blocked, no Node.js, no npm and no writable folder each name what is missing", async () => {
    {
      const c = await check({ npm: "0", make: "0", cxx: "0" });
      expect(c).toMatchObject({ verdict: "install", facts: { install: { method: "bundle" }, target: { arch: "arm64", os: "Darwin" } } });
    }
    {
      const c = await check({ os: "FreeBSD", arch: "amd64" });
      expect(c).toMatchObject({ verdict: "install", facts: { install: { method: "npm", reason: "the host runs FreeBSD; the bundle covers Linux and macOS only" }, nodeOk: true } });
    }
    {
      expect(await check({ os: "MINGW64_NT" })).toMatchObject({ verdict: "blocked", reason: "windows_host", message: "SSH: box: Windows SSH hosts are not supported yet." });
      expect(await check({}, { code: 1, stdout: "", stderr: "'sh' is not recognized as an internal or external command" })).toMatchObject({ reason: "windows_host" });
      // The npm path (a BSD host): its own Node.js and npm are needed. A macOS host gets the bundle, which needs neither.
      expect(await check({ os: "FreeBSD", node: "none", foundnode: "0" })).toMatchObject({ reason: "node_missing", message: expect.stringContaining("Node.js is not installed") });
      expect(await check({ os: "FreeBSD", npm: "0" })).toMatchObject({ reason: "npm_missing", message: expect.stringContaining("npm is not installed on SSH: box") });
      expect(await check({ node: "none", foundnode: "0", npm: "0" })).toMatchObject({ verdict: "install", facts: { install: { method: "bundle" } } });
      expect(await check({ writable: "/tmp" })).toMatchObject({ reason: "no_writable_path" });
      expect(await check({ writable: "" })).toMatchObject({ reason: "no_writable_path", message: expect.stringContaining("no writable home folder") });
    }
  });
  it("a macOS Node.js is usable (the posix rule): the check script asks for it", () => {
    expect(checkScript("k", "ssh")).toContain('usable_node "$na" posix &&');
    expect(checkScript("k", "docker")).not.toContain('"$na" posix');
    expect(checkScript("k", "ssh")).toContain("claude-agent-sdk-*-*");
    expect(checkScript("k", "ssh").trimEnd().endsWith('emit os "$(uname -s 2>/dev/null)"')).toBe(true);
  });
});

describe("setup script of a host", () => {
  it("npm install: the host's own Node.js (macOS and BSD allowed), npm and a writable home checked first, any platform's SDK binary", () => {
    const s = setupScript("/tmp/x.tgz", "1.0-abc", "ssh", "needed");
    expect(s).toContain('usable_node "" posix ||');
    expect(s).toContain("command -v npm >/dev/null 2>&1 || say npm_missing");
    expect(s).toContain('mkdir -p "$root" 2>/dev/null && [ -w "$root" ] || say home_not_writable');
    expect(s).toContain("claude-agent-sdk-*-*");
    expect(s).toContain(SWEEP_LINE); // the build of a running Side Daemon (.live) stays
  });
  it("bundle install checks the home folder too; never reads only; Docker and WSL scripts are unchanged", () => {
    const b = { target: "linux-x64" as const, claudePackage: "claude-agent-sdk-linux-x64" };
    expect(setupScript("/tmp/x.tar", "k", "ssh", "needed", b)).toContain("say home_not_writable");
    expect(setupScript("", "k", "ssh", "never")).not.toContain("home_not_writable");
    for (const k of ["docker", "wsl"] as const) {
      const s = setupScript("/tmp/x.tgz", "k", k, "needed");
      expect(s).not.toContain("npm_missing");
      expect(s).not.toContain('usable_node "" posix');
      expect(s).not.toContain("home_not_writable");
    }
  });
  it("darwin bundle install: a macOS Node.js counts (posix, its arch), the SDK binary is the darwin one", () => {
    const found = setupScript("/tmp/x.tar", "k", "ssh", "needed", { target: "darwin-arm64", claudePackage: "claude-agent-sdk-darwin-arm64" });
    expect(found).toContain("usable_node 'arm64' posix");
    expect(found).toContain("claude-agent-sdk-darwin-*");
    expect(found).not.toContain("claude-agent-sdk-linux-*");
    const pinned = setupScript("/tmp/x.tar", "k", "ssh", "needed", { target: "darwin-x64", nodeDir: "node-v24.22.1-darwin-x64", claudePackage: "claude-agent-sdk-darwin-x64" });
    expect(pinned).toContain("nd='node-v24.22.1-darwin-x64'");
    expect(pinned).not.toContain("usable_node '");
    // Linux bundles keep the Linux rule (no posix).
    expect(setupScript("/tmp/x.tar", "k", "ssh", "needed", { target: "linux-x64", claudePackage: "claude-agent-sdk-linux-x64" })).toContain("usable_node 'x64'\n");
  });
  it("messages name what is missing on the host", () => {
    expect(setupMessage("node_missing", "", "SSH: box", "host")).toBe(`Node.js ${NODE_MIN} or newer is not installed on SSH: box. Install it there (e.g. nvm install ${NODE_MIN_MAJOR}), then retry.`);
    expect(setupMessage("npm_missing", "", "SSH: box", "host")).toContain("npm is not installed on SSH: box");
    expect(setupMessage("home_not_writable", "", "SSH: box", "host")).toContain("no writable home folder");
    expect(setupMessage("unpack_tools_missing", "", "SSH: box", "host")).toContain("on the host");
  });
});

describe.skipIf(process.platform === "win32")("remote install root: sweep and run tail", () => {
  const sh = (script: string, env: Record<string, string> = {}) => {
    try {
      return { out: execFileSync("sh", ["-c", script], { env: { PATH: process.env.PATH!, ...env }, encoding: "utf8" }), code: 0 };
    } catch (e) {
      return { out: String((e as { stdout?: string }).stdout ?? ""), code: (e as { status: number }).status };
    }
  };
  it("the install sweep keeps the build a running Side Daemon uses, and never leaves the install root", () => {
    const home = dir("sweep-");
    const root = join(home, ".local/share/claude-ui/side");
    // The remote's own Hub: its config folder (versions/) and a sibling of the install root.
    const hub = [join(home, ".config/claude-ui/versions/1.0.0"), join(home, ".local/share/claude-ui/versions/1.0.0")];
    for (const d of [...["a", "b", "cur", ".new-1", ".old-2", ".data"].map((n) => join(root, n)), ...hub]) mkdirSync(d, { recursive: true });
    writeFileSync(join(root, ".live"), join(root, "b"));
    writeFileSync(join(root, ".side.sock"), "");
    sh(`root=${JSON.stringify(root)}; dir="$root/cur"; ${SWEEP_LINE}`);
    expect(["a", "b", "cur", ".new-1", ".old-2", ".data"].map((n) => existsSync(join(root, n)))).toEqual([false, true, true, false, false, true]);
    expect(existsSync(join(root, ".side.sock"))).toBe(true);
    expect(hub.map(existsSync)).toEqual([true, true]); // the remote Hub's install and versions/ stay
  });
  it("a reattach bridges from the build named by .live (a newer Hub, an older Daemon); without .live it says no_daemon at once", () => {
    const home = dir("attach-");
    const script = setupScript("", "hub-key", "ssh", "never", undefined, attachArgs(true));
    expect(sh(script, { HOME: home })).toEqual({ out: "CLAUDE_UI_SETUP no_daemon\n", code: 3 });
    const root = join(home, ".local/share/claude-ui/side");
    const live = join(root, "old-key");
    mkdirSync(join(live, "node/bin"), { recursive: true });
    mkdirSync(join(live, "node_modules/claude-code-ui/dist"), { recursive: true });
    mkdirSync(join(live, "node_modules/@anthropic-ai/claude-agent-sdk-linux-x64"), { recursive: true });
    writeFileSync(join(live, "node_modules/claude-code-ui/dist/cli.js"), "");
    writeFileSync(join(live, "node/bin/node"), '#!/bin/sh\necho "NODE $*"\n', { mode: 0o755 });
    writeFileSync(join(root, ".live"), live);
    const r = sh(script, { HOME: home });
    expect(r.out).toContain(`NODE ${live}/node_modules/claude-code-ui/dist/cli.js side --attach\n`);
    expect(existsSync(join(root, "hub-key"))).toBe(false); // this Hub's own build folder is not needed
  });
  it("a launch ends in `side --attach --start`, a reattach in `side --attach`", () => {
    expect(setupScript("", "k", "ssh", "never", undefined, attachArgs(false))).toContain('"$cli" side --attach --start');
    expect(setupScript("", "k", "ssh", "never", undefined, attachArgs(true))).toMatch(/"\$cli" side --attach$/);
  });
});

describe("ssh-sides", () => {
/** A side process that answers `ready` at once, or exits with `code` after writing `stderr`. */
function proc(o: { ready?: boolean; code?: number; stderr?: string } = {}): SideProcess {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const exit = new EventEmitter();
  setTimeout(() => {
    if (o.ready !== false) stdout.write('{"ready":true,"schema":[1,1],"version":"1.0.0"}\n');
    else (stderr.write(o.stderr ?? ""), setTimeout(() => exit.emit("exit", o.code ?? 255), 5));
  }, 5);
  return { stdin: new PassThrough(), stdout, stderr, kill: () => exit.emit("exit", 0), on: (e, l) => exit.on(e, l) };
}

function registry(spawn: () => SideProcess, saved: SavedSide[] = []) {
  const saves: SavedSide[][] = [];
  const sides = createSides({ targets: [sideTarget("ssh", "box"), wslSide("Ubuntu")], spawn, save: (x) => saves.push(x), saved, exitMessage: (id, code, err) => (id === "ssh:box" ? sshError("box", { code, stderr: err }) : undefined) });
  return { sides, saves };
}
const row = (s: ReturnType<typeof createSides>, id: string) => s.list().find((x) => x.id === id)!;

describe("SSH Side in the registry", () => {
  it("is listed off as SSH: <alias>; once ready it is not saved: Start with Claude UI is off by default", async () => {
    const { sides, saves } = registry(() => proc());
    expect(row(sides, "ssh:box")).toEqual({ id: "ssh:box", label: "SSH: box", state: "off" });
    await sides.start("ssh:box");
    expect(row(sides, "ssh:box")).toMatchObject({ state: "ready" });
    expect(row(sides, "ssh:box").autoStart).toBeUndefined();
    expect(saves).toEqual([]);
    sides.close();
  });

  it("Start with Claude UI on: saved, and the next Hub start connects and starts a Daemon by itself; off again forgets it", async () => {
    const { sides, saves } = registry(() => proc());
    expect(sides.prefs("ssh:box", { start: true })).toBe(true);
    expect(saves.at(-1)).toEqual([{ id: "ssh:box" }]);
    sides.close();
    const next = registry(() => proc(), [{ id: "ssh:box" }]);
    await vi_waitFor(() => row(next.sides, "ssh:box").state === "ready");
    expect(row(next.sides, "ssh:box").autoStart).toBe(true);
    next.sides.prefs("ssh:box", { start: false });
    expect(next.saves.at(-1)).toEqual([]);
    next.sides.close();
  });

  it("ssh ending with 255 before ready ends in error with the next step; host key and unreachable too", async () => {
    for (const [stderr, text] of [["box: Permission denied (publickey).", "Run `ssh box` once in a terminal"], ["Host key verification failed.", "Run `ssh box` once in a terminal"], ["ssh: connect to host box port 22: Connection refused", "is not reachable"]] as const) {
      const { sides } = registry(() => proc({ ready: false, stderr }));
      await expect(sides.start("ssh:box")).rejects.toThrow(text);
      expect(row(sides, "ssh:box")).toMatchObject({ state: "error" });
      expect(row(sides, "ssh:box").message).toContain(text);
      sides.close();
    }
  });
});

describe("SSH Side: Add SSH host and updates", () => {
  it("a host added shows up in the list at once, as SSH: <alias>; an alias that exists is refused", async () => {
    const hosts: string[] = [];
    const sides = createSides({
      targets: [],
      spawn: () => proc(),
      discover: async () => hosts.map((h) => sideTarget("ssh", h)),
      discoverMs: 0,
      addSshHost: (command, alias) => {
        const a = alias ?? command.split(" ").at(-1)!;
        if (hosts.includes(a)) throw new Error(`The host "${a}" already exists in the ssh config.`);
        hosts.push(a);
        return a;
      },
    });
    expect(await sides.addSshHost("ssh box")).toBe("ssh:box");
    expect(sides.list().map((x) => x.label)).toContain("SSH: box");
    await expect(sides.addSshHost("ssh box")).rejects.toThrow("already exists");
    sides.close();
  });
  it("without ssh on the machine there is no Add SSH host", async () => {
    const sides = createSides({ targets: [], spawn: () => proc() });
    await expect(sides.addSshHost("ssh box")).rejects.toThrow("ssh is not available");
    sides.close();
  });
});

async function vi_waitFor(cond: () => boolean) {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(cond()).toBe(true);
}
});

describe("ssh-reattach", () => {
const MIN = 60_000;
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

/** A store for `side-attached.json`. */
const store = (ids?: string[]) => {
  const st = { ids, writes: 0 };
  return { st, attached: { read: () => st.ids, write: (x: string[]) => ((st.ids = x), st.writes++) } };
};
const row = (h: ReturnType<typeof hub>) => h.sides.list().find((s) => s.id === "ssh:box")!;

describe("Hub restart", () => {
  it("while a turn runs: the new Hub attaches at start and its connection reaches the same Daemon", async () => {
    const { d, st } = daemon();
    const s = store();
    const a = hub(d, { attached: s.attached });
    await a.sides.start("ssh:box");
    await vi.advanceTimersByTimeAsync(5);
    st.busy = true;
    expect(s.st.ids).toEqual(["ssh:box"]);
    a.sides.close(); // the Hub stops: it stays in the attached set
    expect(s.st.ids).toEqual(["ssh:box"]);
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(st.exited).toBe(0);
    const b = hub(d, { attached: s.attached });
    await vi.advanceTimersByTimeAsync(50);
    expect(b.spawned).toEqual([expect.objectContaining({ attach: true, setup: "never" })]);
    expect(row(b).state).toBe("ready");
    b.sides.open("ssh:box", () => {});
    await vi.advanceTimersByTimeAsync(5);
    expect(st.opened).toBe(1);
    b.sides.close();
    d.close();
  });

  it("a host not attached at shutdown is not contacted at Hub start, also when saved with Start with Claude UI off elsewhere", async () => {
    const { d } = daemon();
    const h = hub(d, { attached: store([]).attached });
    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(h.spawned).toEqual([]);
    expect(row(h).state).toBe("off");
    h.sides.close();
    d.close();
  });

  it("Start with Claude UI on (saved): the Hub connects at start and starts a Daemon when none runs (launch, not attach-only)", async () => {
    const { d } = daemon({ build: safeKey("k") });
    const h = hub(d, { attached: store([]).attached, saved: [{ id: "ssh:box", key: "k" }], key: () => "k" });
    await vi.advanceTimersByTimeAsync(50);
    expect(h.spawned).toEqual([expect.objectContaining({ setup: "never" })]);
    expect(h.spawned[0]!.attach).toBeUndefined();
    expect(row(h).state).toBe("ready");
    h.sides.close();
    d.close();
  });

  it("an attached host whose Daemon exited stays off and is forgotten", async () => {
    const { d } = daemon();
    const s = store(["ssh:box"]);
    const h = hub(d, { attached: s.attached, next: noDaemon } as never);
    await vi.advanceTimersByTimeAsync(50);
    expect(row(h)).toMatchObject({ state: "off", message: expect.stringContaining("Open it again") });
    expect(s.st.ids).toEqual([]);
    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(h.spawned.length).toBe(1);
    h.sides.close();
    d.close();
  });

  it("an unreachable host at start stays attached: the next Hub start tries it again", async () => {
    const { d } = daemon();
    const s = store(["ssh:box"]);
    const h = hub(d, { attached: s.attached, next: () => Promise.reject(new Error("ssh: Connection refused")) as never } as never);
    await vi.advanceTimersByTimeAsync(50);
    expect(row(h).state).toBe("error");
    expect(s.st.ids).toEqual(["ssh:box"]);
    h.sides.close();
    d.close();
  });

  it("a missing store (first run after the upgrade) is seeded with the saved SSH Sides", async () => {
    const { d } = daemon({ build: safeKey("k") });
    const h = hub(d, { attached: store(undefined).attached, saved: [{ id: "ssh:box", key: "k" }], key: () => "k" });
    await vi.advanceTimersByTimeAsync(50);
    expect(row(h).state).toBe("ready");
    h.sides.close();
    d.close();
  });
});

describe("two Hubs", () => {
  it("both attach to the same Hub there and both are ready; no takeover", async () => {
    const { d, st } = daemon();
    const a = hub(d);
    const b = hub(d);
    await a.sides.start("ssh:box");
    await b.sides.start("ssh:box");
    await vi.advanceTimersByTimeAsync(5);
    a.sides.open("ssh:box", () => {});
    b.sides.open("ssh:box", () => {});
    await vi.advanceTimersByTimeAsync(5);
    expect(row(a).state).toBe("ready");
    expect(row(b).state).toBe("ready");
    expect(st.opened).toBe(2);
    expect(st.exited).toBe(0);
    a.sides.close();
    b.sides.close();
    d.close();
  });
});

describe("update and mismatch", () => {
  /** A Hub of build "new"; `update` runs (`claude-ui update` there) are counted and exit 0. */
  function updHub(d: ReturnType<typeof daemon>["d"], extra: Partial<Parameters<typeof createSides>[0]> = {}) {
    const updates: number[] = [];
    const sides = createSides({
      targets: [sideTarget("ssh", "box")],
      spawn: (_id, o) => {
        if (o.run !== "update") return pipe(d);
        updates.push(1);
        const exit = new EventEmitter();
        setTimeout(() => exit.emit("exit", 0), 1);
        return { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => {}, on: (e, l) => exit.on(e, l) } as SideProcess;
      },
      key: () => "new",
      heartbeatMs: 1e9,
      attached: store(["ssh:box"]).attached,
      ...extra,
    });
    return { sides, updates, row: () => sides.list().find((s) => s.id === "ssh:box")! };
  }

  it("an attach-started Hub of an older build is updated; the row shows updatePending", async () => {
    const old = daemon({ build: "old", startedBy: "attach" });
    const h = updHub(old.d);
    await vi.advanceTimersByTimeAsync(50);
    expect(h.updates.length).toBe(1);
    expect(h.row().updatePending).toBe(true);
    h.sides.close();
    old.d.close();
  });

  it("a Hub the user started is never updated; neither the same build nor Update automatically off", async () => {
    const user = daemon({ build: "old" });
    const a = updHub(user.d);
    const same = daemon({ build: safeKey("new"), startedBy: "attach" });
    const b = updHub(same.d);
    const off = daemon({ build: "old", startedBy: "attach" });
    const c = updHub(off.d, { saved: [{ id: "ssh:box", key: "new", update: false }] });
    await vi.advanceTimersByTimeAsync(10 * MIN);
    for (const h of [a, b, c]) {
      expect(h.row().state).toBe("ready");
      expect(h.row().updatePending).toBeUndefined();
      expect(h.updates.length).toBe(0);
      h.sides.close();
    }
    user.d.close();
    same.d.close();
    off.d.close();
  });

  it("only an older Daemon is updated: an older Hub does not downgrade a newer Daemon", () => {
    expect(isNewerBuild("1.2.0-5", "1.1.0-9")).toBe(true);
    expect(isNewerBuild("1.2.0-9", "1.2.0-5")).toBe(true);
    expect(isNewerBuild("1.2.0-5", "1.2.0-5")).toBe(false);
    expect(isNewerBuild("1.1.0-9", "1.2.0-1")).toBe(false);
    expect(isNewerBuild("1.2.0-5", undefined)).toBe(true);
    expect(isNewerBuild("new", "old")).toBe(true);
  });
});
});

describe("ssh-survive-pipe", () => {
const MIN = 60_000;
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("attach server: the Grace period", () => {
  it("does not count while a Hub is attached or a turn runs; counts while a turn waits on a prompt; at expiry stops idle turns and exits", async () => {
    const { d, st } = daemon({ graceMs: 30 * MIN, startedBy: "attach" });
    const p = pipe(d, [1, 1]);
    await vi.advanceTimersByTimeAsync(2 * 60 * MIN);
    expect(st.exited).toBe(0); // attached: held at 0
    p.drop();
    st.busy = true; // a running turn pauses the count
    await vi.advanceTimersByTimeAsync(2 * 60 * MIN);
    expect(st.exited).toBe(0);
    st.busy = false; // the turn now waits on a prompt (idle) or ended
    await vi.advanceTimersByTimeAsync(29 * MIN);
    expect(st.exited).toBe(0);
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(st.stopped).toBe(1);
    expect(st.exited).toBe(1);
    d.close();
  });

  it("the Grace period restarts from full when a long unattended turn ends", async () => {
    const { d, st } = daemon({ graceMs: 30 * MIN, startedBy: "attach" });
    pipe(d, [1, 1]).drop();
    await vi.advanceTimersByTimeAsync(20 * MIN);
    st.busy = true; // a turn starts while unattended
    await vi.advanceTimersByTimeAsync(60 * MIN);
    st.busy = false; // it lands: not 10 min left but the full 30
    await vi.advanceTimersByTimeAsync(29 * MIN);
    expect(st.exited).toBe(0);
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(st.exited).toBe(1);
    d.close();
  });

  it("a Hub that attaches within the Grace period starts the count over", async () => {
    const { d, st } = daemon({ graceMs: 30 * MIN, startedBy: "attach" });
    pipe(d, [1, 1]).drop();
    await vi.advanceTimersByTimeAsync(29 * MIN);
    const p = pipe(d, [1, 1]);
    await vi.advanceTimersByTimeAsync(60 * MIN);
    p.drop();
    await vi.advanceTimersByTimeAsync(29 * MIN);
    expect(st.exited).toBe(0);
    d.close();
  });

  it("the Hub sets the Grace period on attach ({grace: ms})", async () => {
    const { d, st } = daemon({ graceMs: 30 * MIN, startedBy: "attach" });
    const p = pipe(d, [1, 1]);
    p.stdin.write('{"grace":120000}\n');
    await vi.advanceTimersByTimeAsync(10);
    p.drop();
    await vi.advanceTimersByTimeAsync(3 * MIN);
    expect(st.exited).toBe(1);
    d.close();
  });

  it("Grace counts only with no pipe, no browser, no turn; a Hub the user started never exits", async () => {
    const { d, st } = daemon({ graceMs: 10 * MIN, startedBy: "attach" });
    st.browsers = 1;
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(st.exited).toBe(0); // a browser holds it
    st.browsers = 0;
    await vi.advanceTimersByTimeAsync(11 * MIN);
    expect(st.exited).toBe(1);
    d.close();
    const user = daemon({ graceMs: MIN });
    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(user.st.exited).toBe(0);
    user.d.close();
  });

  it("two pipes attach at once: both get pushes and running; one dropping leaves the other", async () => {
    const { d, st } = daemon({ graceMs: MIN, startedBy: "attach" });
    const a = pipe(d, [1, 1]);
    const b = pipe(d, [1, 1]);
    await vi.advanceTimersByTimeAsync(10);
    d.push({ sessionId: "s", title: "t", body: "b" });
    d.running(true);
    for (const p of [a, b]) {
      const out = p.received.join("");
      expect(out).toContain('"push"');
      expect(out).toContain('{"running":true}');
    }
    a.drop();
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(st.exited).toBe(0); // b is still attached
    b.drop();
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(st.exited).toBe(1);
    d.close();
  });

  it("a hello with a schema range that does not overlap gets one ready frame, then the pipe ends", async () => {
    const { d } = daemon({ startedBy: "attach" });
    const p = pipe(d, [2, 2]);
    await vi.advanceTimersByTimeAsync(10);
    expect(p.received.join("").trim().split("\n")).toEqual([expect.stringContaining('"schema":[1,1]')]);
    expect((p.stdout as unknown as PassThrough).writableEnded).toBe(true);
    d.close();
  });

  // The pipe's socket dies before its hello (a killed bridge): refused like a hello that never comes,
  // never an unhandled 'error' event that would take the whole daemon down; later pipes still attach.
  it("a pipe that errors while it waits for the hello is refused, and the server goes on serving", async () => {
    const { d, st } = daemon({ graceMs: 30 * MIN, startedBy: "attach" });
    const toDaemon = new PassThrough();
    const fromDaemon = new PassThrough();
    d.attach(toDaemon, fromDaemon);
    toDaemon.destroy(new Error("EPIPE: the bridge died before the hello"));
    await new Promise((r) => process.nextTick(r));
    expect(st.opened).toBe(0); // never began: no virtual connection was accepted
    expect((fromDaemon as unknown as PassThrough).writableEnded).toBe(true);
    const p = pipe(d, [1, 1]);
    await new Promise((r) => process.nextTick(r));
    expect(p.received.join("")).toContain('"ready"');
    p.drop();
    d.close();
  });

  it("heartbeats both ways every 15 s; 3 missed frames from the Hub end the pipe", async () => {
    const { d, st } = daemon({ heartbeatMs: 15_000 });
    const p = pipe(d, [1, 1]);
    p.stdin.write('{"c":1,"o":1}\n');
    const out: string[] = [];
    p.stdout.on("data", (b) => out.push(String(b)));
    await vi.advanceTimersByTimeAsync(15_000);
    p.stdin.write('{"hb":1}\n');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(out.join("").match(/"hb":1/g)?.length).toBe(2);
    expect(st.closed).toBe(0);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(st.closed).toBe(1); // silence: the connections of the dead pipe closed
    d.close();
  });
});

describe("Side registry: an SSH Side survives the pipe", () => {
  it("a dropped pipe shows reconnecting within ~45 s, the Daemon keeps running, attach brings it back", async () => {
    const { d, st } = daemon();
    const h = hub(d);
    await h.sides.start("ssh:box");
    await vi.advanceTimersByTimeAsync(5);
    expect(h.state()).toBe("ready");
    h.pipes[0]!.drop();
    expect(h.state()).toBe("reconnecting");
    expect(st.exited).toBe(0);
    await vi.advanceTimersByTimeAsync(2_000 + 10);
    expect(h.state()).toBe("ready");
    expect(h.spawned.map((s) => !!s.attach)).toEqual([false, true]); // the first start launches, the reattach only attaches
    h.sides.close();
  });

  it("a silent pipe (3 missed heartbeats, 45 s) ends the ssh and the Side goes reconnecting; a live one is pinged every 15 s", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const exit = new EventEmitter();
    const sent: string[] = [];
    stdin.on("data", (b) => sent.push(String(b)));
    let killed = 0;
    const silent: SideProcess = { stdin, stdout, stderr: new PassThrough(), kill: () => (killed++, exit.emit("exit", 255)), on: (e, l) => exit.on(e, l) };
    stdout.write('{"ready":true,"killTree":true,"hb":true,"schema":[1,1],"version":"1.1.0"}\n');
    const sides = createSides({ targets: [sideTarget("ssh", "box")], spawn: () => silent, reconnectMs: [60_000] });
    await sides.start("ssh:box");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sent.join("").match(/"hb":1/g)?.length).toBe(2);
    expect(killed).toBe(0);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(killed).toBe(1);
    expect(sides.list()[1]!.state).toBe("reconnecting");
    sides.close();
  });

  it("the Grace period set in Settings is sent on attach and when it changes", async () => {
    const { d } = daemon();
    const saved: Record<string, number>[] = [];
    const h = hub(d, { grace: { read: () => ({ "ssh:box": 45 }), write: (g) => void saved.push(g) } });
    await h.sides.start("ssh:box");
    await vi.advanceTimersByTimeAsync(5);
    expect(h.pipes[0]!.sent.join("")).toContain(`"grace":${45 * MIN}`);
    expect(h.sides.list().find((s) => s.id === "ssh:box")!.graceMinutes).toBe(45);
    h.sides.prefs("ssh:box", { graceMinutes: 10 });
    expect(saved.at(-1)).toEqual({ "ssh:box": 10 });
    expect(h.pipes[0]!.sent.join("")).toContain(`"grace":${10 * MIN}`);
    h.sides.close();
  });

  it("the Grace period of a host with no saved value is 30 minutes on attach", async () => {
    const { d } = daemon();
    const h = hub(d, { grace: { read: () => ({}), write: () => {} } });
    await h.sides.start("ssh:box");
    await vi.advanceTimersByTimeAsync(5);
    expect(h.pipes[0]!.sent.join("")).toContain(`"grace":${30 * MIN}`);
    h.sides.close();
  });

  it("an attach that finds no Daemon ends in off with the way back; opening the host starts a fresh one", async () => {
    const { d } = daemon();
    const first = pipe(d);
    const queue: (() => SideProcess)[] = [() => first, noDaemon, () => pipe(d)];
    const calls: { attach?: boolean }[] = [];
    const sides = createSides({ targets: [sideTarget("ssh", "box")], spawn: (_id, o) => (calls.push(o), queue.shift()!()) });
    const row = () => sides.list()[1]!;
    await sides.start("ssh:box");
    await vi.advanceTimersByTimeAsync(5);
    first.drop();
    expect(row().state).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(2_000 + 10); // the attach finds no Daemon
    expect(row()).toMatchObject({ state: "off", message: expect.stringContaining("Open it again") });
    await vi.advanceTimersByTimeAsync(10 * MIN); // no more tries
    expect(calls.length).toBe(2);
    await sides.start("ssh:box"); // the user opens the host: a fresh launch (not attach-only)
    await vi.advanceTimersByTimeAsync(5);
    expect(row().state).toBe("ready");
    expect(calls.map((c) => !!c.attach)).toEqual([false, true, false]);
    sides.close();
  });

  it("a host that stays unreachable stops being tried once the Grace period must have run out", async () => {
    const { d } = daemon();
    const first = pipe(d);
    const unreachable = (): SideProcess => {
      const exit = new EventEmitter();
      const stderr = new PassThrough();
      setTimeout(() => (stderr.write("ssh: connect to host box port 22: Connection refused"), exit.emit("exit", 255)), 1);
      return { stdin: new PassThrough(), stdout: new PassThrough(), stderr, kill: () => {}, on: (e, l) => exit.on(e, l) };
    };
    let n = 0;
    const sides = createSides({ targets: [sideTarget("ssh", "box")], spawn: () => (n++ === 0 ? first : unreachable()), grace: { read: () => ({ "ssh:box": 1 }), write: () => {} } });
    await sides.start("ssh:box");
    await vi.advanceTimersByTimeAsync(5);
    first.drop();
    await vi.advanceTimersByTimeAsync(10 * 1000);
    expect(sides.list()[1]!.state).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(3 * MIN); // Grace (1 min) + 1 min margin
    expect(sides.list()[1]!.state).toBe("error");
    const tries = n;
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(n).toBe(tries);
    sides.close();
  });

});
});
