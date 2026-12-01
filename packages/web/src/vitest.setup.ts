import { beforeEach } from "vitest";
import { setLocalePref } from "./i18n.ts";
import { installMemoryStorage } from "./test-helpers.ts";

// Pure-Node web tests (without @vitest-environment jsdom) still get a clean in-memory localStorage.
if (typeof localStorage === "undefined") installMemoryStorage();

// jsdom's getComputedStyle matches every rule of its UA stylesheet per element; floating-ui (Base UI popups) calls it for
// each ancestor on every open, ~300 ms per popup, which timed tests out under load. No test asserts layout: inline styles are enough.
if (typeof window !== "undefined") {
  window.getComputedStyle = (el: Element) => (el as HTMLElement).style ?? new CSSStyleDeclaration();
  // React's act environment flag and jsdom shims shared across component tests.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as never;
  if (typeof Element !== "undefined") Element.prototype.scrollIntoView ??= () => {};
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}

// Existing fixtures assert English text. Vietnamese is loaded on demand only by the handful of tests that select "vi".
await setLocalePref("en");
// Tests may change the locale or reset it to System. Each fixture starts in English unless it tests i18n itself.
beforeEach(() => setLocalePref("en"));

export {};
