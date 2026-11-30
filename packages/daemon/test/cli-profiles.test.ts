import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { CliProfile } from "@claude-ui/protocol";
import { activeProfile, claudeProfileEnv, openCodeProfileEnv, OPENCODE_PROFILE_KEY, publicCliConfig } from "../src/cli-profiles.ts";
import { createSecrets } from "../src/secrets.ts";

const profile = {
  name: "Example Gateway", endpoint: "https://gateway.example.com/", auth: "apiKey", format: "anthropic",
  models: [{ id: "test-model", name: "Test model" }, { id: "small-model" }],
  defaultModel: "test-model", aliases: { haiku: "small-model" },
} satisfies Omit<CliProfile, "id">;
const key = "demo-key-for-test";
const one = (secrets: ReturnType<typeof createSecrets>, engine: "claude" | "opencode") => publicCliConfig(secrets.cliConfig(), false).engines[engine].profiles[0]!;

describe("CLI profiles", () => {
  it("restores the active profile without exposing its credential and restores the built-in environment when deselected", () => {
    const file = join(mkdtempSync(join(tmpdir(), "cli-profiles-")), "secrets.json");
    const secrets = createSecrets({ file });
    secrets.changeCli("claude", { action: "save", profile, key }, false);
    const view = one(secrets, "claude");
    expect(view).toMatchObject({ hasKey: true, endpoint: "https://gateway.example.com" });
    expect(JSON.stringify(view)).not.toContain(key);
    expect(readFileSync(file, "utf8")).toContain(key);
    secrets.changeCli("claude", { action: "select", id: view.id }, false);
    secrets.changeCli("claude", { action: "runtime", runtime: { compactWindow: 100_000, compactPercent: 70, autoCompact: false, maxOutput: 4096, timeoutMs: 30_000 } }, false);
    const restored = createSecrets({ file });
    const base = { CLAUDE_CODE_OAUTH_TOKEN: "unrelated-oauth", ANTHROPIC_AUTH_TOKEN: "unrelated-bearer", ANTHROPIC_CUSTOM_HEADERS: "Authorization: stale", CLAUDE_CODE_USE_VERTEX: "1" };
    expect(claudeProfileEnv(restored.cliConfig(), base)).toMatchObject({
      ANTHROPIC_API_KEY: key, CLAUDE_CODE_OAUTH_TOKEN: undefined, ANTHROPIC_AUTH_TOKEN: undefined, ANTHROPIC_CUSTOM_HEADERS: undefined,
      CLAUDE_CODE_USE_VERTEX: "0", ANTHROPIC_DEFAULT_HAIKU_MODEL: "small-model", ANTHROPIC_MODEL: "test-model",
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: "100000", CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "70", DISABLE_AUTO_COMPACT: "1",
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: "4096", API_TIMEOUT_MS: "30000",
    });
    restored.changeCli("claude", { action: "select", id: null }, false);
    expect(claudeProfileEnv(restored.cliConfig(), base)).toMatchObject(base);
  });

  it("keeps credentials tied to their original destination and uses the daemon gate for approval bypass", () => {
    const secrets = createSecrets();
    secrets.changeCli("claude", { action: "save", profile, key }, false);
    const { id } = one(secrets, "claude");
    expect(() => secrets.changeCli("claude", { action: "save", profile: { ...profile, id, endpoint: "https://new.example.com" } }, false)).toThrow(/entering the credential/);
    expect(one(secrets, "claude").endpoint).toBe("https://gateway.example.com");
    expect(() => secrets.changeCli("claude", { action: "save", profile: { ...profile, id, endpoint: "file:///tmp" }, key }, false)).toThrow(/HTTP or HTTPS/);
    expect(() => secrets.changeCli("claude", { action: "runtime", runtime: { approval: "bypassPermissions" } }, false)).toThrow(/launcher/);
    secrets.changeCli("claude", { action: "runtime", runtime: { approval: "bypassPermissions" } }, true);
    expect(secrets.cliConfig().claude.runtime.approval).toBe("bypassPermissions");
    secrets.changeCli("claude", { action: "select", id }, true);
    secrets.changeCli("claude", { action: "remove", id }, true);
    expect(activeProfile(secrets.cliConfig(), "claude")).toBeUndefined();
    expect(secrets.values()).not.toContain(key);
  });

  it("generates native OpenCode V1 and V2 settings with the correct model, schema and compaction budget", () => {
    const secrets = createSecrets();
    secrets.changeCli("opencode", { action: "save", profile: { ...profile, format: "openai", models: [{ id: "test-model", context: 120_000, output: 6000 }] }, key }, false);
    const id = one(secrets, "opencode").id;
    secrets.changeCli("opencode", { action: "select", id }, false);
    secrets.changeCli("opencode", { action: "runtime", runtime: { autoCompact: false, compactReserve: 4096 } }, false);
    for (const major of [1, 2] as const) {
      const env = openCodeProfileEnv(secrets.cliConfig(), major, { OPENCODE_CONFIG_CONTENT: '{ // user settings\n "snapshots": false, "compaction": {"auto": true} }' });
      const text = env.OPENCODE_CONFIG_CONTENT!;
      expect(text).not.toContain(key);
      expect(env[OPENCODE_PROFILE_KEY]).toBe(key);
      const conf = JSON.parse(text);
      expect(conf).toMatchObject({ model: `claude-ui-${id}/test-model`, snapshots: false, compaction: { auto: false, [major === 1 ? "reserved" : "buffer"]: 4096 } });
      const providers = major === 1 ? conf.provider : conf.providers;
      const registered = providers[`claude-ui-${id}`];
      expect(registered).toMatchObject({ models: { "test-model": { limit: { context: 120_000, output: 6000 } } } });
      expect(major === 1 ? registered.npm : registered.package).toMatch(/openai-compatible$/);
      expect(major === 1 ? registered.options : registered.settings).toEqual({ baseURL: "https://gateway.example.com", apiKey: `{env:${OPENCODE_PROFILE_KEY}}` });
    }
  });
});
