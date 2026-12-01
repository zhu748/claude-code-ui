// Shared contexts for inline visualizations (visualize-block.tsx) kept in a leaf so the heavy iframe/export renderer can be lazy-loaded.
import { createContext } from "react";

/** Settings › Chat › Inline visualizations: off (or an older daemon without the setting) shows the fence as code. */
export const VisualizeContext = createContext(false);
/** Reads a visualization file's text (fs.read) from the side of the session `cwd`; undefined outside the app. */
export const VisualizeReadContext = createContext<((path: string, cwd: string) => Promise<string>) | undefined>(undefined);
/** Set inside a question card: a frame there may post `answer {text}` to fill the Other field (never submits). */
export const VisualizeAnswerContext = createContext<((text: string) => void) | undefined>(undefined);
/** Longest `answer` text a frame may hand over. */
export const ANSWER_MAX = 2000;
