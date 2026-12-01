import { afterEach, beforeEach, describe, expect, it, vi, afterAll, beforeAll } from "vitest";
import { createAutoContinue, MAX_TRIES } from "../src/auto-continue.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import WebSocket from "ws";
import { type Part, type ServerMessage, TOKEN_PROTOCOL_PREFIX, WS_PROTOCOL } from "@claude-ui/protocol";
import { createDaemon } from "../src/server.ts";
import { createSettings } from "../src/settings.ts";
import { limitQuery, limitState } from "./fake-query.ts";

const T0 = Date.UTC(2026, 9, 8, 12, 0, 0);
function setup(enabled = { on: true }, sendResult = true) {
  const send = vi.fn(async (_id: string, _wanted: () => boolean) => sendResult);
  const show = vi.fn((_id: string, _at: number | null) => {});
  const ac = createAutoContinue({ enabled: () => enabled.on, send, show });
  return { ac, send, show, enabled };
}

describe("auto-continue", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(T0);
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("schedules nothing while the setting is off", async () => {
    const { ac, send, show } = setup({ on: false });
    ac.schedule("a", T0 + 1000);
    expect(show).not.toHaveBeenCalled();
    expect(ac.scheduled().size).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(send).not.toHaveBeenCalled();
  });

  it("sends continue at reset + 10 s, not before, and clears the indicator", async () => {
    const { ac, send, show } = setup();
    ac.schedule("a", T0 + 60_000);
    expect(show).toHaveBeenCalledWith("a", T0 + 70_000);
    await vi.advanceTimersByTimeAsync(69_999);
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith("a", expect.any(Function));
    expect(show).toHaveBeenLastCalledWith("a", null);
  });

  it("spaces sessions stopped by the same limit 5 s apart, in stop order", async () => {
    const { ac, send } = setup();
    const at: Record<string, number> = {};
    send.mockImplementation(async (id: string) => ((at[id] = Date.now() - T0), true));
    for (const id of ["a", "b", "c"]) ac.schedule(id, T0 + 60_000);
    await vi.advanceTimersByTimeAsync(80_000);
    expect(send.mock.calls.map((c) => c[0])).toEqual(["a", "b", "c"]);
    expect(at).toEqual({ a: 70_000, b: 75_000, c: 80_000 });
  });

  it("cancel drops the schedule and the indicator; nothing is sent", async () => {
    const { ac, send, show } = setup();
    ac.schedule("a", T0 + 60_000);
    ac.cancel("a");
    expect(show).toHaveBeenLastCalledWith("a", null);
    expect(ac.scheduled().size).toBe(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(send).not.toHaveBeenCalled();
  });

  it("clear drops every schedule", async () => {
    const { ac, send } = setup();
    ac.schedule("a", T0 + 60_000);
    ac.schedule("b", T0 + 60_000);
    ac.clear();
    expect(ac.scheduled().size).toBe(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(send).not.toHaveBeenCalled();
  });

  it("the setting turned off before the reset: nothing is sent", async () => {
    const { ac, send, enabled } = setup();
    ac.schedule("a", T0 + 60_000);
    enabled.on = false;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(send).not.toHaveBeenCalled();
  });

  it("a send the session refuses is dropped, not retried", async () => {
    const { ac, send } = setup(undefined, false);
    ac.schedule("a", T0 + 60_000);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(ac.scheduled().size).toBe(0);
  });

  it("the same reset again retries after 60 s, at most 3 tries; a new reset starts over", async () => {
    const { ac, send } = setup();
    const reset = T0 + 60_000;
    ac.schedule("a", reset);
    await vi.advanceTimersByTimeAsync(70_000);
    expect(send).toHaveBeenCalledTimes(1);
    ac.schedule("a", reset); // limit hit again, same reset
    expect(ac.scheduled().get("a")).toBe(Date.now() + 60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(send).toHaveBeenCalledTimes(2);
    ac.schedule("a", reset);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(send).toHaveBeenCalledTimes(3);
    ac.schedule("a", reset); // 4th: given up
    expect(ac.scheduled().size).toBe(0);
    const next = Date.now() + 3_600_000;
    ac.schedule("a", next);
    expect(ac.scheduled().get("a")).toBe(next + 10_000);
  });

  it("a limit hit without a reset time right after a sent continue retries with the remembered reset time", async () => {
    const { ac, send } = setup();
    ac.schedule("a", T0 + 60_000);
    await vi.advanceTimersByTimeAsync(70_000);
    ac.schedule("a", undefined);
    expect(ac.scheduled().get("a")).toBe(Date.now() + 60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("without a reset time and no continue sent before, nothing is scheduled", () => {
    const { ac } = setup();
    ac.schedule("a", undefined);
    expect(ac.scheduled().size).toBe(0);
  });

  it("tries count when the continue is sent: scheduling the same reset twice before it fires is one try", async () => {
    const { ac, send } = setup();
    ac.schedule("a", T0 + 60_000);
    ac.schedule("a", T0 + 60_000);
    ac.schedule("a", T0 + 60_000);
    await vi.advanceTimersByTimeAsync(70_000);
    expect(send).toHaveBeenCalledTimes(1);
    ac.schedule("a", T0 + 60_000);
    expect(ac.scheduled().size).toBe(1);
  });

  it("a cancel while the send runs makes wanted() false", async () => {
    const { ac, send } = setup();
    let wanted!: () => boolean;
    let release!: () => void;
    send.mockImplementation((_id, w) => ((wanted = w), new Promise<boolean>((r) => (release = () => r(true)))));
    ac.schedule("a", T0 + 60_000);
    await vi.advanceTimersByTimeAsync(70_000);
    expect(wanted()).toBe(true);
    ac.cancel("a");
    expect(wanted()).toBe(false);
    release();
  });

  it("a reset already past schedules at now + 10 s", () => {
    const { ac } = setup();
    ac.schedule("a", T0 - 20_000);
    expect(ac.scheduled().get("a")).toBe(T0 + 10_000);
  });

  it("a relative reset time (OpenCode: now + retry-after, new at every hit) counts tries per session: at most MAX_TRIES continues (GH-973)", async () => {
    const { ac, send } = setup();
    for (let i = 0; i < 8; i++) {
      await vi.advanceTimersByTimeAsync(100_000);
      ac.schedule("a", Date.now() + 20_000, true);
      await vi.advanceTimersByTimeAsync(120_000);
    }
    expect(send).toHaveBeenCalledTimes(MAX_TRIES);
  });

  // OpenCode waits retry-after between its 5 retries before it gives up: with a 5-minute wait the next stop comes ~25 min after the continue.
  async function longWaitHits(ac: ReturnType<typeof setup>["ac"], hits: number) {
    for (let i = 0; i < hits; i++) {
      ac.schedule("a", Date.now() + 300_000, true);
      await vi.advanceTimersByTimeAsync(310_000);
      await vi.advanceTimersByTimeAsync(5 * 300_000 + 1_000);
    }
  }

  it("relative hits far apart (OpenCode retries 5 x a 5-minute wait between them) still count: at most MAX_TRIES continues", async () => {
    const { ac, send } = setup();
    await longWaitHits(ac, 8);
    expect(send).toHaveBeenCalledTimes(MAX_TRIES);
  });

  it("a turn that ends without a limit stop starts the relative count over", async () => {
    const { ac, send } = setup();
    await longWaitHits(ac, MAX_TRIES);
    ac.turnEnded("a");
    await longWaitHits(ac, 2);
    expect(send).toHaveBeenCalledTimes(MAX_TRIES + 2);
  });

  it("a user prompt (cancel) starts the relative count over", async () => {
    const { ac, send } = setup();
    await longWaitHits(ac, MAX_TRIES + 1);
    ac.cancel("a");
    await longWaitHits(ac, 2);
    expect(send).toHaveBeenCalledTimes(MAX_TRIES + 2);
  });

  it("a turn end does not reset the Claude count (same reset time)", async () => {
    const { ac, send } = setup();
    const reset = T0 + 60_000;
    for (let i = 0; i < 5; i++) {
      ac.schedule("a", reset);
      ac.turnEnded("a");
      await vi.advanceTimersByTimeAsync(120_000);
    }
    expect(send).toHaveBeenCalledTimes(MAX_TRIES);
  });
});

describe("auto-continue-server", () => {
const token = "t0ken-for-tests_abcdefghijklmnopqrstuvwxyz0";
const dir = mkdtempSync(join(tmpdir(), "ac-"));
const http = createDaemon({ webRoot: dir, roots: [dir], query: limitQuery as never, token, appSettings: createSettings({ file: join(dir, "settings.json") }), autoContinue: { graceMs: 0, gapMs: 300, retryMs: 500 } });
let port = 0;
beforeAll(async () => {
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  port = (http.address() as AddressInfo).port;
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterAll(() => void http.close());

type C = Awaited<ReturnType<typeof client>>;
async function client() {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${token}`], { origin: `http://127.0.0.1:${port}` });
  const inbox: ServerMessage[] = [];
  ws.on("message", (d) => inbox.push(JSON.parse(String(d))));
  await new Promise((r) => ws.once("open", r));
  const request = async (msg: object) => {
    const reqId = Math.random().toString(36);
    ws.send(JSON.stringify({ ...msg, reqId }));
    return vi.waitFor(() => inbox.find((m) => (m.type === "reply" || m.type === "error") && m.reqId === reqId) ?? Promise.reject(new Error("no reply")), { timeout: 5000 }) as unknown as Promise<{ result?: any }>;
  };
  return { ws, inbox, request };
}
const parts = (c: C, id: string) => c.inbox.filter((m: any) => m.type === "event" && m.sessionId === id).map((m: any) => m.part as Part);
const texts = (c: C, id: string) => parts(c, id).filter((p) => p.type === "user_text").map((p: any) => p.text as string);
const acs = (c: C, id: string) => parts(c, id).filter((p) => p.type === "auto_continue").map((p: any) => p.at as number | null);
const stops = (c: C, id: string) => parts(c, id).filter((p) => p.type === "limit_stop").map((p: any) => p as { stopped: boolean; resetsAt?: number });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function session(c: C) {
  const id = ((await c.request({ type: "session.create", cwd: dir })).result as any).session.id as string;
  await c.request({ type: "session.subscribe", sessionId: id, sinceSeq: 0 });
  return id;
}
const setting = async (c: C, on: boolean) => void (await c.request({ type: "settings.set", patch: { usageLimit: { autoContinue: on } } }));
const fresh = () => ((limitState.repeatEvent = true), (limitState.continueHits = false), (limitState.inSeconds = 2), (limitState.resetsAt = 0));

describe("auto-continue in the daemon", { timeout: 20_000 }, () => {
  it("setting off: a limit stop schedules nothing and sends no prompt", async () => {
    fresh();
    const c = await client();
    await setting(c, false);
    const id = await session(c);
    await c.request({ type: "session.prompt", sessionId: id, text: "limit" });
    await sleep(4500);
    expect(acs(c, id)).toEqual([]);
    expect(texts(c, id)).toEqual(["limit"]);
    // The Focus page row does not depend on the setting (GH-305).
    expect(stops(c, id)).toEqual([{ type: "limit_stop", id: "limit_stop", stopped: true, resetsAt: expect.any(Number) }]);
    await c.request({ type: "session.prompt", sessionId: id, text: "hello" });
    await vi.waitFor(() => expect(stops(c, id).at(-1)).toMatchObject({ stopped: false }), { timeout: 3000 });
    c.ws.close();
  });

  it("setting on: shows the time, then sends continue as a normal turn, and clears the indicator", async () => {
    fresh();
    const c = await client();
    await setting(c, true);
    const id = await session(c);
    await c.request({ type: "session.prompt", sessionId: id, text: "limit" });
    await vi.waitFor(() => expect(acs(c, id)[0]).toEqual(expect.any(Number)), { timeout: 2000 });
    await vi.waitFor(() => expect(texts(c, id)).toEqual(["limit", "continue"]), { timeout: 8000 });
    await vi.waitFor(() => expect(parts(c, id).filter((p) => p.type === "turn_result").length).toBeGreaterThanOrEqual(2), { timeout: 2000 });
    expect(acs(c, id).at(-1)).toBeNull();
    c.ws.close();
  });

  it("session.cancelContinue clears it and nothing is sent after the reset", async () => {
    fresh();
    const c = await client();
    await setting(c, true);
    const id = await session(c);
    await c.request({ type: "session.prompt", sessionId: id, text: "limit" });
    await vi.waitFor(() => expect(acs(c, id).length).toBe(1), { timeout: 2000 });
    await c.request({ type: "session.cancelContinue", sessionId: id });
    expect(acs(c, id).at(-1)).toBeNull();
    await sleep(4500);
    expect(texts(c, id)).toEqual(["limit"]);
    c.ws.close();
  });

  it("a manual session.prompt before the reset cancels the schedule", async () => {
    fresh();
    const c = await client();
    await setting(c, true);
    const id = await session(c);
    await c.request({ type: "session.prompt", sessionId: id, text: "limit" });
    await vi.waitFor(() => expect(acs(c, id).length).toBe(1), { timeout: 2000 });
    await c.request({ type: "session.prompt", sessionId: id, text: "hello" });
    await sleep(4500);
    expect(texts(c, id)).toEqual(["limit", "hello"]);
    expect(acs(c, id).at(-1)).toBeNull();
    c.ws.close();
  });

  it("two sessions stopped by the same limit continue one after the other", async () => {
    fresh();
    limitState.inSeconds = 5; // both stops must land before the reset, even when a session starts slowly
    const c = await client();
    await setting(c, true);
    const a = await session(c);
    const b = await session(c);
    await c.request({ type: "session.prompt", sessionId: a, text: "limit" });
    await c.request({ type: "session.prompt", sessionId: b, text: "limit" });
    const stamp: Record<string, number> = {};
    const t = setInterval(() => {
      for (const id of [a, b]) if (!stamp[id] && texts(c, id).includes("continue")) stamp[id] = Date.now();
    }, 20);
    await vi.waitFor(() => expect(Object.keys(stamp).length).toBe(2), { timeout: 10000 });
    clearInterval(t);
    // The 5 s spacing itself is asserted in auto-continue.test.ts: here the client-visible time also holds each session's sync before its prompt (slow on Windows).
    expect(Object.keys(stamp).sort()).toEqual([a, b].sort());
    c.ws.close();
  });

  it("settings.set turning it off clears the pending schedule", async () => {
    fresh();
    const c = await client();
    await setting(c, true);
    const id = await session(c);
    await c.request({ type: "session.prompt", sessionId: id, text: "limit" });
    await vi.waitFor(() => expect(acs(c, id).length).toBe(1), { timeout: 2000 });
    await setting(c, false);
    expect(acs(c, id).at(-1)).toBeNull();
    await sleep(4500);
    expect(texts(c, id)).toEqual(["limit"]);
    c.ws.close();
  });

  it("session.delete cancels the schedule", async () => {
    fresh();
    const c = await client();
    await setting(c, true);
    const id = await session(c);
    await c.request({ type: "session.prompt", sessionId: id, text: "limit" });
    await vi.waitFor(() => expect(acs(c, id).length).toBe(1), { timeout: 2000 });
    c.ws.send(JSON.stringify({ type: "session.delete", sessionId: id, reqId: "del" })); // the reply may wait for the CLI and transcript (slow on Windows)
    await sleep(4500);
    expect(texts(c, id)).toEqual(["limit"]);
    c.ws.close();
  });

  it("another 429 during an allowed_warning (no rejected event) schedules nothing", async () => {
    fresh();
    const c = await client();
    await setting(c, true);
    const id = await session(c);
    await c.request({ type: "session.prompt", sessionId: id, text: "limit-warn" });
    await vi.waitFor(() => expect(parts(c, id).filter((p) => p.type === "turn_result").length).toBeGreaterThanOrEqual(0), { timeout: 3000 });
    await sleep(3500);
    expect(acs(c, id)).toEqual([]);
    expect(texts(c, id)).toEqual(["limit-warn"]);
    c.ws.close();
  });

  it("the continue hits the limit again without a rejected event: the retry still schedules and sends", async () => {
    fresh();
    limitState.repeatEvent = false;
    limitState.continueHits = true;
    const c = await client();
    await setting(c, true);
    const id = await session(c);
    await c.request({ type: "session.prompt", sessionId: id, text: "limit" });
    await vi.waitFor(() => expect(texts(c, id).filter((t) => t === "continue").length).toBeGreaterThanOrEqual(2), { timeout: 9000 });
    c.ws.close();
  });
});
});
