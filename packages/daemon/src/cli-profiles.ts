import { randomUUID } from "node:crypto";
import { parse, type ParseError } from "jsonc-parser";
import { ENGINES, type CliChange, type CliModel, type CliProfile, type CliProfilesResult, type CliRuntime, type Engine, type ModelInfo } from "@claude-ui/protocol";

type PrivateProfile = CliProfile & { key?: string };
type EngineConfig = { active: string | null; profiles: PrivateProfile[]; runtime: CliRuntime };
export type CliConfig = Record<Engine, EngineConfig>;

const empty = (): EngineConfig => ({ active: null, profiles: [], runtime: {} });
const record = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const uuid = /^[0-9a-f-]{36}$/;
const identifier = /^[^\s\x00-\x1f\x7f{}#]+$/;
const plain = (value: unknown, label: string, max = 200) => {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max || /[\x00-\x1f\x7f{}]/.test(value)) throw new Error(`Invalid ${label}.`);
  return value.trim();
};
const modelId = (value: unknown) => {
  const id = plain(value, "model ID");
  if (!identifier.test(id) || id === "default" || id === "__proto__" || id === "constructor" || id === "prototype") throw new Error("Invalid model ID.");
  return id;
};
function integer(value: unknown, label: string, min: number, max = 2_147_483_647) {
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${label} must be between ${min} and ${max}.`);
  return value;
}

const claudeToggles = {
  disableAutoUpdate: "DISABLE_AUTOUPDATER",
  disableExtraTraffic: "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
  disablePromptCaching: "DISABLE_PROMPT_CACHING",
  disableExtendedContext: "CLAUDE_CODE_DISABLE_1M_CONTEXT",
  disableWebFetch: "CLAUDE_CODE_DISABLE_WEB_FETCH",
  disableAutoMemory: "CLAUDE_CODE_DISABLE_AUTO_MEMORY",
  disableTelemetry: "DISABLE_TELEMETRY",
} as const;

function toggle(input: Record<string, unknown>, key: string) {
  if (input[key] === undefined || input[key] === false) return;
  if (input[key] !== true) throw new Error(`Invalid CLI option: ${key}.`);
  return true;
}

function profileOf(input: unknown, engine: Engine, id: string): CliProfile {
  if (!record(input)) throw new Error("Invalid provider profile.");
  const name = plain(input.name, "profile name", 80);
  const endpoint = plain(input.endpoint, "endpoint", 2048);
  let url: URL;
  try { url = new URL(endpoint); } catch { throw new Error("Enter an absolute HTTP or HTTPS endpoint."); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error("Use an HTTP or HTTPS endpoint without credentials, query parameters or a fragment.");
  if (input.format !== "anthropic" && (input.format !== "openai" || engine === "claude")) throw new Error("Unsupported provider API format.");
  if (input.auth !== "apiKey" && input.auth !== "bearer") throw new Error("Invalid authentication type.");
  if (!Array.isArray(input.models) || input.models.length < 1 || input.models.length > 30) throw new Error("Add between 1 and 30 models.");
  const models: CliModel[] = input.models.map((m: unknown) => {
    if (!record(m)) throw new Error("Invalid model.");
    const mid = modelId(m.id);
    const context = integer(m.context, "Model context limit", 1, 10_000_000);
    const output = engine === "opencode" ? integer(m.output, "Model output limit", 1, 10_000_000) : undefined;
    if (engine === "opencode" && ((context === undefined) !== (output === undefined) || (output !== undefined && output > context!))) {
      throw new Error("Set both model limits. The output limit cannot exceed the context limit.");
    }
    return { id: mid, ...(m.name !== undefined && m.name !== "" && { name: plain(m.name, "model name", 100) }), ...(context !== undefined && { context }), ...(output !== undefined && { output }) };
  });
  if (new Set(models.map((m) => m.id)).size !== models.length) throw new Error("Model IDs must be unique.");
  const defaultModel = modelId(input.defaultModel);
  if (!models.some((m) => m.id === defaultModel)) throw new Error("The default model must be in this profile's model list.");
  const aliases: CliProfile["aliases"] = {};
  if (engine === "claude" && record(input.aliases)) {
    for (const alias of ["sonnet", "opus", "haiku"] as const) {
      if (input.aliases[alias] === undefined || input.aliases[alias] === "") continue;
      aliases[alias] = modelId(input.aliases[alias]);
      if (!models.some((m) => m.id === aliases[alias])) throw new Error("Claude model aliases must point to models in this profile.");
    }
  }
  const disableGatewayBetas = engine === "claude" && toggle(input, "disableGatewayBetas");
  return { id, name, endpoint: url.href.replace(/\/+$/, ""), format: input.format, auth: input.auth, models, defaultModel, ...(Object.keys(aliases).length && { aliases }), ...(disableGatewayBetas && { disableGatewayBetas }) };
}

function runtimeOf(input: unknown, engine: Engine): CliRuntime {
  if (!record(input)) throw new Error("Invalid CLI settings.");
  const { approval, autoCompact } = input;
  if (approval !== undefined && approval !== "dontAsk" && approval !== "bypassPermissions") throw new Error("Invalid approval mode.");
  if (autoCompact !== undefined && typeof autoCompact !== "boolean") throw new Error("Invalid auto-compaction setting.");
  const runtime: CliRuntime = { approval, autoCompact };
  if (engine === "claude") {
    runtime.compactWindow = integer(input.compactWindow, "Auto-compact window", 100_000, 10_000_000);
    runtime.compactPercent = integer(input.compactPercent, "Auto-compact threshold", 1, 100);
    runtime.maxOutput = integer(input.maxOutput, "Maximum output tokens", 1, 10_000_000);
    runtime.timeoutMs = integer(input.timeoutMs, "API timeout (ms)", 1);
    runtime.apiRetries = integer(input.apiRetries, "API retry limit", 0, 15);
    runtime.assumedContext = integer(input.assumedContext, "Assumed context window", 1, 10_000_000);
    for (const key of Object.keys(claudeToggles) as (keyof typeof claudeToggles)[]) runtime[key] = toggle(input, key);
    runtime.disableWebSearch = toggle(input, "disableWebSearch");
  } else {
    runtime.compactReserve = integer(input.compactReserve, "Compaction reserve", 0, 10_000_000);
    runtime.enableWebSearch = toggle(input, "enableWebSearch");
    runtime.ignoreClaudePrompt = toggle(input, "ignoreClaudePrompt");
  }
  return runtime;
}

function keyOf(key: unknown): string | undefined {
  if (key === null || key === undefined) return;
  if (typeof key !== "string" || key.length > 2000 || !/^[\x21-\x7e]+$/.test(key) || /["\\{}]/.test(key)) throw new Error("Use an API credential of 1 to 2000 printable characters without spaces, quotes, braces or backslashes.");
  return key;
}

export function parseCliConfig(value: unknown): CliConfig {
  const result = { claude: empty(), opencode: empty() };
  if (!record(value)) return result;
  for (const engine of ENGINES) {
    const raw = value[engine];
    if (!record(raw)) continue;
    const entry = result[engine];
    for (const v of (Array.isArray(raw.profiles) ? raw.profiles.slice(0, 20) : [])) {
      try {
        if (!record(v) || typeof v.id !== "string" || !uuid.test(v.id) || entry.profiles.some((p) => p.id === v.id)) continue;
        const key = keyOf(v.key);
        if (engine === "claude" && !key) continue;
        entry.profiles.push({ ...profileOf(v, engine, v.id), key });
      } catch {}
    }
    if (typeof raw.active === "string" && entry.profiles.some((p) => p.id === raw.active)) entry.active = raw.active;
    try { entry.runtime = runtimeOf(raw.runtime, engine); } catch {}
  }
  return result;
}

export function updateCliConfig(configuration: CliConfig, engine: Engine, change: CliChange, allowBypass: boolean): void {
  if (!record(change) || !(ENGINES as readonly unknown[]).includes(engine)) throw new Error("Invalid CLI settings change.");
  const current = configuration[engine];
  if (change.action === "runtime") {
    const runtime = runtimeOf(change.runtime, engine);
    if (runtime.approval === "bypassPermissions" && !allowBypass) throw new Error("Enable permission bypass in the daemon launcher before choosing this mode.");
    current.runtime = runtime;
    return;
  }
  if (change.action === "select" && change.id === null) {
    current.active = null;
    return;
  }
  if (change.action === "save") {
    if (!record(change.profile)) throw new Error("Invalid provider profile.");
    const id = change.profile.id;
    const existing = current.profiles.find((p) => p.id === id);
    if (id !== undefined && !existing) throw new Error("This provider profile no longer exists.");
    if (!existing && current.profiles.length >= 20) throw new Error("At most 20 profiles per CLI.");
    const profile = profileOf(change.profile, engine, existing?.id ?? randomUUID());
    const sameCredentialTarget = existing?.endpoint === profile.endpoint && existing?.auth === profile.auth && existing?.format === profile.format;
    if (existing?.key && !sameCredentialTarget && change.key === undefined) throw new Error("Changing the endpoint or authentication requires entering the credential again or clearing it.");
    const key = change.key === undefined ? existing?.key : keyOf(change.key);
    if (engine === "claude" && !key) throw new Error("A Claude Code gateway profile needs its own API credential.");
    const next = { ...profile, key };
    if (existing) current.profiles = current.profiles.map((p) => p.id === existing.id ? next : p);
    else current.profiles = [...current.profiles, next];
    return;
  }
  if (change.action !== "select" && change.action !== "remove") throw new Error("Invalid CLI settings change.");
  if (!current.profiles.some((p) => p.id === change.id)) throw new Error("This provider profile no longer exists.");
  if (change.action === "select") current.active = change.id;
  else {
    current.profiles = current.profiles.filter((p) => p.id !== change.id);
    if (current.active === change.id) current.active = null;
  }
}

export function publicCliConfig(config: CliConfig, allowBypass: boolean): CliProfilesResult {
  const entry = ({ profiles, runtime, active }: EngineConfig) => ({
    profiles: profiles.map(({ key, ...profile }) => ({ ...profile, hasKey: !!key })),
    runtime, active,
  });
  return { engines: { claude: entry(config.claude), opencode: entry(config.opencode) }, allowBypass, presetOptions: true, advancedOptions: true };
}

export const activeProfile = (config: CliConfig, engine: Engine) => config[engine].profiles.find((p) => p.id === config[engine].active);

export const openCodeProviderId = (profile: CliProfile) => `claude-ui-${profile.id}`;

export function profileModelRows(profile: CliProfile, engine: Engine, advertised: ModelInfo[] = []): ModelInfo[] {
  const prefix = engine === "opencode" ? openCodeProviderId(profile) + "/" : "";
  const models = profile.models.map((m): ModelInfo => {
    const value = prefix + m.id;
    const native = advertised.find((row) => row.value === value);
    const contextWindow = m.context ?? native?.contextWindow ?? (engine === "claude" && /\[1m\]$/i.test(m.id) ? 1_000_000 : undefined);
    return {
      ...native, value, displayName: m.name ?? m.id, description: profile.name, group: profile.name,
      ...(contextWindow && { contextWindow }), ...(m.id === profile.defaultModel && { profileDefault: true }),
    };
  });
  // Older browsers expect a Default row. The current picker uses the explicit default model above.
  return [{ ...models.find((m) => m.profileDefault)!, value: "default" }, ...models];
}

const CLAUDE_FLAGS = Symbol("claude-ui profile settings");
type ClaudeProfileEnv = NodeJS.ProcessEnv & { [CLAUDE_FLAGS]?: NodeJS.ProcessEnv };
export const claudeProfileSettings = (env?: ClaudeProfileEnv) => env?.[CLAUDE_FLAGS];

export function claudeProfileEnv(config: CliConfig, base: NodeJS.ProcessEnv): ClaudeProfileEnv {
  const env: NodeJS.ProcessEnv = {};
  const runtime = config.claude.runtime;
  const profile = activeProfile(config, "claude");
  if (profile) {
    // Each active gateway gets only its own credential. Explicitly shadow inherited routing and authentication.
    Object.assign(env, {
      CLAUDE_CODE_OAUTH_TOKEN: undefined,
      CLAUDE_CODE_OAUTH_REFRESH_TOKEN: undefined,
      CLAUDE_CODE_OAUTH_SCOPES: undefined,
      ANTHROPIC_API_KEY: profile.auth === "apiKey" ? profile.key : undefined,
      ANTHROPIC_AUTH_TOKEN: profile.auth === "bearer" ? profile.key : undefined,
      ANTHROPIC_CUSTOM_HEADERS: undefined,
      ANTHROPIC_PROFILE: undefined,
      CLAUDE_CODE_USE_BEDROCK: "0",
      CLAUDE_CODE_USE_VERTEX: "0",
      CLAUDE_CODE_USE_FOUNDRY: "0",
      ANTHROPIC_BASE_URL: profile.endpoint,
      ANTHROPIC_MODEL: profile.defaultModel,
      ANTHROPIC_DEFAULT_MODEL: profile.defaultModel,
      ANTHROPIC_DEFAULT_SONNET_MODEL: profile.aliases?.sonnet ?? profile.defaultModel,
      ANTHROPIC_DEFAULT_OPUS_MODEL: profile.aliases?.opus ?? profile.defaultModel,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: profile.aliases?.haiku ?? profile.defaultModel,
      ANTHROPIC_CUSTOM_MODEL_OPTION: profile.defaultModel,
    });
    if (profile.disableGatewayBetas) env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = "1";
  }
  if (runtime.autoCompact !== undefined) env.DISABLE_AUTO_COMPACT = runtime.autoCompact ? "0" : "1";
  if (runtime.compactWindow !== undefined) env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(runtime.compactWindow);
  if (runtime.compactPercent !== undefined) env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = String(runtime.compactPercent);
  if (runtime.assumedContext !== undefined) env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(runtime.assumedContext);
  if (runtime.maxOutput !== undefined) env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(runtime.maxOutput);
  if (runtime.timeoutMs !== undefined) env.API_TIMEOUT_MS = String(runtime.timeoutMs);
  if (runtime.apiRetries !== undefined) env.CLAUDE_CODE_MAX_RETRIES = String(runtime.apiRetries);
  for (const key of Object.keys(claudeToggles) as (keyof typeof claudeToggles)[]) {
    if (runtime[key]) env[claudeToggles[key]] = "1";
  }
  if (!Object.keys(env).length) return { ...base };
  // SDK queries also pass these exact overrides using --settings. Its flag source outranks the normal project and user env blocks.
  return { ...base, ...env, [CLAUDE_FLAGS]: env };
}

export const OPENCODE_PROFILE_KEY = "CLAUDE_UI_OPENCODE_PROFILE_KEY";

export function openCodeProfileEnv(config: CliConfig, major: 1 | 2, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const runtime = config.opencode.runtime;
  const profile = activeProfile(config, "opencode");
  const flags: NodeJS.ProcessEnv = {};
  if (major === 1 && runtime.enableWebSearch) flags.OPENCODE_ENABLE_EXA = "1";
  if (runtime.ignoreClaudePrompt) flags.OPENCODE_DISABLE_CLAUDE_CODE_PROMPT = "1";
  if (!profile && runtime.autoCompact === undefined && runtime.compactReserve === undefined && !(major === 2 && runtime.enableWebSearch)) return flags;
  const errors: ParseError[] = [];
  const document: unknown = parse(base.OPENCODE_CONFIG_CONTENT ?? "{}", errors, { allowTrailingComma: true });
  if (errors.length || !record(document)) throw new Error("OPENCODE_CONFIG_CONTENT must be a valid JSON or JSONC object.");
  if (runtime.autoCompact !== undefined || runtime.compactReserve !== undefined) {
    document.compaction = {
      ...(record(document.compaction) && document.compaction),
      ...(runtime.autoCompact !== undefined && { auto: runtime.autoCompact }),
      ...(runtime.compactReserve !== undefined && { [major === 2 ? "buffer" : "reserved"]: runtime.compactReserve }),
    };
  }
  if (major === 2 && runtime.enableWebSearch) {
    const saved = record(document.websearch) ? document.websearch : {};
    document.websearch = { ...saved, provider: saved.provider ?? "random" };
  }
  if (!profile) return { ...flags, OPENCODE_CONFIG_CONTENT: JSON.stringify(document) };
  const id = openCodeProviderId(profile);
  const models = Object.fromEntries(profile.models.map(({ id, name, context, output }) => [id, {
    name: name ?? id,
    ...(context !== undefined && { limit: { context, output } }),
    ...(major === 1 && { tool_call: true }),
  }]));
  const settings = {
    baseURL: profile.endpoint,
    ...(profile.key && { apiKey: `{env:${OPENCODE_PROFILE_KEY}}` }),
  };
  const provider = major === 2
    ? { name: profile.name, package: `@opencode/ai/providers/${profile.format === "anthropic" ? "anthropic-compatible" : "openai-compatible"}`, settings, models }
    : { name: profile.name, npm: `@ai-sdk/${profile.format === "anthropic" ? "anthropic" : "openai-compatible"}`, options: settings, models };
  const field = major === 2 ? "providers" : "provider";
  document[field] = { ...(record(document[field]) && document[field]), [id]: provider };
  document.model = `${id}/${profile.defaultModel}`;
  return { ...flags, OPENCODE_CONFIG_CONTENT: JSON.stringify(document), [OPENCODE_PROFILE_KEY]: profile.key };
}
