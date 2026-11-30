import { beforeEach } from "vitest";
import { loadLocale, setLocalePref } from "./i18n.ts";

// jsdom's getComputedStyle matches every rule of its UA stylesheet per element; floating-ui (Base UI popups) calls it for
// each ancestor on every open, ~300 ms per popup, which timed tests out under load. No test asserts layout: inline styles are enough.
if (typeof window !== "undefined") window.getComputedStyle = (el: Element) => (el as HTMLElement).style ?? new CSSStyleDeclaration();

// React's act environment flag and a no-op ResizeObserver, which jsdom lacks, for every jsdom test file.
if (typeof window !== "undefined") {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as never;
}

// Existing fixtures assert English text. Keep their baseline explicit even when the test environment has no browser.
await Promise.all([setLocalePref("en"), loadLocale("vi")]);
// Tests may change the locale or reset it to System. Each fixture starts in English unless it tests i18n itself.
beforeEach(() => setLocalePref("en"));

export {};
