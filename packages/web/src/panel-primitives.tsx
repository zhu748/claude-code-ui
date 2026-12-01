// Shared lightweight panel UI primitives and layout persistence helpers.
// Kept in a leaf module so lazy-loaded panels (Files, Changes, Graph, Viewer, FileDialog) do not cross-import each other.
import type { RefObject } from "react";
import { Dialog } from "@base-ui/react/dialog";
import { XIcon } from "lucide-react";
import { useNarrow } from "@/lib/use-narrow.ts";
import { cn } from "@/lib/utils";
import type { Stats } from "./changes.ts";
import { t, useT } from "./i18n.ts";

export { useNarrow };

export type DiffStyle = "unified" | "split";
export type Kind = "A" | "D" | "M" | "R";

const KIND_KEY = { A: "files.changes.added", D: "files.changes.deleted", M: "files.changes.modified", R: "files.changes.renamed", U: "files.changes.untracked" } as const;
export const kindTitle = (k: keyof typeof KIND_KEY) => t(KIND_KEY[k]);
/** The badge letter of a row: untracked additions show `U`. */
export const badgeOf = (r: { kind: Kind; untracked?: boolean }) => (r.kind === "A" && r.untracked ? "U" : r.kind);
export const KIND_COLOR = { A: "text-success", D: "text-destructive", M: "text-info", R: "text-warning", U: "text-destructive" } as const;

// Diff style like OpenCode's review panel: split by default, the choice kept per browser; below md always unified.
const STYLE_KEY = "claude-ui.diffStyle";
export function loadStyle(): DiffStyle {
  try {
    return localStorage.getItem(STYLE_KEY) === "unified" ? "unified" : "split";
  } catch {
    return "split";
  }
}
export function saveStyle(s: DiffStyle) {
  try {
    localStorage.setItem(STYLE_KEY, s);
  } catch {
    // Storage blocked: the choice lasts while the panel is open.
  }
}

// File sidebar width after a drag, per browser; unset: OpenCode's 240px (200px in a narrow panel).
const LIST_WIDTH_KEY = "claude-ui.changesListWidth";
export function loadListWidth(key = LIST_WIDTH_KEY): number | undefined {
  try {
    const n = Number(localStorage.getItem(key));
    return n > 0 ? n : undefined;
  } catch {
    return undefined;
  }
}
export function saveListWidth(w: number | undefined, key = LIST_WIDTH_KEY) {
  try {
    if (w) localStorage.setItem(key, String(w));
    else localStorage.removeItem(key);
  } catch {
    // Storage blocked: the width lasts while the panel is open.
  }
}

/** Drag handle (or arrow keys) between the file sidebar and the diff; double click restores the default width. */
export function ListResizer({
  list,
  width,
  onResize,
  label,
  testId = "changes-list-resizer",
}: {
  list: RefObject<HTMLDivElement | null>;
  width: number | undefined;
  onResize: (w: number | undefined) => void;
  label?: string;
  testId?: string;
}) {
  useT();
  // 160px up to the panel width less 240px for the diff.
  const clamp = (w: number) => {
    const room = list.current?.parentElement?.clientWidth || Infinity;
    return Math.round(Math.max(160, Math.min(w, room - 240)));
  };
  const now = () => width ?? (list.current?.offsetWidth || 240);
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label ?? t("files.changes.resizeList")}
      aria-valuenow={now()}
      tabIndex={0}
      className="-ml-1 w-1 shrink-0 cursor-col-resize touch-none hover:bg-primary/30 focus-visible:bg-primary/30"
      data-testid={testId}
      onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
      onPointerMove={(e) => e.currentTarget.hasPointerCapture(e.pointerId) && list.current && onResize(clamp(e.clientX - list.current.getBoundingClientRect().left))}
      onDoubleClick={() => onResize(undefined)}
      onKeyDown={(e) => {
        const d = { ArrowLeft: -32, ArrowRight: 32 }[e.key];
        if (d) (e.preventDefault(), onResize(clamp(now() + d)));
      }}
    />
  );
}

export function StatsText({ stats }: { stats: Stats }) {
  return (
    <span className="shrink-0 font-mono text-xs" data-testid="change-stats">
      <span className="text-success">+{stats.added}</span>
      <span className="ml-1 text-destructive">-{stats.removed}</span>
    </span>
  );
}

export function SubmoduleBadge() {
  useT();
  return (
    <span className="shrink-0 rounded bg-secondary px-1 text-[11px] text-muted-foreground" data-testid="submodule-badge">
      {t("files.changes.submodule")}
    </span>
  );
}

export function RepoBadge() {
  useT();
  return (
    <span className="shrink-0 rounded bg-secondary px-1 text-[11px] text-muted-foreground" data-testid="repo-badge">
      {t("files.changes.repository")}
    </span>
  );
}

export function KindBadge({ kind, untracked }: { kind: Kind; untracked?: boolean }) {
  useT();
  const k = badgeOf({ kind, untracked });
  return (
    <span className={cn("w-4 shrink-0 text-center font-[530] font-mono text-[11px]", KIND_COLOR[k])} title={kindTitle(k)} data-testid="change-badge">
      {k}
    </span>
  );
}

/** The X of a dialog header. */
export function DialogClose() {
  const t = useT();
  return (
    <Dialog.Close
      aria-label={t("files.close")}
      data-testid="viewer-close"
      className="grid size-7 shrink-0 place-items-center rounded-md text-faint outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-md:size-11 pointer-coarse:size-11"
    >
      <XIcon className="size-4" />
    </Dialog.Close>
  );
}
