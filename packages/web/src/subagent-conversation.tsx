// Lazy-loaded subagent scroll wrapper: keeps use-stick-to-bottom out of the initial entry bundle until a subagent view is opened.
import type { ReactNode } from "react";
import { Conversation, ConversationContent, ConversationScrollButton } from "@/components/ai-elements/conversation";

export function SubagentConversation({ children }: { children: ReactNode }) {
  return (
    <Conversation className="flex-1">
      <ConversationContent className="timeline mx-auto w-full max-w-[800px] 2xl:max-w-[1000px]">
        {children}
      </ConversationContent>
      <ConversationScrollButton />
    </Conversation>
  );
}
