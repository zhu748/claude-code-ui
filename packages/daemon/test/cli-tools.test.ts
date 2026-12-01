import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createCliTools } from "../src/cli-tools.ts";
import type { runCommand } from "../src/update.ts";

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "cli-tools-"));
  dirs.push(dir);
  const put = (file: string, version: string) => writeFileSync(file, version);
  const bundledClaude = join(dir, "bundled-claude");
  put(bundledClaude, "2.1.280");
  let path = "";
  let latest = "2.1.333";
  let installedVersion: string | undefined;
  const onChanged = vi.fn(async () => false);
  const run = vi.fn<typeof runCommand>(async (_cmd, args, opts) => {
    if (args[0] === "view") return { code: 0, output: JSON.stringify(latest) };
    const dir = opts!.cwd!;
    const pkg = args.find((arg) => arg.endsWith(`@${latest}`))!.slice(0, -latest.length - 1);
    expect(JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))).toEqual({ private: true, allowScripts: { [pkg]: true } });
    const bin = join(dir, "node_modules", pkg, "bin");
    mkdirSync(bin, { recursive: true });
    put(join(bin, pkg.includes("claude-code") ? "claude.exe" : "opencode.exe"), installedVersion ?? latest);
    return { code: 0, output: "" };
  });
  const tools = createCliTools({ dir, bundledClaude: () => bundledClaude, openCodePath: () => path, run, onChanged, probe: async (file) => readFileSync(file, "utf8") });
  return { dir, put, tools, run, onChanged, setLatest: (v: string) => (latest = v), setPath: (p: string) => (path = p), setInstalledVersion: (v: string) => (installedVersion = v) };
}

it("uses the bundled Claude before installation and keeps a working managed binary after a failed update", async () => {
  const { dir, tools, run, onChanged, setLatest, setInstalledVersion } = fixture();
  expect(await tools.status("claude")).toMatchObject({ source: "bundled", version: "2.1.280", action: "install" });
  expect(run).not.toHaveBeenCalled();
  const installed = await tools.install("claude");
  expect(installed).toMatchObject({ source: "managed", version: "2.1.333" });
  expect(tools.managed("claude")).toBe(installed.path);

  setLatest("2.1.334");
  setInstalledVersion("2.1.332");
  expect(await tools.status("claude", true)).toMatchObject({ source: "managed", latest: "2.1.334", action: "update" });
  await expect(tools.install("claude")).rejects.toThrow("did not match 2.1.334");
  expect(readdirSync(join(dir, "claude"))).toEqual(["2.1.333"]);
  expect(tools.managed("claude")).toBe(installed.path);
  expect(onChanged).toHaveBeenCalledTimes(1);
});

it("shares concurrent registry checks and reads a fresh result on the next refresh", async () => {
  const { tools, run, setLatest } = fixture();
  const results = await Promise.all([tools.status("claude", true), tools.status("claude", true)]);
  expect(results.map((r) => r.latest)).toEqual(["2.1.333", "2.1.333"]);
  expect(run).toHaveBeenCalledTimes(1);
  setLatest("2.1.334");
  expect(await tools.status("claude", true)).toMatchObject({ latest: "2.1.334" });
});

it("updates the detected OpenCode major without replacing a host or custom installation", async () => {
  const { dir, put, tools, run, setLatest, setPath } = fixture();
  const bin = join(dir, "host-bin");
  mkdirSync(bin);
  const host = join(bin, process.platform === "win32" ? "opencode.exe" : "opencode");
  put(host, "2.3.0");
  vi.stubEnv("PATH", bin);
  setLatest("2.4.3");
  expect(await tools.status("opencode", true)).toMatchObject({ source: "path", version: "2.3.0", latest: "2.4.3", action: "update" });

  const pending = tools.install("opencode");
  await expect(tools.install("opencode")).rejects.toMatchObject({ code: "cli_busy" });
  expect(await pending).toMatchObject({ source: "managed", version: "2.4.3", appliesWhenIdle: true });
  expect(run.mock.calls.at(-1)?.[1]).toContain("@opencode/cli@2.4.3");
  expect(readFileSync(host, "utf8")).toBe("2.3.0");

  setPath(host);
  expect(await tools.status("opencode", true)).toMatchObject({ source: "custom", path: host, version: "2.3.0", latest: "2.4.3" });
  await expect(tools.install("opencode")).rejects.toMatchObject({ code: "cli_custom_path" });
  expect(run.mock.calls.filter(([, args]) => args[0] === "install")).toHaveLength(1);
});
