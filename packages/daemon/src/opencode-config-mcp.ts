// The MCP servers dialog on OpenCode 1 (docs/spec.md "Config dialogs"): reads and runtime actions go to OpenCode's `/mcp` routes, saved changes are written
// into the project config file by the daemon (opencode-config-file.ts; `PATCH /config` writes a file OpenCode does not read).
import type { McpAddConfig, McpAuthResult, McpListResult, McpServerInfo } from "@claude-ui/protocol";
import { EngineError, type EngineConfig } from "./engine-catalogue.ts";
import { ConfigFileError, displayPath, docsOf, editFiles, editProjectFile, globalFiles, globalWriteTarget, keysOf, projectDocs, projectKeys } from "./opencode-config-file.ts";
import { brokenState } from "./opencode-engine.ts";
import type { OpenCodeServer } from "./opencode-server.ts";

/** The longest a read or an action waits before the dialog gets the servers as pending (the dialog polls while one is pending). */
export const MCP_WAIT_MS = 3000;
/** The longest `mcp.authenticate` waits for OpenCode on the local flow: it answers when the sign-in redirect arrived, which the dialog polls for. */
const AUTH_WAIT_MS = 1500;
/** How long a sign-in that waits for the pasted redirect holds a restart of OpenCode. */
const SIGN_IN_HOLD_MS = 5 * 60_000;
export const NAME = /^[a-zA-Z0-9_-]+$/;

type McpConfig = { type?: string; command?: string[]; url?: string; enabled?: boolean };
type Status = Record<string, { status: string; error?: string }>;

const fail = (code: string, message: string) => new EngineError(code, message);
const USER_OR_PROJECT = "OpenCode servers are saved in the project's opencode.json or in ~/.config/opencode/opencode.json: use the Project or User scope.";

const globalNames = () => keysOf(globalFiles(), ["mcp"]);

/** Read the declarations once per list, in file precedence order. Even a partial entry can override `enabled`. */
function declaredServers(docs: ReturnType<typeof docsOf>): Map<string, McpConfig> {
  const entries = new Map<string, McpConfig>();
  for (const { data: { mcp } } of docs) {
    if (!mcp || typeof mcp !== "object" || Array.isArray(mcp)) continue;
    for (const [name, entry] of Object.entries(mcp)) {
      entries.set(name, entry && typeof entry === "object" && !Array.isArray(entry) ? { ...entries.get(name), ...entry } : {});
    }
  }
  return entries;
}

export const mapStatus = (s: string) => (s === "needs_auth" || s === "needs_client_registration" ? "needs-auth" : s);

/** Header lines "Name: value" and env lines "KEY=value" of the add form as the objects OpenCode takes. */
export const pairs = (lines: string[], sep: string) =>
  Object.fromEntries(
    lines.flatMap((l) => {
      const at = l.indexOf(sep);
      return at > 0 ? [[l.slice(0, at).trim(), l.slice(at + sep.length).trim()] as const] : [];
    }),
  );

export function createOpenCodeMcpConfig(o: { server: OpenCodeServer; repair(cwd: string): Promise<boolean>; /** As the skills config's `reload`. */ reload?(cwd: string): Promise<boolean>; /** A change of the user's global config: true = OpenCode's server read it now, false = waits for idle (opencode-catalogue.ts `globalReloads`). */ reloadGlobal?(cwd: string): Promise<boolean>; /** MCP sign-ins in flight: a restart of OpenCode waits for them. */ signingIn?: Set<string>; hidden(name: string): boolean; waitMs?: number }): EngineConfig["mcp"] {
  const { server } = o;
  const waitMs = o.waitMs ?? MCP_WAIT_MS;
  /** `GET /mcp` of a folder in flight: concurrent reads share it (the request is never aborted, so they would pile up on a slow OpenCode). */
  const reads = new Map<string, Promise<Status>>();
  const configReads = new Map<string, Promise<Record<string, McpConfig> | undefined>>();
  /** Servers removed from the file while a session of the folder was busy (no dispose yet): hidden until OpenCode stops listing them. */
  const removed = new Map<string, Set<string>>();

  const read = (cwd: string): Promise<Status> => {
    const hit = reads.get(cwd);
    if (hit) return hit;
    const get = () => server.request<Status>("/mcp", { directory: cwd, timeoutMs: 0 });
    const run = get()
      .catch(async (err) => (brokenState(err) && (await o.repair(cwd)) ? get() : Promise.reject(err)))
      .finally(() => reads.delete(cwd));
    reads.set(cwd, run);
    return run;
  };
  /** Waits for `p` at most `waitMs`; `p` itself is never cut off. "late": still running. */
  const raced = async <T>(p: Promise<T>, ms = waitMs): Promise<{ value: T } | "late"> => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"late">((r) => (timer = setTimeout(() => r("late"), ms)));
    p.catch(() => {});
    try {
      const v = await Promise.race([p.then((value) => ({ value })), late]);
      return v;
    } finally {
      clearTimeout(timer);
    }
  };
  const call = (cwd: string, path: string, method = "POST", body?: unknown) => server.request<unknown>(path, { method, directory: cwd, timeoutMs: 0, ...(body !== undefined && { body }) });
  const mcpPath = (name: string, rest: string) => {
    if (!NAME.test(name)) throw fail("invalid_input", `Not a server name: ${name}`);
    return `/mcp/${encodeURIComponent(name)}${rest}`;
  };

  async function list(cwd: string): Promise<McpListResult> {
    // Both reads share the caller's deadline. Let each in-flight request finish for later polls.
    let config = configReads.get(cwd);
    if (!config) {
      config = server.request<{ mcp?: Record<string, McpConfig> }>("/config", { directory: cwd, timeoutMs: 0 })
        .then((c) => c.mcp ?? {}, () => undefined)
        .finally(() => configReads.delete(cwd));
      configReads.set(cwd, config);
    }
    const [first, runtime] = await Promise.all([raced(read(cwd)), raced(config)]);
    const defined = runtime === "late" ? undefined : runtime.value;
    const project = declaredServers(projectDocs(cwd));
    let user = new Map<string, McpConfig>();
    try {
      user = declaredServers(docsOf(globalFiles()));
    } catch {
      // An unreadable global file shows its runtime servers as dynamic.
    }
    const local = (name: string) => project.has(name) ? { ...user.get(name), ...project.get(name) } : user.get(name);
    let status: Status;
    if (first === "late") {
      const available = defined ? Object.entries(defined) : Array.from(new Set([...project.keys(), ...user.keys()]), (name) => [name, local(name)] as const);
      status = Object.fromEntries(available.map(([name, m]) => [name, { status: m?.enabled === false ? "disabled" : "pending" }]));
    } else {
      status = first.value;
    }
    const gone = removed.get(cwd);
    if (gone) {
      for (const n of [...gone]) if (!(n in status)) gone.delete(n);
      if (!gone.size) removed.delete(cwd);
    }
    const servers: McpServerInfo[] = Object.entries(status)
      .filter(([name]) => !o.hidden(name) && !gone?.has(name))
      .map(([name, s]) => {
        const c = (defined && Object.hasOwn(defined, name) ? defined[name] : undefined) ?? (!project.has(name) ? user.get(name) : undefined);
        return {
          name,
          status: mapStatus(s.status),
          scope: project.has(name) ? "project" : user.has(name) ? "user" : "dynamic",
          ...(s.error && { error: s.error }),
          ...(c && { config: { type: c.type === "remote" ? "http" : "stdio", ...(c.command?.[0] && { command: c.command[0] }), ...(c.url && { url: c.url }) } }),
        };
      });
    return { servers };
  }

  /** The list after an action whose answer may take long: late = the servers as pending. */
  const after = async (cwd: string, applied?: boolean): Promise<McpListResult> => ({ ...(await list(cwd)), ...(applied === false && { applied }) });

  const ownProject = (cwd: string, name: string) => projectKeys(cwd, ["mcp"]).has(name);

  async function add(cwd: string, name: string, config: McpAddConfig, scope: "project" | "user") {
    if (!NAME.test(name)) throw fail("invalid_input", `Not a server name: ${name}`);
    if (config.transport === "sse") throw fail("unsupported", "OpenCode has no SSE transport. Use HTTP.");
    if (scope === "project" && ownProject(cwd, name)) throw fail("already_exists", `A server named ${name} already exists in this project's opencode.json.`);
    if (scope === "user" && globalNames().has(name)) throw fail("already_exists", `A server named ${name} already exists in ${displayPath(globalWriteTarget())}.`);
    const entry =
      config.transport === "stdio"
        ? { type: "local", command: [config.command, ...config.args], ...(config.env.length && { environment: pairs(config.env, "=") }) }
        : { type: "remote", url: config.url, ...(config.headers.length && { headers: pairs(config.headers, ":") }) };
    if (scope === "user") editFiles(globalFiles(), globalWriteTarget(), ["mcp", name], entry);
    else editProjectFile(cwd, ["mcp", name], entry);
    removed.get(cwd)?.delete(name);
    await raced(call(cwd, "/mcp", "POST", { name, config: entry }));
    // The folder runs it now; the restart makes the other folders and new instances read the global file.
    if (scope === "user") await o.reloadGlobal?.(cwd);
  }

  const handler: EngineConfig["mcp"] = async (msg, cwd, ctx) => {
    try {
      switch (msg.type) {
        case "mcp.list":
          return await list(cwd);
        case "mcp.toggle": {
          // Saved first (it survives a reload of the folder), then applied at once. A user-scope server gets a project override that holds only `enabled`.
          const path = mcpPath(msg.name, msg.enabled ? "/connect" : "/disconnect");
          const known = ownProject(cwd, msg.name);
          editProjectFile(cwd, ["mcp", msg.name, "enabled"], msg.enabled);
          try {
            await raced(call(cwd, path));
          } catch (e) {
            // A server OpenCode no longer knows (dynamic and gone, deleted elsewhere, restarted) must not leave a fresh
            // `enabled` entry behind: that orphan made mcp.add refuse the name until the file was edited by hand, and a
            // user-scope server showed as "project" scope. Only the entry this click created is rolled back; "late"
            // (OpenCode still loading) keeps the write: the toggle may still apply.
            if (!known) editProjectFile(cwd, ["mcp", msg.name], undefined);
            throw e;
          }
          return await list(cwd);
        }
        case "mcp.reconnect": {
          await raced(call(cwd, mcpPath(msg.name, "/disconnect")).then(() => call(cwd, mcpPath(msg.name, "/connect"))));
          return await list(cwd);
        }
        case "mcp.add":
          if (msg.scope !== "project" && msg.scope !== "user") throw fail("invalid_input", USER_OR_PROJECT);
          await add(cwd, msg.name, msg.config, msg.scope);
          return await list(cwd);
        case "mcp.remove": {
          if (msg.scope === "user") {
            if (!globalNames().has(msg.name)) throw fail("invalid_input", `${msg.name} is not defined in ${displayPath(globalWriteTarget())}.`);
            editFiles(globalFiles(), globalWriteTarget(), ["mcp", msg.name], undefined);
            removed.set(cwd, (removed.get(cwd) ?? new Set()).add(msg.name));
            await raced(call(cwd, mcpPath(msg.name, "/disconnect")).catch(() => {}));
            await o.reloadGlobal?.(cwd);
            return await list(cwd);
          }
          if (msg.scope !== "project" || !ownProject(cwd, msg.name)) throw fail("invalid_input", `${msg.name} is not defined in this project's opencode.json. Remove it where it is defined.`);
          editProjectFile(cwd, ["mcp", msg.name], undefined);
          removed.set(cwd, (removed.get(cwd) ?? new Set()).add(msg.name));
          await raced(call(cwd, mcpPath(msg.name, "/disconnect")).catch(() => {}));
          return await after(cwd, await (o.reload ?? o.repair)(cwd));
        }
        case "mcp.authenticate": {
          if (ctx.local) {
            // A browser on this machine: OpenCode opens the sign-in tab itself and its redirect completes the flow (the dialog polls).
            const flow = call(cwd, mcpPath(msg.name, "/auth/authenticate"));
            const key = `${cwd}\0${msg.name}`;
            o.signingIn?.add(key);
            void flow.then(() => undefined, () => undefined).then(() => o.signingIn?.delete(key));
            const done = await raced(flow, AUTH_WAIT_MS);
            return done === "late" ? ({ requiresUserAction: true, opened: true } satisfies McpAuthResult) : ({ requiresUserAction: false } satisfies McpAuthResult);
          }
          // Another machine: the redirect cannot reach OpenCode's port, so the dialog opens the page and the user pastes the redirect URL.
          const done = await raced(call(cwd, mcpPath(msg.name, "/auth")));
          // OpenCode keeps the flow in memory until the pasted redirect arrives (or this long): a restart would lose it.
          if (done === "late") throw fail("opencode_loading", "OpenCode is still loading this folder. Try again in a moment.");
          const key = `${cwd}\0${msg.name}`;
          o.signingIn?.add(key);
          setTimeout(() => o.signingIn?.delete(key), SIGN_IN_HOLD_MS).unref();
          const r = done.value as { authorizationUrl?: string };
          return { requiresUserAction: true, ...(r.authorizationUrl && { authUrl: r.authorizationUrl }) } satisfies McpAuthResult;
        }
        case "mcp.oauthCallback": {
          let code: string | null = null;
          try {
            code = new URL(msg.callbackUrl).searchParams.get("code");
          } catch {
            // Not a URL.
          }
          if (!code) throw fail("invalid_input", "The pasted address has no code. Paste the address of the page that opened after you signed in.");
          const sent = await raced(call(cwd, mcpPath(msg.name, "/auth/callback"), "POST", { code })).finally(() => o.signingIn?.delete(`${cwd}\0${msg.name}`));
          if (sent === "late") throw fail("opencode_loading", "OpenCode is still loading this folder. Try again in a moment.");
          return {};
        }
        case "mcp.clearAuth": {
          o.signingIn?.delete(`${cwd}\0${msg.name}`);
          await raced(call(cwd, mcpPath(msg.name, "/auth"), "DELETE"));
          return await after(cwd, await (o.reload ?? o.repair)(cwd));
        }
      }
    } catch (e) {
      if (e instanceof ConfigFileError) throw fail(e.code, e.message);
      throw e;
    }
  };
  return handler;
}
