import { describe, expect, it, vi } from "vitest";
import type { ModelInfo } from "@claude-ui/protocol";
import { createModelCatalogue, selectableModels } from "./model-catalogue.ts";

const model = (value: string): ModelInfo => ({ value, displayName: value, description: "" });
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("model catalogue", () => {
  it("keeps OpenCode lists per project and invalidates only the changed host", async () => {
    const fetch = vi.fn(async (_engine: string, cwd?: string) => [model(cwd ?? "native")]);
    const catalogue = createModelCatalogue({ fetch });
    const here = { engine: "opencode" as const, cwd: "/a" };
    const there = { engine: "opencode" as const, cwd: "/b" };
    const remote = { engine: "opencode" as const, side: "s1", cwd: "/b" };
    const claude = { engine: "claude" as const };
    for (const source of [here, there, remote, claude]) catalogue.load(source);
    await tick();
    expect(catalogue.list(here)).toEqual([model("/a")]);
    expect(catalogue.list(there)).toEqual([model("/b")]);
    expect(catalogue.list(remote)).toEqual([model("/b")]);
    catalogue.providersChanged("opencode", "s1");
    expect(catalogue.list(here)).toEqual([model("/a")]);
    expect(catalogue.list(remote)).toEqual([]);
    expect(catalogue.list(claude)).toEqual([model("native")]);
    catalogue.load(remote);
    await tick();
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(fetch).toHaveBeenLastCalledWith("opencode", "/b", "s1");
  });

  it("never borrows Claude models from another host or applies a late reply after a profile switch", async () => {
    const pending: ((items: ModelInfo[]) => void)[] = [];
    const fetch = vi.fn((_engine, _cwd, side) => side ? new Promise<ModelInfo[]>((resolve) => pending.push(resolve)) : Promise.resolve([model("fable")]));
    const catalogue = createModelCatalogue({ fetch });
    const local = { engine: "claude" as const };
    const remote = { engine: "claude" as const, side: "s1", cwd: "/repo" };
    catalogue.load(local);
    await tick();
    catalogue.load(remote);
    expect(catalogue.list(remote)).toEqual([]);
    catalogue.providersChanged("claude", "s1");
    catalogue.load(remote);
    pending[1]!([model("active-gateway")]);
    pending[0]!([model("old-gateway")]);
    await tick();
    expect(catalogue.list(local)).toEqual([model("fable")]);
    expect(catalogue.list(remote)).toEqual([model("active-gateway")]);
  });

  it("hides the compatibility alias only for a configured endpoint", () => {
    const native = [model("default"), model("fable")];
    expect(selectableModels(native)).toBe(native);
    const chosen = { ...model("gateway"), profileDefault: true } as const;
    expect(selectableModels([{ ...chosen, value: "default" }, chosen])).toEqual([chosen]);
  });
});
