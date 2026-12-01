"use client";
// Derived from AI Elements (Apache-2.0, Copyright 2023 Vercel, Inc.), modified; see THIRD_PARTY_NOTICES.md.

import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { ComponentProps, HTMLAttributes } from "react";
import {
  lazy,
  memo,
  Suspense,
  use,
  useMemo,
} from "react";
import { Streamdown } from "streamdown";
import { useAddonFenceRenderers } from "../../addon-render.tsx";
import { SHELL_LANGUAGES, ShellFence } from "../../shell-fence.tsx";
import { VisualizeContext } from "../../visualize-context.ts";
import { useDark } from "../../theme.ts";
import { backslashMathToDollars, needsOf, useMarkdownPlugins } from "../../markdown-plugins.ts";
import { MathPlaceholderParagraph, MermaidPlaceholder } from "../../markdown-placeholders.tsx";

const LazyVisualizeFence = lazy(() => import("../../visualize-block.tsx").then((m) => ({ default: m.VisualizeFence })));
function VisualizeFenceSlot(props: { code: string; isIncomplete: boolean; language: string }) {
  return (
    <Suspense fallback={null}>
      <LazyVisualizeFence {...props} />
    </Suspense>
  );
}

export type MessageProps = HTMLAttributes<HTMLDivElement> & {
  from: "system" | "user" | "assistant";
};

export const Message = ({ className, from, ...props }: MessageProps) => (
  <div
    className={cn(
      "group flex w-full max-w-[95%] flex-col gap-2",
      from === "user" ? "is-user ml-auto justify-end" : "is-assistant",
      className
    )}
    {...props}
  />
);

export type MessageContentProps = HTMLAttributes<HTMLDivElement>;

export const MessageContent = ({
  children,
  className,
  ...props
}: MessageContentProps) => (
  <div
    className={cn(
      "is-user:dark flex w-fit min-w-0 max-w-full flex-col gap-2 overflow-hidden text-sm",
      "group-[.is-user]:ml-auto group-[.is-user]:rounded-lg group-[.is-user]:border group-[.is-user]:bg-secondary group-[.is-user]:px-4 group-[.is-user]:py-3 group-[.is-user]:text-foreground",
      "group-[.is-assistant]:text-foreground",
      className
    )}
    {...props}
  >
    {children}
  </div>
);

export type MessageActionsProps = ComponentProps<"div">;

export const MessageActions = ({
  className,
  children,
  ...props
}: MessageActionsProps) => (
  <div className={cn("flex items-center gap-1", className)} {...props}>
    {children}
  </div>
);

export type MessageActionProps = ComponentProps<typeof Button> & {
  tooltip?: string;
  label?: string;
};

export const MessageAction = ({
  tooltip,
  children,
  label,
  variant = "ghost",
  size = "icon-sm",
  ...props
}: MessageActionProps) => {
  const button = (
    <Button size={size} type="button" variant={variant} {...props}>
      {children}
      <span className="sr-only">{label || tooltip}</span>
    </Button>
  );

  if (tooltip) {
    return (
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger>{button}</TooltipTrigger>
          <TooltipContent>
            <p>{tooltip}</p>
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    );
  }

  return button;
};

export type MessageResponseProps = ComponentProps<typeof Streamdown>;

export const MessageResponse = memo(
  ({ className, ...props }: MessageResponseProps) => {
    // Fences an addon draws (GH-516): its renderer is checked before mermaid and the code plugin. The constant stays while there are none.
    const addonRenderers = useAddonFenceRenderers();
    // The built-in `visualize` renderer (GH-690) goes first: it wins over an addon claiming the same fence.
    const on = use(VisualizeContext);
    // Mermaid draws with its own palette: without the dark theme its lines vanish on a dark background.
    const dark = useDark();
    const mermaid = useMemo(() => ({ config: { theme: dark ? ("dark" as const) : ("default" as const) } }), [dark]);
    // katex, mermaid and shiki load only for a text that has math, a mermaid fence or a code fence (markdown-plugins.ts).
    const text = typeof props.children === "string" ? props.children : "";
    const streamdownPlugins = useMarkdownPlugins(text);
    // While a plugin loads, its block reserves about the height of the final render (GH-790), so the content below does not jump.
    const needs = useMemo(() => needsOf(text), [text]);
    const waitMermaid = needs.mermaid && !streamdownPlugins.mermaid;
    const waitMath = needs.math && !streamdownPlugins.math;
    const renderers = useMemo(
      () => [
        ...(on ? [{ language: ["visualize"], component: VisualizeFenceSlot as never }] : []),
        ...addonRenderers,
        { language: SHELL_LANGUAGES, component: ShellFence as never },
        ...(waitMermaid ? [{ language: ["mermaid"], component: MermaidPlaceholder as never }] : []),
      ],
      [on, waitMermaid, addonRenderers],
    );
    const components = useMemo(() => (waitMath ? { p: MathPlaceholderParagraph, ...props.components } : props.components), [waitMath, props.components]);
    return (
      <Streamdown
        className={cn(
          "size-full [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
          className
        )}
        mermaid={mermaid}
        plugins={renderers.length ? { ...streamdownPlugins, renderers } : streamdownPlugins}
        {...props}
        components={components}
        // While the math plugin loads a `\[ \]` block is a `$$` block, so the placeholder paragraph reserves its height.
        {...(waitMath && { children: backslashMathToDollars(text) })}
      />
    );
  },
  (prevProps, nextProps) =>
    prevProps.children === nextProps.children &&
    nextProps.isAnimating === prevProps.isAnimating &&
    // UserMarkdown passes its own plugins, which change once the code plugin has loaded.
    nextProps.plugins === prevProps.plugins
);

MessageResponse.displayName = "MessageResponse";
