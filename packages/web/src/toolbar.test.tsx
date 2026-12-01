// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi, describe } from "vitest";
import { Chooser, effortOptions, modesOf, ModelChooser, ModelFooter, sendHint, agentLabel, nextAgent, PromptToolbar } from "./toolbar.tsx";
import { ALL_CAPABILITIES, PERMISSION_MODES, type ModelInfo, type EngineCapabilities } from "@claude-ui/protocol";

Element.prototype.scrollIntoView ??= () => {};

const items = [
  { value: "ask", label: "Ask" },
  { value: "plan", label: "Plan" },
  { value: "dont", label: "Don't ask" },
];
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => root?.unmount());

const mount = async (value: string, onChange = vi.fn(), list = items) => {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const show = (v: string, l = list) => act(async () => root!.render(<Chooser label="Mode" value={v} items={l} onChange={onChange} testId="c" />));
  await show(value);
  const trigger = () => el.querySelector<HTMLElement>('[data-testid="c"]')!;
  return { onChange, show, trigger };
};

it("typeahead on a closed trigger commits the matching item", async () => {
  const { onChange, trigger } = await mount("ask");
  // Opened once: Base UI has registered the items (a closed picker that was never opened has none to match).
  await act(async () => trigger().click());
  await act(async () => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await act(async () => new Promise((r) => setTimeout(r, 50)));
  trigger().focus();
  await act(async () => void trigger().dispatchEvent(new KeyboardEvent("keydown", { key: "p", bubbles: true, cancelable: true })));
  expect(onChange).toHaveBeenCalledWith("plan");
});

it("items that drop the current value do not reset it to the mounted value (Base UI reason none, no key press)", async () => {
  const withAuto = [...items, { value: "auto", label: "Auto mode" }];
  const { onChange, show, trigger } = await mount("dont", undefined, withAuto);
  // Opened once: Base UI has registered the items.
  await act(async () => trigger().click());
  await act(async () => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await show("auto", withAuto);
  // A model switch drops Auto mode from the items for a render; Base UI resets to the value it mounted with ("dont").
  await show("auto", items);
  expect(onChange).not.toHaveBeenCalled();
});

it("GH-656: consecutive items of one group sit under a muted, non-selectable label", async () => {
  const grouped = [
    { value: "a", label: "A", group: "Acme" },
    { value: "b", label: "B", group: "Acme" },
    { value: "c", label: "C", group: "Beta" },
    { value: "d", label: "D" },
  ];
  const { trigger } = await mount("a", vi.fn(), grouped);
  await act(async () => trigger().click());
  const labels = [...document.querySelectorAll('[data-slot="select-label"]')];
  expect(labels.map((l) => l.textContent)).toEqual(["Acme", "Beta"]);
  expect(labels.every((l) => l.closest('[role="option"]') === null && l.className.includes("text-xs text-muted-foreground"))).toBe(true);
  expect(document.querySelectorAll('[data-slot="select-group"] [role="option"]')).toHaveLength(3);
  expect(document.querySelectorAll('[role="option"]')).toHaveLength(4);
});

describe("engine-caps", () => {
  const models: ModelInfo[] = [
    { value: "m", displayName: "M", description: "", supportsEffort: true, supportedEffortLevels: ["low", "high"], supportsAutoMode: true },
    { value: "n", displayName: "N", description: "" },
  ];

  describe("modesOf", () => {
    it("without flags follows the model's auto support and the offered bypass", () => {
      expect(modesOf(["default"], "m", [])).toEqual(["default"]);
      expect(modesOf(["default", "bypassPermissions"], "m", models)).toEqual(PERMISSION_MODES);
      expect(modesOf(["default"], "n", models)).toEqual(PERMISSION_MODES.filter((x) => x !== "auto" && x !== "bypassPermissions"));
    });
    it("lists only the modes of the session's Engine", () => {
      const permissionModes = ["default" as const, "plan" as const, "acceptEdits" as const, "bypassPermissions" as const];
      const got = modesOf(["default", "bypassPermissions"], "m", models, { ...ALL_CAPABILITIES, permissionModes });
      expect(got).toEqual(permissionModes);
      expect(got).not.toContain("auto");
      expect(got).not.toContain("dontAsk");
    });
  });

  describe("effortOptions", () => {
    it("lists the model's levels, none when the Engine has no effort", () => {
      expect(effortOptions(models, "m")).toEqual(["default", "low", "high"]);
      expect(effortOptions(models, "m", { ...ALL_CAPABILITIES, effort: false })).toEqual([]);
    });
  });
});

describe("model-chooser", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as never;
  Element.prototype.scrollIntoView ??= () => {};

  const many = [
    { value: "acme/alpha", label: "Alpha Pro", group: "Acme" },
    { value: "acme/beta", label: "Beta", group: "Acme" },
    { value: "zen/gamma", label: "Gamma", group: "Zenith AI" },
    { value: "zen/delta", label: "Delta", group: "Zenith AI" },
    { value: "m5", label: "Model 5" },
    { value: "m6", label: "Model 6" },
    { value: "m7", label: "Model 7" },
    { value: "m8", label: "Model 8" },
    { value: "m9", label: "Model 9" },
  ];
  let root: ReturnType<typeof createRoot> | undefined;
  afterEach(() => root?.unmount());

  const mount = async (items = many, onChange = vi.fn(), footer?: (close: () => void) => React.ReactNode) => {
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(<ModelChooser label="Model" value="acme/beta" items={items} onChange={onChange} testId="m" footer={footer} />));
    await act(async () => el.querySelector<HTMLElement>('[data-testid="m"]')!.click());
    return onChange;
  };
  const search = () => document.querySelector<HTMLInputElement>('input[type="search"], input[role="combobox"]');
  const type = async (text: string) => {
    const input = search()!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const options = () => [...document.querySelectorAll('[role="option"]')].map((o) => o.textContent);
  const labels = () => [...document.querySelectorAll('[data-slot="select-label"]')].map((o) => o.textContent);

  it("a long model list has a search field that filters by model name", async () => {
    await mount();
    expect(search()).not.toBeNull();
    expect(options()).toHaveLength(9);
    await type("alp");
    expect(options()).toEqual(["Alpha Pro"]);
  });

  it("matches the model id and the provider name, case-insensitively, and hides groups without a match", async () => {
    await mount();
    await type("ZEN/");
    expect(options()).toEqual(["Gamma", "Delta"]);
    expect(labels()).toEqual(["Zenith AI"]);
    await type("acme");
    expect(options()).toEqual(["Alpha Pro", "Beta"]);
    expect(labels()).toEqual(["Acme"]);
  });

  it("shows a message when nothing matches", async () => {
    await mount();
    await type("nope");
    expect(options()).toEqual([]);
    expect(document.body.textContent).toContain("No models match");
  });

  it("picking a filtered model reports it", async () => {
    const onChange = await mount();
    await type("gam");
    await act(async () => document.querySelector<HTMLElement>('[role="option"]')!.click());
    expect(onChange).toHaveBeenCalledWith("zen/gamma");
  });

  it("a short list has no search field", async () => {
    await mount(many.slice(0, 3));
    expect(search()).toBeNull();
    expect(options()).toHaveLength(3);
  });

  it("shows the context badge in a small list and searches by context in a long list", async () => {
    const items = [{ ...many[0]!, badge: "1M" }, ...many.slice(1)];
    await mount(items.slice(0, 3));
    expect(options().filter((option) => option?.includes("1M"))).toHaveLength(1);
    await act(async () => root!.unmount());
    await mount(items);
    await type("1m");
    expect(options()).toEqual([expect.stringContaining("Alpha Pro")]);
    expect(options()[0]).toContain("1M");
  });

  const withFooter = (onConnect = vi.fn()) => (close: () => void) => <ModelFooter error="499" onRetry={() => {}} onConnect={onConnect} close={close} />;
  const footerEl = () => document.querySelector<HTMLElement>('[data-slot="select-footer"]');

  it("GH-679 + GH-680: the search field and the pinned footer show together, and filtering keeps the footer", async () => {
    await mount(many, vi.fn(), withFooter());
    expect(search()).not.toBeNull();
    const popup = document.querySelector<HTMLElement>('[role="listbox"]')!.closest<HTMLElement>('[class*="overflow-hidden"]')!;
    expect(footerEl()!.parentElement).toBe(popup);
    expect(document.querySelector('[role="listbox"]')!.contains(footerEl())).toBe(false);
    expect(footerEl()!.querySelector('[data-testid="models-connect"]')).not.toBeNull();
    expect(footerEl()!.querySelector('[role="alert"]')).not.toBeNull();
    await type("gam");
    expect(options()).toEqual(["Gamma"]);
    expect(footerEl()!.querySelector('[data-testid="models-connect"]')).not.toBeNull();
    await type("nope");
    expect(options()).toEqual([]);
    expect(document.body.textContent).toContain("No models match");
    expect(footerEl()!.querySelector('[data-testid="models-connect"]')).not.toBeNull();
  });

  it("the footer's Connect closes the picker and calls back; a short list keeps the footer without a search field", async () => {
    const onConnect = vi.fn();
    await mount(many, vi.fn(), withFooter(onConnect));
    const trigger = document.querySelector<HTMLElement>('[data-testid="m"]')!;
    await act(async () => footerEl()!.querySelector<HTMLElement>('[data-testid="models-connect"]')!.click());
    expect(onConnect).toHaveBeenCalledTimes(1);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    await act(async () => root!.unmount());
    document.body.innerHTML = "";
    await mount(many.slice(0, 3), vi.fn(), withFooter());
    expect(search()).toBeNull();
    expect(footerEl()!.querySelector('[data-testid="models-connect"]')).not.toBeNull();
  });

  const press = async (key: string) => {
    await act(async () => {
      search()!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    });
  };

  it("the keyboard picks a filtered model with ArrowDown and Enter, and Escape closes the picker without a pick", async () => {
    const onChange = await mount();
    const trigger = document.querySelector<HTMLElement>('[data-testid="m"]')!;
    await type("gam");
    await press("ArrowDown");
    await press("Enter");
    expect(onChange).toHaveBeenCalledWith("zen/gamma");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    onChange.mockClear();
    await act(async () => trigger.click());
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    await press("Escape");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("model-footer", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as never;
  Element.prototype.scrollIntoView ??= () => {};

  let el: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  afterEach(() => (act(() => root.unmount()), el.remove(), (document.body.innerHTML = "")));
  const mount = async (node: React.ReactNode) => {
    el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root.render(node));
  };
  const items = ["a", "b", "c", "d", "e"].map((v) => ({ value: v, label: v.toUpperCase(), group: "G" }));

  it("a Chooser footer sits after the items, is not an option and closes the popup through close()", async () => {
    const onConnect = vi.fn();
    await mount(<Chooser label="Model" testId="m" value="a" onChange={() => {}} items={items} footer={(close) => <ModelFooter onRetry={() => {}} onConnect={onConnect} close={close} />} />);
    const trigger = el.querySelector<HTMLElement>('[data-testid="m"]')!;
    await act(async () => trigger.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(document.querySelectorAll('[role="option"]')).toHaveLength(5);
    const connect = document.querySelector<HTMLElement>('[data-testid="models-connect"]')!;
    expect(connect.closest('[role="option"]')).toBeNull();
    await act(async () => connect.click());
    expect(onConnect).toHaveBeenCalledTimes(1);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("ModelFooter: the error line with role=alert and Retry only when an error is set", async () => {
    const onRetry = vi.fn();
    await mount(<ModelFooter onRetry={onRetry} onConnect={() => {}} close={() => {}} />);
    expect(el.querySelector('[role="alert"]')).toBeNull();
    expect(el.querySelector('[data-testid="models-retry"]')).toBeNull();
    await act(async () => root.render(<ModelFooter error="499" onRetry={onRetry} onConnect={() => {}} close={() => {}} />));
    expect(el.querySelector('[role="alert"]')!.textContent).toBe("Models could not be loaded: 499");
    await act(async () => el.querySelector<HTMLElement>('[data-testid="models-retry"]')!.click());
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

describe("send-hint", () => {
  it("GH-443: the send hint of a queued shell command says it queues, never steer", () => {
    expect(sendHint({ steer: true, canQueue: true, queue: true, shell: true })).toMatch(/queue/i);
    expect(sendHint({ steer: true, canQueue: true, queue: true, shell: true })).not.toMatch(/steer|alt/i);
  });

  it("the send hint of a prompt names both actions; none without a queue or input", () => {
    expect(sendHint({ steer: true, canQueue: true, queue: false })).toMatch(/steer .*queue/);
    expect(sendHint({ steer: true, canQueue: true, queue: true })).toMatch(/queue .*steer/);
    expect(sendHint({ steer: true, canQueue: false, queue: false })).toBe("");
    expect(sendHint({ steer: false, canQueue: true, queue: false })).toBe("");
  });
});

describe("toolbar-agents", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as never;
  Element.prototype.scrollIntoView ??= () => {};

  const OPENCODE: EngineCapabilities = { ...ALL_CAPABILITIES, permissionModes: ["default", "acceptEdits", "bypassPermissions"], agents: true, effort: false };
  const AGENTS = [{ name: "build" }, { name: "plan", description: "Plans, does not edit" }, { name: "review", description: "Reviews code" }];
  let unmount = () => {};
  afterEach(() => unmount());

  const phone = (on: boolean) => {
    const mm = window.matchMedia;
    window.matchMedia = ((q: string) => ({ matches: on && q.includes("40rem"), media: q, addEventListener() {}, removeEventListener() {} })) as never;
    return () => void (window.matchMedia = mm);
  };

  async function render(over: Partial<ComponentProps<typeof PromptToolbar>> = {}) {
    const el = document.createElement("div");
    document.body.append(el);
    const root = createRoot(el);
    const props: ComponentProps<typeof PromptToolbar> = {
      models: [{ value: "default", displayName: "Default (recommended)", description: "" }],
      caps: OPENCODE,
      model: "default",
      onModel: () => {},
      effort: "default",
      onEffort: () => {},
      mode: "default",
      modes: ["default", "acceptEdits"],
      onMode: () => {},
      agent: "plan",
      agentList: AGENTS,
      onAgent: () => {},
      onAttach: () => {},
      state: "idle",
      hasInput: false,
      onSend: () => {},
      onStop: () => {},
      onFocusLost: () => {},
      ...over,
    };
    await act(async () => root.render(<PromptToolbar {...props} />));
    unmount = () => (root.unmount(), el.remove());
    return { el, $: (id: string) => el.querySelector<HTMLElement>(`[data-testid="${id}"]`) };
  }
  const options = () => [...document.querySelectorAll<HTMLElement>("[role=option]")];

  it("nextAgent wraps around and starts at the first for an unknown agent", () => {
    expect(nextAgent(["build", "plan", "review"], "build")).toBe("plan");
    expect(nextAgent(["build", "plan", "review"], "review")).toBe("build");
    expect(nextAgent(["build", "plan"], "gone")).toBe("build");
    expect(nextAgent([], "build")).toBe("build");
    expect(agentLabel("review")).toBe("Review");
  });

  it("an Engine with agents shows the agent chooser before the permission chooser", async () => {
    const { $ } = await render();
    const agent = $("agent-select")!;
    expect(agent.compareDocumentPosition($("mode-select")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(agent.textContent).toContain("Plan");
    expect(agent.getAttribute("aria-label")).toBe("Plan, Agent (Shift+Tab)");
    expect($("mode-select")!.getAttribute("aria-label")).not.toContain("Shift+Tab");
  });

  it("picking an agent calls onAgent; the options carry the agent's description", async () => {
    const onAgent = vi.fn();
    const { $ } = await render({ onAgent });
    await act(async () => $("agent-select")!.click());
    expect(options().map((o) => o.textContent)).toEqual(["Build", "Plan", "Review"]);
    expect(options().map((o) => o.getAttribute("title"))).toEqual([null, "Plans, does not edit", "Reviews code"]);
    await act(async () => options()[2]!.click());
    expect(onAgent).toHaveBeenCalledWith("review");
  });

  it("no agent chooser without the flag or without agents; the permission chooser keeps its shortcut then", async () => {
    const a = await render({ caps: { ...OPENCODE, agents: undefined } });
    expect(a.$("agent-select")).toBeNull();
    expect(a.$("mode-select")!.getAttribute("aria-label")).toContain("Shift+Tab");
    unmount();
    unmount();
    const c = await render({ caps: { ...OPENCODE, agents: undefined }, onAgent: undefined });
    expect(c.$("agent-select")).toBeNull();
  });

  it("GH-684: before the list arrives the chooser shows the current agent; after a failure it adds a Retry entry that asks again", async () => {
    const onRetryAgents = vi.fn();
    const onAgent = vi.fn();
    const a = await render({ agentList: undefined, agent: "build", onAgent });
    expect(a.$("agent-select")!.textContent).toContain("Build");
    await act(async () => a.$("agent-select")!.click());
    expect(options().map((o) => o.textContent)).toEqual(["Build"]);
    await act(async () => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    unmount();
    const b = await render({ agentList: [], agent: "plan", agentsFailed: true, onRetryAgents, onAgent });
    expect(b.$("agent-select")!.textContent).toContain("Plan");
    await act(async () => b.$("agent-select")!.click());
    expect(options().map((o) => o.textContent)).toEqual(["Plan", "Retry loading agents"]);
    await act(async () => options()[1]!.click());
    expect(onRetryAgents).toHaveBeenCalledTimes(1);
    expect(onAgent).not.toHaveBeenCalled();
  });

  it("the permission chooser of an OpenCode session offers no Plan mode", async () => {
    const { $ } = await render();
    await act(async () => $("mode-select")!.click());
    expect(options().map((o) => o.textContent)).toEqual(["Ask before edits", "Edit automatically"]);
  });

  it("phone: the settings chip reads Agent · Mode · Model and its popover starts with the agent chooser", async () => {
    const back = phone(true);
    try {
      const { $ } = await render();
      expect($("agent-select")).toBeNull();
      const chip = $("session-settings")!;
      expect(chip.textContent).toMatch(/^Plan · Ask · Default model/);
      expect(chip.getAttribute("aria-label")!.startsWith(chip.textContent!)).toBe(true);
      expect(chip.getAttribute("aria-label")).toContain("agent Plan");
      await act(async () => chip.click());
      const popup = document.querySelector<HTMLElement>('[data-testid="session-settings-popup"]')!;
      const first = popup.querySelector<HTMLElement>("[data-testid]")!;
      expect(first.getAttribute("data-testid")).toBe("agent-select");
    } finally {
      back();
    }
  });
});
