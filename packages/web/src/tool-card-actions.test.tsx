// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi, describe } from "vitest";
import { ToolCard } from "./tool-card.tsx";
import { AllowDeniedContext, AlwaysAllowDeniedContext, LocalSettingsFileContext, BackgroundShellContext } from "./viewer.ts";
import type { ToolCall } from "./store.ts";

const call = (over: Partial<ToolCall> = {}): ToolCall =>
  ({ type: "tool_call", id: "t1", toolUseId: "t1", tool: "Bash", input: { command: "git push --force" }, status: "denied", denial: { by: "classifier", reason: "[Git Destructive]" }, ...over }) as ToolCall;

const el = document.createElement("div");
document.body.append(el);
const root = createRoot(el);
afterEach(() => act(() => root.render(<></>)));

const render = (c: ToolCall, handler?: (id: string) => Promise<unknown>) =>
  act(async () =>
    root.render(
      <AllowDeniedContext value={handler}>
        <ToolCard call={c} />
      </AllowDeniedContext>,
    ),
  );
const button = () => el.querySelector<HTMLButtonElement>('[data-testid="allow-and-retry"]');
const click = () => act(async () => void button()!.click());

it("shows Allow and retry only on a classifier-denied call, with a handler", async () => {
  const h = async () => {};
  await render(call(), h);
  expect(button()?.textContent).toBe("Allow and retry");
  await render(call({ denial: undefined }), h);
  expect(button()).toBeNull();
  await render(call({ status: "running" }), h);
  expect(button()).toBeNull();
  await render(call({ status: "error" }), h);
  expect(button()).toBeNull();
  await render(call());
  expect(button()).toBeNull();
});

it("a click sends the call's id, disables the button while the request runs, then waits for the daemon's allowed mark", async () => {
  let done!: () => void;
  const h = vi.fn(() => new Promise<void>((r) => (done = r)));
  await render(call(), h);
  await click();
  expect(h).toHaveBeenCalledWith("t1");
  expect(button()!.disabled).toBe(true);
  await act(async () => done());
  await render(call({ denial: { by: "classifier", reason: "[Git Destructive]", allowed: true } }), h);
  expect(button()!.textContent).toBe("Allowed once");
  expect(button()!.disabled).toBe(true);
});

it("a rejected request shows an alert and re-enables the button", async () => {
  await render(call(), async () => {
    throw new Error("no such call");
  });
  await click();
  expect(el.querySelector('[role="alert"]')?.textContent).toContain("no such call");
  expect(button()!.disabled).toBe(false);
});

it("the body names the auto mode and the reason", async () => {
  await render(call());
  expect(el.querySelector('[data-testid="auto-mode-denial"]')?.textContent).toBe("Denied by auto mode: [Git Destructive]");
  await render(call({ denial: { by: "classifier" } }));
  expect(el.querySelector('[data-testid="auto-mode-denial"]')?.textContent).toBe("Denied by auto mode");
  await render(call({ denial: undefined }));
  expect(el.querySelector('[data-testid="auto-mode-denial"]')).toBeNull();
});

it("the button is at least 44px high below md (touch class) and visibly focusable", async () => {
  await render(call(), async () => {});
  expect(button()!.className).toContain("max-md:min-h-11");
  expect(button()!.className).toContain("focus-visible:outline-2");
});

describe("always-allow", () => {
  type Always = (id: string, scope: "session" | "local") => Promise<unknown>;
  const call = (over: Partial<ToolCall> = {}): ToolCall =>
    ({
      type: "tool_call",
      id: "t1",
      toolUseId: "t1",
      tool: "Bash",
      input: { command: "git push --force origin main" },
      status: "denied",
      denial: { by: "classifier", reason: "[Git Destructive]", rule: "Bash(git push --force origin main)" },
      ...over,
    }) as ToolCall;

  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  afterEach(() => act(() => root.render(<></>)));

  const render = (c: ToolCall, always?: Always, allow: (id: string) => Promise<unknown> = async () => {}, file?: () => Promise<string>) =>
    act(async () =>
      root.render(
        <AllowDeniedContext value={allow}>
          <AlwaysAllowDeniedContext value={always}>
            <LocalSettingsFileContext value={file}>
              <ToolCard call={c} />
            </LocalSettingsFileContext>
          </AlwaysAllowDeniedContext>
        </AllowDeniedContext>,
      ),
    );
  const q = (id: string) => el.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const click = (id: string) => act(async () => void q(id)!.click());

  it("shows Always allow next to Allow and retry, only with a handler, on a classifier denial not allowed yet", async () => {
    const h = async () => {};
    await render(call(), h);
    expect(q("always-allow")?.textContent).toBe("Always allow");
    expect(q("allow-and-retry")).not.toBeNull();
    await render(call(), undefined);
    expect(q("always-allow")).toBeNull();
    await render(call({ denial: undefined }), h);
    expect(q("always-allow")).toBeNull();
    await render(call({ denial: { by: "classifier", rule: "Bash(x)", allowed: true } }), h);
    expect(q("always-allow")).toBeNull();
    expect(q("allow-and-retry")?.textContent).toBe("Allowed once");
  });

  it("a denied step inside an inline task shows the reason but no Allow and retry or Always allow; one inside a normal subagent keeps both (GH-791)", async () => {
    const h = async () => {};
    const inlineCall = { type: "tool_call", id: "i1", toolUseId: "i1", tool: "mcp__claude-ui__inline_task", input: { text: "x" }, status: "running" } as ToolCall;
    const step = call({ id: "s1", toolUseId: "s1", parentId: "i1" });
    await act(async () =>
      root.render(
        <AllowDeniedContext value={h}>
          <AlwaysAllowDeniedContext value={async () => {}}>
            <ToolCard call={inlineCall} awaiting run={{ steps: <ToolCard call={step} />, stepCount: 1, hasParts: true }} />
          </AlwaysAllowDeniedContext>
        </AllowDeniedContext>,
      ),
    );
    expect(el.textContent).toContain("[Git Destructive]");
    expect(q("allow-and-retry")).toBeNull();
    expect(q("always-allow")).toBeNull();
    // The same step under a subagent (parentId, no inline run around it).
    await render(call({ parentId: "agent-1" }), h);
    expect(q("allow-and-retry")).not.toBeNull();
    expect(q("always-allow")).not.toBeNull();
  });

  it("opens an inline panel with the exact rule, and Cancel closes it", async () => {
    await render(call(), async () => {});
    expect(q("always-allow-panel")).toBeNull();
    await click("always-allow");
    expect(q("always-allow")!.getAttribute("aria-expanded")).toBe("true");
    expect(q("always-allow-rule")?.textContent).toBe("Bash(git push --force origin main)");
    expect(q("always-allow-session")?.textContent).toBe("This session");
    expect(q("always-allow-local")?.textContent).toBe("This project");
    await click("always-allow-cancel");
    expect(q("always-allow-panel")).toBeNull();
  });

  it("a scope button sends the call id and the scope, and disables both while it runs", async () => {
    let done!: () => void;
    const h = vi.fn<Always>(() => new Promise<void>((r) => (done = r)));
    await render(call(), h);
    await click("always-allow");
    await click("always-allow-local");
    expect(h).toHaveBeenCalledWith("t1", "local");
    expect((q("always-allow-session") as HTMLButtonElement).disabled).toBe(true);
    expect((q("always-allow-local") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => done());
    expect(q("always-allow-panel")).toBeNull();
    await click("always-allow");
    await click("always-allow-session");
    expect(h).toHaveBeenLastCalledWith("t1", "session");
  });

  it("a rejection shows an alert; auto mode ignoring the rule names the rule and the reason", async () => {
    await render(call(), async () => {
      throw Object.assign(new Error("Claude Code drops this kind of rule in auto mode."), { code: "ignored_in_auto" });
    });
    await click("always-allow");
    await click("always-allow-session");
    const alert = el.querySelector('[role="alert"]')!;
    expect(alert.getAttribute("data-testid")).toBe("always-allow-error");
    expect(alert.textContent).toBe("Not saved: auto mode ignores the rule Bash(git push --force origin main). Claude Code drops this kind of rule in auto mode.");
    expect(q("allow-and-retry") && (q("allow-and-retry") as HTMLButtonElement).disabled).toBe(false);
    await render(call(), async () => {
      throw Object.assign(new Error("cannot write x"), { code: "settings_write_failed" });
    });
    await click("always-allow-local");
    expect(q("always-allow-error")?.textContent).toBe("Could not save: cannot write x");
  });

  it("after Always allow the header shows one disabled label per scope", async () => {
    const h = async () => {};
    await render(call({ denial: { by: "classifier", rule: "Bash(x)", allowed: true, always: "session" } }), h);
    expect(q("always-allowed")?.textContent).toBe("Always allowed (session)");
    expect((q("always-allowed") as HTMLButtonElement).disabled).toBe(true);
    expect(q("always-allow")).toBeNull();
    expect(q("allow-and-retry")).toBeNull();
    await render(call({ denial: { by: "classifier", rule: "Bash(x)", allowed: true, always: "local" } }), h);
    expect(q("always-allowed")?.textContent).toBe("Always allowed (project)");
  });

  it("a call without a rule says why, with no scope buttons", async () => {
    const h = async () => {};
    await render(call({ tool: "Monitor", input: {}, denial: { by: "classifier" } }), h);
    await click("always-allow");
    expect(q("always-allow-unavailable")?.textContent).toBe("Always allow is not available for Monitor calls: auto mode ignores these rules.");
    expect(q("always-allow-session")).toBeNull();
    await click("always-allow-cancel");
    await render(call({ tool: "Skill", input: {}, denial: { by: "classifier" } }), h);
    await click("always-allow");
    expect(q("always-allow-unavailable")?.textContent).toBe("Always allow is not available for Skill calls: no exact rule fits this call.");
  });

  it("the project hint names the file the daemon writes, once known", async () => {
    const h = async () => {};
    await render(call(), h, undefined, async () => "/home/me/main-checkout/.claude/settings.local.json");
    await click("always-allow");
    expect(q("always-allow-local-hint")?.textContent).toBe("This project saves to /home/me/main-checkout/.claude/settings.local.json");
    await render(call(), h, undefined, async () => {
      throw new Error("x");
    });
    await click("always-allow-cancel");
    await click("always-allow");
    expect(q("always-allow-local-hint")?.textContent).toBe("This project saves to the local settings file of the repository (.claude/settings.local.json)");
  });

  it("a failure after the rule was saved says so and names what failed", async () => {
    await render(call(), async () => {
      throw Object.assign(new Error("CLI closed"), { code: "rule_saved" });
    });
    await click("always-allow");
    await click("always-allow-local");
    expect(q("always-allow-error")?.textContent).toBe("The rule Bash(git push --force origin main) was saved, but the call was not retried: CLI closed");
  });
});

describe("background-shell", () => {
  const call = (over: Partial<ToolCall> = {}): ToolCall =>
    ({ type: "tool_call", id: "t1", toolUseId: "t1", tool: "Bash", input: { command: "sleep 60" }, status: "running", shell: "foreground", ...over }) as ToolCall;

  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  afterEach(() => act(() => root.render(<></>)));

  const render = (c: ToolCall, handler?: (id: string) => Promise<unknown>) =>
    act(async () =>
      root.render(
        <BackgroundShellContext value={handler}>
          <ToolCard call={c} />
        </BackgroundShellContext>,
      ),
    );
  const button = () => el.querySelector<HTMLButtonElement>('[data-testid="run-in-background"]');

  it("Run in background shows only on a running Bash call the CLI runs in the foreground", async () => {
    const h = async () => {};
    await render(call(), h);
    expect(button()).not.toBeNull();
    for (const c of [
      call({ status: "done" }),
      call({ shell: "background" }),
      call({ shell: undefined, input: { command: "x", run_in_background: true } }),
      call({ shell: undefined }),
      call({ tool: "Read", input: { file_path: "/a" } }),
    ]) {
      await render(c, h);
      expect(button()).toBeNull();
    }
    await render(call());
    expect(button()).toBeNull();
  });

  it("Run in background sends the call's toolUseId and waits; a failed request shows its error and enables the button again", async () => {
    let fail!: (e: Error) => void;
    const handler = vi.fn(() => new Promise<unknown>((_, r) => (fail = r)));
    await render(call(), handler);
    await act(async () => button()!.click());
    expect(handler).toHaveBeenCalledWith("t1");
    expect(button()!.disabled).toBe(true);
    await act(async () => fail(new Error("no foreground Bash call with that ID runs")));
    expect(el.querySelector('[role="alert"]')!.textContent).toContain("no foreground Bash call with that ID runs");
    expect(button()!.disabled).toBe(false);
  });

  it("a failed move's error does not show once the call has ended", async () => {
    await render(call(), async () => Promise.reject(new Error("boom")));
    await act(async () => button()!.click());
    expect(el.querySelector('[role="alert"]')).not.toBeNull();
    await render(call({ status: "done" }), async () => {});
    expect(el.querySelector('[role="alert"]')).toBeNull();
  });

  it("Run in background shows on a subagent's running foreground Bash call (GH-492)", async () => {
    const handler = vi.fn(async () => {});
    await render(call({ parentId: "agent1" }), handler);
    expect(button()).not.toBeNull();
    await act(async () => button()!.click());
    expect(handler).toHaveBeenCalledWith("t1");
  });
});
