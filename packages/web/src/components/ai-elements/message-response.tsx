"use client";
// Derived from AI Elements (Apache-2.0, Copyright 2023 Vercel, Inc.), modified; see THIRD_PARTY_NOTICES.md.

import { cn } from "@/lib/utils";
import { lazy, memo, Suspense, use, useMemo, type ComponentProps } from "react";
import { FILE_LINK_PROPS } from "../../markdown-file-links.tsx";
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

export type MessageResponseProps = ComponentProps<typeof Streamdown> & { linkFiles?: boolean };

export const MessageResponse = memo(
  ({ className, linkFiles, ...props }: MessageResponseProps) => {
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
    const customComponents = props.components ?? (linkFiles ? FILE_LINK_PROPS.components : undefined);
    const components = useMemo(() => (waitMath ? { p: MathPlaceholderParagraph, ...customComponents } : customComponents), [waitMath, customComponents]);
    return (
      <Streamdown
        className={cn(
          "size-full [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
          className
        )}
        mermaid={mermaid}
        plugins={renderers.length ? { ...streamdownPlugins, renderers } : streamdownPlugins}
        {...(linkFiles && FILE_LINK_PROPS)}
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
    nextProps.linkFiles === prevProps.linkFiles &&
    nextProps.plugins === prevProps.plugins
);

MessageResponse.displayName = "MessageResponse";
