// Typed answers of a question (OpenCode 2 form fields): one set of rules for the web (before Next/Submit) and the daemon (before the reply).
import type { Question, QuestionInput } from "./parts.ts";

export type InputError = { code: "number" | "integer" | "minimum" | "maximum" | "minLength" | "maxLength" | "pattern" | "date" | "date-time" | "email" | "uri"; limit?: number | string };

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;

function isDate(text: string): boolean {
  const m = DATE.exec(text);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!));
  return d.getUTCFullYear() === +m[1]! && d.getUTCMonth() === +m[2]! - 1 && d.getUTCDate() === +m[3]!;
}

const MAX_PATTERN_LENGTH = 512;

/** Reject untrusted regexes with nested quantifiers or excessive length that can stall the main thread (ReDoS). */
export function isSafePattern(pattern: string): boolean {
  if (pattern.length > MAX_PATTERN_LENGTH) return false;
  const groupHasQuantifier: boolean[] = [];
  let inClass = false;
  const isQuantifier = (s: string, idx: number): number => {
    const ch = s[idx];
    if (ch === "+" || ch === "*") return s[idx + 1] === "?" ? 2 : 1;
    if (ch === "{") {
      const m = /^\{\d+(?:,\d*)?\}\??/.exec(s.slice(idx));
      if (m) {
        // `{0}` or `{1}` is non-repeating; `{2,}`, `{0,2}`, `{n,}` can multiply backtracking.
        if (m[0] === "{0}" || m[0] === "{1}" || m[0] === "{0}?" || m[0] === "{1}?") return 0;
        return m[0].length;
      }
    }
    return 0;
  };
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      const next = pattern[i + 1];
      // Backreference (\1..\9) can cause exponential backtracking even without nested quantifiers.
      if (next && next >= "1" && next <= "9" && !inClass) return false;
      i++;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      continue;
    }
    if (ch === "(") {
      groupHasQuantifier.push(false);
      continue;
    }
    if (ch === ")") {
      const hadInner = groupHasQuantifier.pop() ?? false;
      const qLen = isQuantifier(pattern, i + 1);
      if (qLen > 0) {
        if (hadInner) return false;
        if (groupHasQuantifier.length) groupHasQuantifier[groupHasQuantifier.length - 1] = true;
        i += qLen;
      } else if (hadInner && groupHasQuantifier.length) {
        groupHasQuantifier[groupHasQuantifier.length - 1] = true;
      }
      continue;
    }
    const qLen = isQuantifier(pattern, i);
    if (qLen > 0) {
      if (groupHasQuantifier.length) groupHasQuantifier[groupHasQuantifier.length - 1] = true;
      i += qLen - 1;
    }
  }
  return true;
}

/** The first rule `text` breaks, undefined when it passes. `text` is not trimmed or empty-checked here: an empty optional answer is the caller's case. */
export function checkAnswer(input: QuestionInput, text: string): InputError | undefined {
  switch (input.type) {
    case "number":
    case "integer": {
      const n = text.trim() === "" ? NaN : Number(text);
      if (!Number.isFinite(n) || (input.type === "integer" && !Number.isInteger(n))) return { code: input.type };
      if (input.minimum !== undefined && n < input.minimum) return { code: "minimum", limit: input.minimum };
      if (input.maximum !== undefined && n > input.maximum) return { code: "maximum", limit: input.maximum };
      return;
    }
    case "date":
      return isDate(text) ? undefined : { code: "date" };
    case "date-time":
      return DATE_TIME.test(text) && isDate(text.slice(0, 10)) && !Number.isNaN(Date.parse(text)) ? undefined : { code: "date-time" };
    case "email":
      return /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(text) ? undefined : { code: "email" };
    case "uri": {
      try {
        return new URL(text).protocol ? undefined : { code: "uri" };
      } catch {
        return { code: "uri" };
      }
    }
    case "text": {
      const length = [...text].length;
      if (input.minLength !== undefined && length < input.minLength) return { code: "minLength", limit: input.minLength };
      if (input.maxLength !== undefined && length > input.maxLength) return { code: "maxLength", limit: input.maxLength };
      if (input.pattern !== undefined && isSafePattern(input.pattern)) {
        let re: RegExp | undefined;
        try {
          re = new RegExp(input.pattern, "u");
        } catch {
          // OpenCode decides on a pattern this runtime cannot read.
        }
        if (re && !re.test(text)) return { code: "pattern", limit: input.pattern };
      }
      return;
    }
  }
}

/** Whether `q` is shown (OpenCode 2's rule: no answer to the controlling field = not shown; a list answer holds a value when it includes it): every condition of `q.when` holds on `answers` (by question text). A condition on an inactive question fails. */
export function isActive(q: Question, answers: Record<string, string>, questions: Question[], seen: Set<string> = new Set()): boolean {
  if (!q.when?.length) return true;
  if (seen.has(q.question)) return false;
  const path = new Set(seen).add(q.question);
  return q.when.every((w) => {
    const target = questions.find((x) => x.question === w.question);
    if (!target || !isActive(target, answers, questions, path)) return false;
    const text = answers[w.question] ?? "";
    // OpenCode 2 (`when` filter of its form): a controlling field with no answer fails the condition, eq and neq alike.
    if (text === "") return false;
    const holds = text === w.value || (target.multiSelect && text.split(", ").includes(w.value));
    return holds === (w.op !== "neq");
  });
}
