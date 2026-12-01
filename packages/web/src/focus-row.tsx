// Lightweight sidebar entry and clock hook extracted from focus-page.tsx so FocusPage itself can be lazy-loaded.
import { useEffect, useState } from "react";
import { CircleAlertIcon, CrosshairIcon } from "lucide-react";
import { useT } from "./i18n.ts";

/** Re-renders every `ms`: the wait times tick. */
export function useNow(ms: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** The sidebar's Focus entry above Projects, with how many sessions wait. */
export function FocusRow({ count, active, onOpen }: { count: number; active: boolean; onOpen: () => void }) {
  const t = useT();
  return (
    <button
      type="button"
      aria-current={active || undefined}
      className={`flex items-center gap-2 rounded-md px-2 py-1.5 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11 ${active ? "bg-secondary text-foreground" : "text-muted-foreground hover:text-foreground"}`}
      onClick={onOpen}
      data-testid="focus-row-sidebar"
      data-command="focus.open"
    >
      <CrosshairIcon className="size-4 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1 truncate font-medium">{t("app.focusPage.title")}</span>
      {count > 0 && (
        <span className="flex items-center gap-1 rounded-full bg-warning px-1.5 text-background text-xs tabular-nums leading-5" data-testid="focus-count">
          <CircleAlertIcon className="size-3" aria-hidden />
          {t("app.focusPage.sidebarWaiting", { count })}
        </span>
      )}
    </button>
  );
}
