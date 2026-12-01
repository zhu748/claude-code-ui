// English defines the catalog keys. Simplified Chinese is included in the first load; other catalogs load on selection.
import { useSyncExternalStore } from "react";
import type en from "./i18n/en/index.ts";
import zh from "./i18n/zh-CN/index.ts";

/** A count-dependent message: one form per `Intl.PluralRules` category the language uses; `other` always. */
export type Plural = Partial<Record<Intl.LDMLPluralRule, string>> & { other: string };
export type Message = string | Plural;
export type Key = keyof typeof en.messages;
export type Messages = Record<Key, Message>;
/** A locale's catalog. Missing keys use loaded English text or the bundled default. */
export type Catalog = { name: string; messages: Partial<Messages> };
export type Vars = Record<string, string | number>;

export const DEFAULT_LOCALE = "zh-CN";
export const LOCALE_STORAGE_KEY = "claude-ui.locale";
export const LOCALES: Record<string, Catalog> = {
  [DEFAULT_LOCALE]: zh,
  en: { name: "English", messages: {} },
  vi: { name: "Tiếng Việt", messages: {} },
};
export type LocalePref = "system" | string;
const loaders: Record<string, () => Promise<{ default: Catalog }>> = {
  en: () => import("./i18n/en/index.ts"),
  vi: () => import("./i18n/vi/index.ts"),
};
const ready = new Set([DEFAULT_LOCALE]);
const loading = new Map<string, Promise<void>>();

/** Load at most once per language. A failed download can be retried. */
export function loadLocale(code: string): Promise<void> {
  if (ready.has(code) || !Object.hasOwn(loaders, code)) return Promise.resolve();
  const pending = loading.get(code);
  if (pending) return pending;
  const next = loaders[code]!().then(({ default: catalog }) => {
    LOCALES[code] = catalog;
    ready.add(code);
  }).finally(() => loading.delete(code));
  loading.set(code, next);
  return next;
}

/** The first browser language with a shipped catalog. System keeps its English fallback. */
export function browserLocale(langs: readonly string[] = typeof navigator === "undefined" ? [] : navigator.languages ?? [navigator.language]): string {
  for (const language of langs) {
    const primary = language.toLowerCase().split("-")[0]!;
    if (primary === "zh") return DEFAULT_LOCALE;
    if (Object.hasOwn(LOCALES, primary)) return primary;
  }
  return "en";
}

export const resolveLocale = (pref: LocalePref) => (pref !== "system" && Object.hasOwn(LOCALES, pref) ? pref : browserLocale());

function loadPref(): LocalePref {
  try {
    const value = localStorage.getItem(LOCALE_STORAGE_KEY);
    if (value === "system" || (value && Object.hasOwn(LOCALES, value))) return value;
  } catch {}
  return DEFAULT_LOCALE;
}

/** The text of `key` in `locale`: plural form by `vars.count`, `{name}` placeholders filled from `vars`. */
const pluralRules = new Map<string, Intl.PluralRules>();
// Cached per locale like `formats` below: constructing Intl.PluralRules costs, and translate() runs per row in lists.
const rulesOf = (locale: string) => pluralRules.get(locale) ?? pluralRules.set(locale, new Intl.PluralRules(locale)).get(locale)!;
export function translate(locale: string, key: Key, vars?: Vars): string {
  const catalog = Object.hasOwn(LOCALES, locale) ? LOCALES[locale] : undefined;
  const fromCatalog = catalog?.messages[key];
  const fromEn = LOCALES.en!.messages[key];
  const m: Message | undefined = fromCatalog ?? fromEn ?? zh.messages[key];
  // Unreachable through the Key type; a stale key from outside the type shows nothing rather than the raw key.
  if (m === undefined) return "";
  const owner = fromCatalog !== undefined ? locale : fromEn !== undefined ? "en" : DEFAULT_LOCALE;
  const text = typeof m === "string" ? m : (m[rulesOf(owner).select(Number(vars?.count ?? 0))] ?? m.other);
  return vars ? text.replace(/\{(\w+)\}/g, (all: string, name: string) => (Object.hasOwn(vars, name) ? String(vars[name]) : all)) : text;
}

let pref = loadPref();
let locale = DEFAULT_LOCALE;
let revision = 0;
const listeners = new Set<() => void>();

function apply(next: LocalePref, persist: boolean): Promise<void> {
  const selected = resolveLocale(next);
  const current = ++revision;
  const publish = () => {
    if (current !== revision) return;
    pref = next;
    locale = selected;
    if (persist) {
      try { localStorage.setItem(LOCALE_STORAGE_KEY, next); } catch {}
    }
    if (typeof document !== "undefined") document.documentElement.lang = locale;
    for (const listener of listeners) listener();
  };
  if (!ready.has(selected)) return loadLocale(selected).then(publish);
  publish();
  return Promise.resolve();
}

export function initializeLocale() {
  return apply(pref, false);
}

// Explicit System mode follows a browser language change while this page is open.
if (typeof window !== "undefined") {
  window.addEventListener("languagechange", () => {
    if (pref === "system") void initializeLocale().catch(() => {});
  });
}

/** Save a pick after its catalog has loaded. A failed change leaves the previous preference in place. */
export function setLocalePref(next: LocalePref) {
  return apply(next, true);
}

export const getLocale = () => locale;
export const getLocalePref = () => pref;

/** Text in the current language, for code outside render (toasts, notifications, titles). In a component use `useT`. */
export const t = (key: Key, vars?: Vars) => translate(locale, key, vars);

const formats = new Map<string, Intl.NumberFormat | Intl.DateTimeFormat>();
/** Number / date formatter for the current language, built once per language and options (a build costs ~1 ms). */
export function numberFormat(o?: Intl.NumberFormatOptions) {
  const k = `n${locale}${JSON.stringify(o)}`;
  return (formats.get(k) ?? formats.set(k, new Intl.NumberFormat(locale, o)).get(k)) as Intl.NumberFormat;
}
export function dateFormat(o?: Intl.DateTimeFormatOptions) {
  const k = `d${locale}${JSON.stringify(o)}`;
  return (formats.get(k) ?? formats.set(k, new Intl.DateTimeFormat(locale, o)).get(k)) as Intl.DateTimeFormat;
}

const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};

/** `t` for a component: re-renders it when the language changes. */
export function useT() {
  useSyncExternalStore(subscribe, getLocale, getLocale);
  return t;
}

/** The pick and the language in use, for the Settings picker. */
export function useLocale() {
  const current = useSyncExternalStore(subscribe, getLocale, getLocale);
  return { locale: current, pref: useSyncExternalStore(subscribe, getLocalePref, getLocalePref) };
}
