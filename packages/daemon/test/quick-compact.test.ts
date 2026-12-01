import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getSessionInfo, type SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it, vi } from "vitest";
import { transcriptFile } from "../src/claude-catalogue.ts";
import type { OpenCodeMessage } from "../src/opencode-parts.ts";
import type { OpenCode2Message } from "../src/opencode2-parts.ts";
import { claudeDigestEvents, syntheticTranscript } from "../src/quick-compact-claude.ts";
import { oc1DigestEvents, oc2DigestEvents } from "../src/quick-compact-opencode.ts";
import { buildDigest, capOf, fitCap, stripText, tokensOf, type DigestEvent, type DigestSource } from "../src/quick-compact.ts";

const src = (events: DigestEvent[], more: Partial<DigestSource> = {}): DigestSource => ({ sessionId: "sid-1", title: "My chat", transcript: "/t/sid-1.jsonl", outDir: "/out", events, ...more });
const filler = (n: number): DigestEvent[] => Array.from({ length: n }, (_, i) => ({ kind: i % 2 ? "assistant" : "user", text: `turn ${i} ${"x".repeat(2000)}` }) as DigestEvent);

describe("quick compact digest", () => {
  it("keeps user and assistant text, drops reminders and command output", () => {
    expect(stripText("<command-name>/x</command-name>")).toBe("");
    const t = [stripText("hello <system-reminder>SECRET</system-reminder>"), stripText("<local-command-stdout>NOISE</local-command-stdout>")].join("|");
    expect(t).toBe("hello|");
    const d = buildDigest(src([{ kind: "user", text: "question one" }, { kind: "assistant", text: "answer one" }]));
    expect(d.text).toContain("**User:** question one");
    expect(d.text).toContain("**Assistant:** answer one");
  });

  it("writes old tool outputs and long inputs to files and points to them", () => {
    const big = "line\n".repeat(300);
    const events: DigestEvent[] = [
      { kind: "user", text: "go" },
      { kind: "tool", name: "Bash", input: { command: "ls" }, out: big },
      { kind: "tool", name: "Bash", input: { command: "echo " + "y".repeat(600) }, out: "ok" },
      ...filler(40),
    ];
    const d = buildDigest(src(events));
    expect(d.text).toContain("[output:");
    expect(d.text).toContain("0001-Bash.output.txt");
    expect(d.files.find((f) => f.name === "0001-Bash.output.txt")!.content).toBe(big);
    expect(d.files.some((f) => f.name === "0002-Bash.input.txt")).toBe(true);
    expect(d.text).not.toContain(big);
  });

  it("keeps the recent tail verbatim with outputs capped at 4000 chars", () => {
    const out = "z".repeat(5000);
    const d = buildDigest(src([{ kind: "user", text: "run" }, { kind: "tool", name: "Bash", input: { command: "gen" }, out }]));
    expect(d.text).toContain("## Recent (verbatim)");
    expect(d.text).toContain("z".repeat(4000));
    expect(d.text).not.toContain("z".repeat(4001));
    expect(d.text).toContain("truncated; full:");
    expect(d.files.find((f) => f.name === "0001-Bash.output.txt")!.content).toBe(out);
  });

  it("carries the earlier compact summary and names source, transcript and folder", () => {
    const d = buildDigest(src([{ kind: "user", text: "hi" }], { earlier: "EARLIER-SUMMARY" }));
    expect(d.text.split("\n")[0]).toBe("[claude-ui quick compact] source=sid-1");
    expect(d.text).toContain("## Earlier compact summary\n\nEARLIER-SUMMARY");
    expect(d.text).toContain("Full transcript: /t/sid-1.jsonl");
    expect(d.text).toContain("/out");
  });

  it("over the cap summarises only the oldest part and fits the cap", async () => {
    const events = [{ kind: "user", text: "OLDEST-MARK" } as DigestEvent, ...filler(120), { kind: "user", text: "RECENT-MARK" } as DigestEvent];
    const full = buildDigest(src(events));
    const cap = Math.floor(full.tokens * 0.7);
    const seen: string[] = [];
    const d = await fitCap(src(events), cap, async (text, max) => (seen.push(text), "short summary ".repeat(Math.min(max, 20))));
    expect(seen.length).toBe(1);
    expect(seen[0]).toContain("OLDEST-MARK");
    expect(seen[0]).not.toContain("RECENT-MARK");
    expect(d.summarised).toBe(true);
    expect(d.text.split("\n")[0]).toBe("[claude-ui quick compact] source=sid-1 summarised");
    expect(d.text).toContain("RECENT-MARK");
    expect(d.tokens).toBeLessThanOrEqual(cap);
    expect(tokensOf(d.text)).toBe(d.tokens);
  });

  it("under the cap calls no model; over it collapses old tool lines before it calls a model", async () => {
    const small = vi.fn(async () => "S");
    expect((await fitCap(src(filler(4)), capOf(200_000), small)).summarised).toBe(false);
    expect(small).not.toHaveBeenCalled();
    const tools: DigestEvent[] = Array.from({ length: 200 }, (_, i) => ({ kind: "tool", name: "Read", input: { file_path: `/a/${"p".repeat(300)}${i}` }, out: "o".repeat(500) }));
    const events = [{ kind: "user", text: "start" } as DigestEvent, ...tools, ...filler(40)];
    const full = buildDigest(src(events));
    const summarise = vi.fn(async () => "S");
    const d = await fitCap(src(events), Math.floor(full.tokens * 0.8), summarise);
    expect(summarise).not.toHaveBeenCalled();
    expect(d.text).toMatch(/- \(\d+× Read; details in the tool output files\)/);
    expect(d.tokens).toBeLessThanOrEqual(Math.floor(full.tokens * 0.8));
  });

  it("shortens the verbatim tail over a small window, also for a 9000-event session", async () => {
    const events: DigestEvent[] = Array.from({ length: 9000 }, (_, i) => (i % 3 ? { kind: "tool", name: "Read", input: { file_path: `/f/${i}` }, out: "o".repeat(300) } : { kind: "user", text: `turn ${i} ${"x".repeat(200)}` }) as DigestEvent);
    const cap = capOf(32_000);
    const d = await fitCap(src(events), cap, async (_text, max) => "s".repeat(Math.min(max, 100)));
    expect(d.tokens).toBeLessThanOrEqual(cap);
  });
});

describe("quick compact, Claude", () => {
  const row = (type: "user" | "assistant", content: unknown, more: object = {}) => ({ type, uuid: "u", session_id: "s", parent_tool_use_id: null, parent_agent_id: null, message: { role: type, content }, ...more }) as unknown as SessionMessage;

  it("digests the SDK main chain: summary as earlier, no meta, no subagent rows", () => {
    const main = [
      row("user", "SUMMARY TEXT", { isCompactSummary: true }),
      row("user", "<system-reminder>x</system-reminder>meta", { is_meta: true }),
      row("user", "do it"),
      row("assistant", [{ type: "text", text: "sure" }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "echo hi" } }]),
      row("assistant", [{ type: "text", text: "SUBAGENT" }], { parent_tool_use_id: "t9" }),
      row("user", [{ type: "tool_result", tool_use_id: "t1", content: "hi", is_error: false }]),
    ];
    const { earlier, events } = claudeDigestEvents(main);
    expect(earlier).toBe("SUMMARY TEXT");
    expect(events).toEqual([{ kind: "user", text: "do it" }, { kind: "assistant", text: "sure" }, { kind: "tool", name: "Bash", input: { command: "echo hi" }, out: "hi", err: false }]);
  });

  it("writes a transcript the CLI resumes: digest row and a synthetic ack", () => {
    let n = 0;
    const lines = syntheticTranscript({ id: "new", cwd: "/p", digest: "DIGEST", now: new Date(0), uuid: () => `id-${++n}` }).trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ type: "user", parentUuid: null, sessionId: "new", cwd: "/p", message: { role: "user", content: "DIGEST" } });
    expect(lines[1]).toMatchObject({ type: "assistant", parentUuid: lines[0].uuid, sessionId: "new", message: { model: "<synthetic>" } });
  });

  it("places the transcript where the SDK looks for a cwd over 200 encoded characters", async () => {
    const config = mkdtempSync(join(tmpdir(), "qc-long-"));
    const prev = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = config;
    try {
      const cwd = join(config, ...Array.from({ length: 12 }, (_, i) => `a-long-folder-name-${i}-${"x".repeat(12)}`));
      expect(cwd.replace(/[^a-zA-Z0-9]/g, "-").length).toBeGreaterThan(200);
      const id = "11111111-2222-4333-8444-555555555555";
      const file = transcriptFile(join(config, "projects"), cwd, id);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, syntheticTranscript({ id, cwd, digest: "DIGEST", now: new Date(0) }));
      expect((await getSessionInfo(id, { dir: cwd }))?.sessionId).toBe(id);
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prev;
      rmSync(config, { recursive: true, force: true });
    }
  });
});

describe("quick compact, OpenCode", () => {
  const m1 = (id: string, role: "user" | "assistant", parts: OpenCodeMessage["parts"]): OpenCodeMessage => ({ info: { id, role }, parts });

  it("OpenCode 1: digests from the last compaction, tool parts with input and output", () => {
    const messages = [
      m1("m1", "user", [{ id: "p1", type: "text", text: "BEFORE" }]),
      m1("m2", "user", [{ id: "p2", type: "compaction" }]),
      m1("m3", "assistant", [{ id: "p3", type: "text", text: "SUMMARY" }]),
      m1("m4", "user", [{ id: "p4", type: "text", text: "run it" }, { id: "p5", type: "text", text: "hidden", synthetic: true }]),
      m1("m5", "assistant", [
        { id: "p6", type: "reasoning", text: "thinking" },
        { id: "p7", type: "tool", tool: "bash", callID: "c1", state: { status: "completed", input: { command: "ls" }, output: "a\nb" } },
        { id: "p8", type: "tool", tool: "read", callID: "c2", state: { status: "error", input: { filePath: "/x" }, error: "nope" } },
        { id: "p9", type: "tool", tool: "grep", callID: "c3", state: { status: "running", input: { pattern: "x" } } },
        { id: "p10", type: "text", text: "done" },
      ]),
    ];
    const { earlier, events } = oc1DigestEvents(messages);
    expect(earlier).toBe("SUMMARY");
    expect(events).toEqual([
      { kind: "user", text: "run it" },
      { kind: "tool", name: "bash", input: { command: "ls" }, out: "a\nb", err: false },
      { kind: "tool", name: "read", input: { filePath: "/x" }, out: "nope", err: true },
      { kind: "tool", name: "grep", input: { pattern: "x" } },
      { kind: "assistant", text: "done" },
    ]);
  });

  it("OpenCode 2: digests from the last compaction, shell as bash, an earlier digest as earlier", () => {
    const messages = [
      { id: "a", type: "user", text: "OLD" },
      { id: "b", type: "synthetic", text: "[claude-ui quick compact] source=ses_old\nDIGEST", metadata: { source: "quick-compact" } },
      { id: "c", type: "synthetic", text: "<shell>x</shell>", metadata: { source: "shell" } },
      { id: "d", type: "user", text: "next" },
      { id: "e", type: "shell", shellID: "sh_1", command: "pwd", status: "exited", exit: 0, output: { output: "/p" } },
      { id: "f", type: "assistant", content: [{ type: "text", text: "ok" }, { type: "tool", id: "t1", name: "read", state: { status: "completed", input: { path: "/a" }, content: [{ type: "text", text: "body" }] } }] },
    ] as OpenCode2Message[];
    const { earlier, events } = oc2DigestEvents(messages);
    expect(earlier).toContain("DIGEST");
    expect(events).toEqual([
      { kind: "user", text: "next" },
      { kind: "tool", name: "bash", input: { command: "pwd" }, out: "/p", err: false },
      { kind: "assistant", text: "ok" },
      { kind: "tool", name: "read", input: { path: "/a" }, out: "body", err: false },
    ]);
    const compacted = oc2DigestEvents([{ id: "z", type: "user", text: "gone" }, { id: "y", type: "compaction", summary: "S2", status: "done" }, { id: "x", type: "user", text: "kept" }] as OpenCode2Message[]);
    expect(compacted).toEqual({ earlier: "S2", events: [{ kind: "user", text: "kept" }] });
  });
});
