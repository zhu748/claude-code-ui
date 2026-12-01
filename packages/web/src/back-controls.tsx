// Lightweight reply action button extracted from back-panel.tsx so BackPanel, BriefRow and BackReminderCards can be lazy-loaded.
import { BookmarkCheckIcon, BookmarkIcon } from "lucide-react";
import { MessageAction } from "@/components/ai-elements/message";
import { useT } from "./i18n.ts";

/** The 2px --ring outline (plan 6.0 Focus); the shared Button only draws a halo. */
export const RING = "focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-[2.5px] focus-visible:outline-ring";

/** The "I'll be back" button of a reply's action row. Marked: a plain button that goes to the panel (never a toggle: Done is only in the panel). */
export function BackButton({ partId, marked, onMark, onGo }: { partId: string; marked: boolean; onMark: () => void; onGo: () => void }) {
  const tr = useT();
  const text = tr(marked ? "app.back.marked" : "app.back.mark");
  return (
    <MessageAction data-back-button={partId} className={`max-md:size-11 max-md:ml-1 ${RING}`} title={text} label={text} onClick={marked ? onGo : onMark}>
      {marked ? <BookmarkCheckIcon className="text-foreground" /> : <BookmarkIcon />}
    </MessageAction>
  );
}
