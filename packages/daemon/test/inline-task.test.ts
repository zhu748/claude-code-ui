import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, afterEach } from "vitest";
import { z } from "zod";
import { ToolError } from "../src/daemon-mcp.ts";
import { createInlineTask, INLINE_FILES_BUDGET_BYTES, INLINE_INSTRUCTIONS } from "../src/inline-task.ts";
import { INLINE_MAX_PER_SESSION, type InlineResult, type InlineSpec } from "../src/inline-types.ts";
import { getSubagentMessages, listSubagents, type SDKMessage, type SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { createAdapter, type Part } from "@claude-ui/protocol";
import { interleaveRuns } from "../src/transcript.ts";
import { openInlineTranscript } from "../src/inline-transcript.ts";

const RESULT: InlineResult = { status: "done", text: "found", model: "claude-haiku-4-5", turns: 2, tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }, filesChanged: [], durationMs: 1 };
const cwd = realpathSync(mkdtempSync(join(tmpdir(), "inline-task-")));
writeFileSync(join(cwd, "a.ts"), "export const a = 1;\n");
mkdirSync(join(cwd, "sub"));
writeFileSync(join(cwd, "sub", "b.txt"), "bee");

type Call = { sessionId: string; spec: InlineSpec; signal: AbortSignal; toolUseId?: string; input: Record<string, unknown> };
function make(over: { enabled?: () => boolean; maxTurns?: number; run?: (c: Call) => Promise<InlineResult> } = {}) {
  const calls: Call[] = [];
  const group = createInlineTask({
    enabled: over.enabled ?? (() => true),
    real: (p) => {
      try {
        return realpathSync(p);
      } catch {
        return p;
      }
    },
    settings: () => ({ maxTurns: over.maxTurns ?? 10 }),
    run: async (sessionId, spec, signal, toolUseId, input) => {
      const c = { sessionId, spec, signal, toolUseId, input };
      calls.push(c);
      return over.run ? over.run(c) : RESULT;
    },
  });
  const tool = group.tools[0]!;
  const call = (args: Record<string, unknown>, ctx: { sessionId?: string; signal?: AbortSignal; toolUseId?: string } = {}) =>
    tool.run({ sessionId: ctx.sessionId ?? "s", cwd, signal: ctx.signal, toolUseId: ctx.toolUseId }, args);
  return { group, tool, calls, call };
}

describe("inline_task group", () => {
  it("is the inline group with one allow-tool named inline_task; enabled is read at each call", () => {
    let on = true;
    const { group, tool } = make({ enabled: () => on });
    expect(group.id).toBe("inline");
    expect(group.tools.map((t) => t.name)).toEqual(["inline_task"]);
    expect(tool.permission).toBe("allow");
    // Always in the first prompt: behind tool search the agents rarely found it.
    expect(tool.alwaysLoad).toBe(true);
    expect(group.enabled()).toBe(true);
    on = false;
    expect(group.enabled()).toBe(false);
    expect(group.timeoutMs).toBe(600_000 + 60_000);
  });

  it("instructions carry the when-to-use rules and the scenarios (at most 1300 chars)", () => {
    expect(INLINE_INSTRUCTIONS.length).toBeLessThanOrEqual(1300);
    expect(INLINE_INSTRUCTIONS).toMatch(/inline_task/);
    expect(INLINE_INSTRUCTIONS).toMatch(/is a filter/);
    expect(INLINE_INSTRUCTIONS).toMatch(/before Agent/);
    expect(INLINE_INSTRUCTIONS).toMatch(/Keep for yourself or a subagent/);
    expect(INLINE_INSTRUCTIONS).toMatch(/Act directly when 1-2 tool calls/);
    for (const e of ["Test, typecheck, lint, build", "Playwright UI steps", "Big log", "Edit whose exact content"]) expect(INLINE_INSTRUCTIONS).toContain(e);
  });

  it("returns the runner's result as is, with the default tools, the setting's maxTurns and the call's id", async () => {
    const { call, calls } = make({ maxTurns: 7 });
    const ctrl = new AbortController();
    const r = await call({ prompt: "Find the usages of foo\nand list them" }, { toolUseId: "toolu_1", signal: ctrl.signal });
    expect(r).toEqual(RESULT);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.spec).toEqual({ text: "Find the usages of foo\nand list them", title: "Find the usages of foo", tools: ["Read", "Grep", "Glob"], mcp: [], model: undefined, maxTurns: 7 });
    expect(calls[0]!.toolUseId).toBe("toolu_1");
    expect(calls[0]!.signal.aborted).toBe(false);
    ctrl.abort();
    expect(calls[0]!.signal.aborted).toBe(true);
    expect(calls[0]!.input).toEqual({ prompt: "Find the usages of foo\nand list them" });
  });

  it("passes tools, mcp, model, maxTurns from the input; the title is cut at 60 chars", async () => {
    const { call, calls } = make();
    await call({ prompt: "x".repeat(100), tools: ["Bash", "Write"], mcp: ["playwright", "mcp__git__log"], model: "sonnet", maxTurns: 3 });
    expect(calls[0]!.spec).toMatchObject({ tools: ["Bash", "Write"], mcp: ["playwright", "mcp__git__log"], model: "sonnet", maxTurns: 3 });
    expect(calls[0]!.spec.title).toBe("x".repeat(60));
  });

  describe("input schema", () => {
    const schema = z.object(make().tool.shape);
    const bad = (v: Record<string, unknown>) => expect(schema.safeParse(v).success).toBe(false);
    it("checks every field", () => {
      expect(schema.safeParse({ prompt: "p" }).success).toBe(true);
      bad({});
      bad({ prompt: "" });
      bad({ prompt: "x".repeat(20_001) });
      expect(schema.safeParse({ prompt: "x".repeat(20_000) }).success).toBe(true);
      bad({ prompt: "p", tools: ["Agent"] });
      bad({ prompt: "p", maxTurns: 0 });
      bad({ prompt: "p", maxTurns: 31 });
      bad({ prompt: "p", maxTurns: 1.5 });
      expect(schema.safeParse({ prompt: "p", maxTurns: 30 }).success).toBe(true);
      bad({ prompt: "p", files: Array.from({ length: 21 }, (_, i) => `f${i}`) });
      bad({ prompt: "p", mcp: Array.from({ length: 11 }, (_, i) => `s${i}`) });
      bad({ prompt: "p", model: "m".repeat(101) });
    });
  });

  describe("files", () => {
    it("appends each file as <file path>, relative or absolute inside the folder", async () => {
      const { call, calls } = make();
      await call({ prompt: "Review", files: ["a.ts", join(cwd, "sub", "b.txt")] });
      expect(calls[0]!.spec.text).toBe(`Review\n\n<file path="a.ts">\nexport const a = 1;\n\n</file>\n<file path="sub/b.txt">\nbee\n</file>`);
    });
    it("refuses a path outside the folder, also through ../ and a symlink", async () => {
      const { call, calls } = make();
      const outside = realpathSync(mkdtempSync(join(tmpdir(), "inline-out-")));
      writeFileSync(join(outside, "secret"), "s");
      symlinkSync(join(outside, "secret"), join(cwd, "link"));
      await expect(call({ prompt: "p", files: [join(outside, "secret")] })).rejects.toThrow(ToolError);
      await expect(call({ prompt: "p", files: ["../x"] })).rejects.toThrow(/outside/);
      await expect(call({ prompt: "p", files: ["link"] })).rejects.toThrow(/outside/);
      expect(calls).toHaveLength(0);
    });
    it("refuses a missing file, a directory, a binary file", async () => {
      const { call } = make();
      writeFileSync(join(cwd, "bin.dat"), Buffer.from([1, 0, 2]));
      await expect(call({ prompt: "p", files: ["nope.ts"] })).rejects.toThrow(/nope\.ts/);
      await expect(call({ prompt: "p", files: ["sub"] })).rejects.toThrow(/not a file/);
      await expect(call({ prompt: "p", files: ["bin.dat"] })).rejects.toThrow(/binary/);
    });
    // Regression: a file over 64 KB (256 KB together) was a tool error; 2 of 104 calls failed that way.
    it("runs with a file over the budget (a binary one is not read): the prompt names its path and size, the run gets Read and Grep; no tools added when every file fits", async () => {
      const { call, calls } = make();
      writeFileSync(join(cwd, "huge.log"), "x".repeat(INLINE_FILES_BUDGET_BYTES + 1));
      await call({ prompt: "p", files: ["a.ts", "huge.log"] });
      const spec = calls[0]!.spec;
      expect(spec.text).toContain('<file path="a.ts">');
      expect(spec.text).toContain('<file path="huge.log" size="244 KB" not-included>Too large to include: read it with Grep or Read.</file>');
      expect(spec.text).not.toContain("xxxx");
      expect(spec.tools).toEqual(["Read", "Grep", "Glob"]);
      await call({ prompt: "p", files: ["huge.log"], tools: ["Bash"] });
      expect(calls[1]!.spec.tools).toEqual(["Bash", "Read", "Grep"]);
      const bin = Buffer.alloc(INLINE_FILES_BUDGET_BYTES + 1, 1);
      bin[5] = 0;
      writeFileSync(join(cwd, "huge.bin"), bin);
      await call({ prompt: "p", files: ["huge.bin"] });
      expect(calls[2]!.spec.text).toContain("not-included");
      await call({ prompt: "p", files: ["a.ts"], tools: ["Bash"] });
      expect(calls[3]!.spec.tools).toEqual(["Bash"]);
    });
    it("appends files in order while they fit, leaves out the first that does not and every later one that does not", async () => {
      const { call, calls } = make();
      writeFileSync(join(cwd, "half.txt"), "h".repeat(INLINE_FILES_BUDGET_BYTES / 2 + 1));
      await call({ prompt: "p", files: ["half.txt", "half.txt", "a.ts"] });
      const t = calls[0]!.spec.text;
      expect(t).toContain('<file path="half.txt">');
      expect(t).toContain('<file path="half.txt" size="122 KB" not-included>');
      expect(t).toContain('<file path="a.ts">');
    });
  });

  describe("grants", () => {
    it("refuses the claude-ui and orchestration servers (a server or one of their tools)", async () => {
      const { call, calls } = make();
      for (const mcp of ["claude-ui", "orchestration", "mcp__claude-ui__inline_task", "mcp__orchestration__worker_start"])
        await expect(call({ prompt: "p", mcp: [mcp] })).rejects.toThrow(/recursion|cannot be granted/i);
      expect(calls).toHaveLength(0);
    });
    it("refuses a malformed mcp entry", async () => {
      const { call } = make();
      await expect(call({ prompt: "p", mcp: ["mcp__x"] })).rejects.toThrow(ToolError);
    });
  });

  describe("concurrency", () => {
    it("allows 3 running runs per session; the 4th is a ToolError; a finished run frees a slot; sessions count apart", async () => {
      const gates: (() => void)[] = [];
      const { call } = make({ run: () => new Promise((r) => gates.push(() => r(RESULT))) });
      const first = Array.from({ length: INLINE_MAX_PER_SESSION }, () => call({ prompt: "p" }));
      await expect(call({ prompt: "p" })).rejects.toThrow(/3/);
      void call({ prompt: "p" }, { sessionId: "other" });
      gates.shift()!();
      await first[0];
      const again = call({ prompt: "p" });
      expect(gates.length).toBeGreaterThan(0);
      for (const g of gates.splice(0)) g();
      await Promise.all([...first, again]);
    });
    it("a run that throws frees its slot", async () => {
      const { call } = make({ run: () => Promise.reject(new Error("boom")) });
      for (let i = 0; i < 5; i++) await expect(call({ prompt: "p" })).rejects.toThrow("boom");
    });
  });
});

describe("inline-transcript", () => {
const SESSION = "11111111-2222-4333-8444-555555555555";
const CALL = "toolu_01INLINECALL";
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  delete process.env.CLAUDE_CONFIG_DIR;
});

const line = (o: unknown) => `${JSON.stringify(o)}\n`;
const msg = (type: "user" | "assistant", uuid: string, message: Record<string, unknown>) => ({ type, uuid, session_id: SESSION, parent_tool_use_id: null, message }) as unknown as SDKMessage;
const RUN: SDKMessage[] = [
  msg("assistant", "a1", { id: "msg_1", role: "assistant", content: [{ type: "tool_use", id: "toolu_G", name: "Grep", input: { pattern: "foo" } }] }),
  msg("user", "u1", { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_G", content: "src/a.ts:1:foo" }] }),
  msg("assistant", "a2", { id: "msg_2", role: "assistant", content: [{ type: "text", text: "Found it in src/a.ts." }] }),
];

describe("inline run transcript", () => {
  it("is read back by the SDK as the subagent run of the inline_task call, with the same part ids as the live run", async () => {
    const config = realpathSync(mkdtempSync(join(tmpdir(), "inline-transcript-")));
    dirs.push(config);
    process.env.CLAUDE_CONFIG_DIR = config;
    const cwd = join(config, "proj");
    mkdirSync(cwd);
    const project = join(config, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
    mkdirSync(join(project, SESSION), { recursive: true });
    const main = [
      { parentUuid: null, isSidechain: false, type: "user", uuid: "m1", timestamp: "2026-11-20T10:00:00.000Z", sessionId: SESSION, cwd, message: { role: "user", content: "Find foo" } },
      { parentUuid: "m1", isSidechain: false, type: "assistant", uuid: "m2", timestamp: "2026-11-20T10:00:01.000Z", sessionId: SESSION, cwd, message: { id: "msg_main", role: "assistant", content: [{ type: "tool_use", id: CALL, name: "mcp__claude-ui__inline_task", input: { prompt: "Find foo" } }] } },
      { parentUuid: "m2", isSidechain: false, type: "user", uuid: "m3", timestamp: "2026-11-20T10:00:09.000Z", sessionId: SESSION, cwd, message: { role: "user", content: [{ type: "tool_result", tool_use_id: CALL, content: '{"status":"done"}' }] } },
    ];
    writeFileSync(join(project, `${SESSION}.jsonl`), main.map(line).join(""));

    const w = openInlineTranscript({ dir: join(project, SESSION, "subagents"), sessionId: SESSION, cwd, toolUseId: CALL, description: "Find foo" })!;
    // A user prompt and a nested step are not steps of the run.
    w.append(msg("user", "p", { role: "user", content: "Find foo" }));
    for (const m of RUN) w.append(m);
    await w.done();
    expect(readdirSync(join(project, SESSION, "subagents")).sort()).toEqual([`agent-inline-${CALL}.jsonl`, `agent-inline-${CALL}.meta.json`]);

    expect(await listSubagents(SESSION, { dir: cwd })).toEqual([`inline-${CALL}`]);
    const run = await getSubagentMessages(SESSION, `inline-${CALL}`, { dir: cwd });
    expect(run.map((m) => [m.type, m.uuid, m.parent_tool_use_id])).toEqual(RUN.map((m) => [m.type, (m as { uuid: string }).uuid, CALL]));

    const restored = createAdapter();
    const mainMessages = main.map((e) => ({ type: e.type, uuid: e.uuid, session_id: SESSION, parent_tool_use_id: null, message: e.message, timestamp: e.timestamp })) as unknown as SessionMessage[];
    const parts = interleaveRuns(mainMessages, [run]).flatMap((m) => restored.convert(m as unknown as SDKMessage));
    const live = createAdapter();
    const livePartIds = RUN.flatMap((m) => live.convert(m)).map((p) => p.id);
    const children = parts.filter((p): p is Part => (p as { parentId?: string }).parentId === CALL);
    expect(children.map((p) => p.id)).toEqual(livePartIds);
    expect([...new Set(children.map((p) => p.type))].sort()).toEqual(["assistant_text", "tool_call", "tool_result"]);
    expect(parts.some((p) => p.type === "subagent")).toBe(false);
  });

  it("refuses a call id that is not safe in a file name", () => {
    expect(openInlineTranscript({ dir: "/x", sessionId: SESSION, cwd: "/x", toolUseId: "../evil", description: "" })).toBeUndefined();
  });
});
});
