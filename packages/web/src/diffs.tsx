import type * as Pierre from "@pierre/diffs";
import { createElement, lazy, useEffect, useState } from "react";

/**
 * @pierre/diffs (its renderer, parser and Shiki grammars, ~530 KB) is a separate chunk: the app loads it with the first diff
 * that is drawn (tool card, Changes tab, viewer compare), not with the entry. The themes of code-palette.ts register as the
 * library loads, so they are in place before any diff renders.
 */
let loaded: typeof Pierre | undefined;
let pending: Promise<typeof Pierre> | undefined;
const listeners = new Set<() => void>();

export function loadPierre(): Promise<typeof Pierre> {
  return (pending ??= Promise.all([import("@pierre/diffs"), import("./code-palette.ts")]).then(
    ([pierre, palette]) => {
      palette.registerDiffThemes(pierre.registerCustomTheme);
      loaded = pierre;
      for (const l of listeners) l();
      return pierre;
    },
    (e) => {
      pending = undefined;
      throw e;
    },
  ));
}

/** A failed chunk load tries again after this long (a plain `lazy`/effect would give up for good). */
const CHUNK_RETRY_MS = 5_000;

/** The library once it has loaded (undefined before): starts the load on first use and re-renders when done. */
export function usePierre(): typeof Pierre | undefined {
  const [, bump] = useState(0);
  useEffect(() => {
    if (loaded) return;
    const l = () => bump((n) => n + 1);
    listeners.add(l);
    // A failed load retries (loadPierre resets its own pending): without that, this hook stayed undefined — the
    // Changes tab kept its skeletons — until the component happened to remount.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const attempt = () => {
      void loadPierre().catch(() => {
        timer = setTimeout(attempt, CHUNK_RETRY_MS);
      });
    };
    attempt();
    return () => {
      listeners.delete(l);
      if (timer !== undefined) clearTimeout(timer);
    };
  }, []);
  return loaded;
}

/** The diff components, loaded on first render: draw them inside a `Suspense` whose fallback has the diff's final size. */
// `lazy` drops the components' generics (annotation type), so they are typed as the library's own.
type React_ = typeof import("@pierre/diffs/react");

/** A failed chunk fetch (an offline blip) is not the end: a plain `lazy` caches the rejected payload forever, and the next
 * diff render then threw — with no error boundary anywhere in the app, that unmounted the whole tree (a white screen).
 * On failure the lazy payload becomes a wrapper that keeps retrying the load (which never rejects) and swaps itself for
 * the real component once it arrives. */
function lazyDiff(pick: (m: React_) => React.ComponentType<any>) {
  const Retry = (props: Record<string, unknown>) => {
    const [real, setReal] = useState<React.ComponentType<Record<string, unknown>> | undefined>(undefined);
    useEffect(() => {
      let alive = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const attempt = () => {
        loadPierre()
          .then(() => import("@pierre/diffs/react"))
          .then((m) => {
            if (alive) setReal(pick(m) as React.ComponentType<Record<string, unknown>>);
          })
          .catch(() => {
            if (alive) timer = setTimeout(attempt, CHUNK_RETRY_MS);
          });
      };
      attempt();
      return () => {
        alive = false;
        clearTimeout(timer);
      };
    }, []);
    return real ? createElement(real, props) : <DiffSkeleton rows={6} />;
  };
  return lazy(async () => {
    try {
      await loadPierre();
      return { default: pick(await import("@pierre/diffs/react")) };
    } catch {
      return { default: Retry };
    }
  });
}
export const MultiFileDiff = lazyDiff((m) => m.MultiFileDiff) as unknown as React_["MultiFileDiff"];
export const PierreFileDiff = lazyDiff((m) => m.FileDiff) as unknown as React_["FileDiff"];

/** Row height of the diff view (13px mono on 20px lines, 8px above and below; DIFF_OPTIONS) and its file header. */
const ROW = 20;
const PAD = 16;
const HEADER = 36;

/** Fallback of a diff while its chunk loads: a box of about the diff's size, so the rows below do not jump when it draws. */
export function DiffSkeleton({ rows, header = true, className }: { rows: number; header?: boolean; className?: string }) {
  return <div aria-hidden="true" className={className} data-testid="diff-skeleton" style={{ height: rows * ROW + PAD + (header ? HEADER : 0) }} />;
}
