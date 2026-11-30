import { DEFAULT_ENGINE, LOCAL_SIDE, type Engine, type ModelInfo } from "@claude-ui/protocol";
import { numberFormat } from "./i18n.ts";

export function tokenWindowLabel(tokens: number): string {
  const format = numberFormat({ maximumFractionDigits: 1 });
  if (tokens >= 1_000_000) return `${format.format(tokens / 1_000_000)}M`;
  if (tokens >= 1_000) return `${format.format(tokens / 1_000)}K`;
  return format.format(tokens);
}

/** The engine and host own the list. OpenCode can also load different providers per project. */
export type ModelSource = { engine: Engine; side?: string; cwd?: string };
type State = { lists: Record<string, ModelInfo[] | undefined>; errors: Record<string, string> };

const NO_MODELS: ModelInfo[] = [];

export const profileDefaultModel = (models: readonly ModelInfo[]) => models.find((m) => m.value !== "default" && m.profileDefault);
export const selectableModels = (models: ModelInfo[]) => profileDefaultModel(models) ? models.filter((m) => m.value !== "default") : models;

export function createModelCatalogue({ fetch }: { fetch(engine: Engine, cwd?: string, side?: string): Promise<ModelInfo[]> }) {
  let state: State = { lists: {}, errors: {} };
  const requested = new Map<string, object>();
  const listeners = new Set<() => void>();
  const set = (next: State) => ((state = next), listeners.forEach((l) => l()));
  const scope = (engine: Engine, side?: string) => side === undefined ? `${engine}\0` : `${engine}\0${side}\0`;
  const keyOf = (src: ModelSource) => scope(src.engine, src.side ?? LOCAL_SIDE) + (src.engine === DEFAULT_ENGINE ? "" : src.cwd ?? "");
  const without = <T>(rec: Record<string, T>, drop: (k: string) => boolean): Record<string, T> => Object.fromEntries(Object.entries(rec).filter(([k]) => !drop(k)));

  const load = (src: ModelSource) => {
    const key = keyOf(src);
    if (requested.has(key)) return;
    const loadId = {};
    requested.set(key, loadId);
    const side = src.side === LOCAL_SIDE ? undefined : src.side;
    const cwd = src.engine === DEFAULT_ENGINE && !side ? undefined : src.cwd;
    fetch(src.engine, cwd, side).then(
      (models) => { if (requested.get(key) === loadId) set({ lists: { ...state.lists, [key]: models }, errors: without(state.errors, (k) => k === key) }); },
      (e: Error) => {
        if (requested.get(key) !== loadId) return;
        if (e.message !== "disconnected") set({ ...state, errors: { ...state.errors, [key]: e.message } });
      },
    );
  };
  return {
    list: (src: ModelSource) => state.lists[keyOf(src)] ?? NO_MODELS,
    /** Why the list failed to load. */
    error: (src: ModelSource) => state.errors[keyOf(src)],
    load,
    retry: (src: ModelSource) => {
      const key = keyOf(src);
      requested.delete(key);
      set({ ...state, errors: without(state.errors, (k) => k === key) });
      load(src);
    },
    reconnected: () => {
      requested.clear();
      set({ lists: {}, errors: {} });
    },
    /** Drop replies for the previous provider set, including replies still in flight. */
    providersChanged: (engine: Engine, side?: string) => {
      const prefix = scope(engine, side);
      const of = (k: string) => k.startsWith(prefix);
      for (const k of requested.keys()) if (of(k)) requested.delete(k);
      set({ lists: without(state.lists, of), errors: without(state.errors, of) });
    },
    subscribe: (l: () => void) => (listeners.add(l), () => void listeners.delete(l)),
    snapshot: () => state,
  };
}
export type ModelCatalogue = ReturnType<typeof createModelCatalogue>;
