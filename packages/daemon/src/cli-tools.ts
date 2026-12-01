import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { OPENCODE_MIN, OPENCODE2_MIN, type CliToolStatus, type Engine } from "@claude-ui/protocol";
import { ConfigError } from "./config-error.ts";
import { invocation, lookup } from "./opencode-server.ts";
import { compareVersions, isVersion, REGISTRY, runCommand } from "./update.ts";

const PACKAGE = { claude: "@anthropic-ai/claude-code", opencode: "opencode-ai", opencode2: "@opencode/cli" };
const release = (version: string) => version.split("-")[0]!;
const majorOf = (version: string) => Number(version.split(".")[0]);
const packageOf = (engine: Engine, major: number) => engine === "opencode" && major >= 2 ? PACKAGE.opencode2 : PACKAGE[engine];
const binaryIn = (dir: string, engine: Engine, version: string) => join(dir, "node_modules", packageOf(engine, majorOf(version)), "bin", `${engine}.exe`);

function versionOf(path: string): Promise<string> {
  const cmd = invocation(path, ["--version"]);
  return new Promise((resolve, reject) => {
    execFile(cmd.file, cmd.args, { cwd: homedir(), timeout: 20_000, maxBuffer: 64 * 1024, windowsHide: true, windowsVerbatimArguments: cmd.verbatim }, (err, stdout, stderr) => {
      const version = /\bv?(\d{1,9}\.\d{1,9}\.\d{1,9}(?:-[\w.-]+)?)(?![\w.])/.exec(`${stdout}\n${stderr}`)?.[1];
      if (err || !version) return reject(new Error("The binary did not report a version."));
      resolve(version);
    });
  });
}

const isNewer = (latest: string, current: string) => {
  const diff = compareVersions(latest, release(current));
  return diff > 0 || (diff === 0 && current.includes("-"));
};

function shareVersionProbe(reads: Map<string, Promise<string>>, key: string, start: () => Promise<string>): Promise<string> {
  const existing = reads.get(key);
  if (existing) return existing;
  const pending = start().finally(() => reads.delete(key));
  reads.set(key, pending);
  return pending;
}

export function createCliTools(o: {
  dir: string;
  bundledClaude: () => string;
  openCodePath: () => string;
  onChanged: (engine: Engine) => Promise<boolean>;
  run?: typeof runCommand;
  probe?: typeof versionOf;
}) {
  const probe = o.probe ?? versionOf;
  const installing = new Set<Engine>();
  const localReads = new Map<string, Promise<string>>();
  const registryReads = new Map<string, Promise<string>>();
  const root = resolve(o.dir);
  const folder = (engine: Engine) => join(root, engine);
  const managed = (engine: Engine): string | undefined => {
    try {
      const dir = folder(engine);
      const versions = readdirSync(dir).filter(isVersion).sort((a, b) => compareVersions(b, a));
      return versions.map((v) => binaryIn(join(dir, v), engine, v)).find(existsSync);
    } catch {
      return undefined;
    }
  };

  async function status(engine: Engine, checkLatest = false): Promise<CliToolStatus> {
    const result: CliToolStatus = { source: "missing" };
    const custom = engine === "opencode" ? o.openCodePath() : "";
    const installed = custom ? undefined : managed(engine);
    if (custom) Object.assign(result, { path: custom, source: "custom" });
    else if (installed) Object.assign(result, { path: installed, source: "managed" });
    else if (engine === "claude") {
      try {
        Object.assign(result, { path: o.bundledClaude(), source: "bundled" });
      } catch {
        // A missing SDK binary can be replaced by installing the managed copy.
      }
    } else {
      const found = lookup(process.env).cmd?.[0];
      if (found) Object.assign(result, { path: resolve(found), source: "path" });
    }
    const file = result.path;
    if (file) {
      try {
        result.version = await shareVersionProbe(localReads, file, () => probe(file));
      } catch (err) {
        result.error = (err as Error).message;
      }
    }

    if (result.source === "missing" || result.source === "bundled") result.action = "install";
    if (checkLatest && (engine === "claude" || result.version || result.source === "missing")) {
      try {
        const major = result.version ? majorOf(result.version) : 1;
        result.latest = await shareVersionProbe(registryReads, `${engine}:${engine === "opencode" ? major : "stable"}`, () => latestVersion(engine, major));
        if (result.version && result.source !== "custom") {
          if (result.source !== "bundled") {
            if (isNewer(result.latest, result.version)) result.action = "update";
          } else if (compareVersions(result.latest, release(result.version)) < 0) delete result.action;
        }
      } catch (err) {
        result.latestError = (err as Error).message;
      }
    }
    if (installing.has(engine)) result.busy = true;
    return result;
  }

  // npm honors the daemon's proxy and CA configuration. Both commands use only fixed package names and verified release versions.
  const npm = (args: string[], cwd: string, timeoutMs?: number) => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (/^(ANTHROPIC_|CLAUDE_CODE_OAUTH_TOKEN$|OPENCODE_SERVER_PASSWORD$)/i.test(key)) delete env[key];
    return (o.run ?? runCommand)("npm", [...args, "--registry", REGISTRY, "--loglevel=error"], { cwd, env, timeoutMs });
  };

  async function latestVersion(engine: Engine, major: number) {
    const { code, output } = await npm(["view", packageOf(engine, major), "dist-tags.latest", "--json", "--prefer-online", "--fetch-retries=0", "--fetch-timeout=10000"], homedir(), 20_000);
    if (code !== 0) throw new Error("npm could not check for the latest version.");
    let version: unknown;
    try { version = JSON.parse(output); } catch {}
    if (!isVersion(version)) throw new Error("npm did not return a stable release version.");
    if (engine === "opencode" && majorOf(version) !== major) throw new Error(`No stable OpenCode ${major}.x release on this channel.`);
    return version;
  }

  async function install(engine: Engine): Promise<CliToolStatus> {
    if (installing.has(engine)) throw new ConfigError("cli_busy", "A CLI installation is already running.");
    if (engine === "opencode" && o.openCodePath()) throw new ConfigError("cli_custom_path", "Update the binary specified in Settings › OpenCode using its original installer.");
    installing.add(engine);
    try {
      const { busy: _, ...before } = await status(engine, true);
      if (before.latestError) throw new Error(before.latestError);
      if (!before.latest) throw new Error("The installed binary's release channel could not be determined.");
      if (!before.action) return before;
      const version = before.latest;
      if (engine === "opencode" && compareVersions(version, majorOf(version) >= 2 ? OPENCODE2_MIN : OPENCODE_MIN) < 0) {
        throw new Error("The available OpenCode release is below this daemon's minimum supported version.");
      }
      const name = packageOf(engine, majorOf(version));
      const dir = folder(engine);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const stage = await mkdtemp(join(dir, ".install-"));
      const target = join(dir, version);
      const binary = binaryIn(target, engine, version);
      try {
        // npm 12 requires local projects to allowlist install scripts. The CLI packages use postinstall to place the platform binary.
        await writeFile(join(stage, "package.json"), JSON.stringify({ private: true, allowScripts: { [name]: true } }));
        const { code, output } = await npm(["install", "--prefix", ".", "--no-global", "--no-save", "--no-audit", "--no-fund", "--include=optional", "--ignore-scripts=false", `${name}@${version}`], stage);
        if (code !== 0) {
          const reason = /npm error code ([A-Z0-9_]+)/i.exec(output)?.[1];
          throw new Error(reason ? `npm could not install ${name} (${reason}).` : `npm could not install ${name}.`);
        }
        if (await probe(binaryIn(stage, engine, version)) !== version) throw new Error(`The installed binary did not match ${version}.`);
        if (engine === "opencode" && o.openCodePath()) throw new ConfigError("cli_custom_path", "The OpenCode path changed during installation. Clear it to use a managed copy.");
        // Publish only a verified installation. A daemon sharing the directory can have completed this exact version first.
        await rename(stage, target).catch(async (err) => {
          if (!existsSync(binary) || await probe(binary).catch(() => undefined) !== version) throw err;
        });
      } finally {
        await rm(stage, { recursive: true, force: true }).catch(() => {});
      }
      const applies = await o.onChanged(engine);
      return { source: "managed", version, latest: version, path: binary, ...(!applies && { appliesWhenIdle: true }) };
    } finally {
      installing.delete(engine);
    }
  }

  return { managed, status, install };
}
