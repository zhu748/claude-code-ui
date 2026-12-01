// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, afterEach, vi } from "vitest";
import { loadMessageResponse } from "@/components/ai-elements/message";
import type { Event, Part, Question } from "@claude-ui/protocol";
import { answerList, answerText, QuestionMarker, QuestionPanel } from "./question.tsx";
import { applyEvent, emptySession, pendingQuestion, type QuestionRequest } from "./store.ts";
import { act } from "react";
import { createRoot } from "react-dom/client";

const manager: Question = {
  question: "Which package manager?",
  header: "Manager",
  options: [
    { label: "npm", description: "Default" },
    { label: "pnpm", description: "Faster" },
  ],
  multiSelect: false,
};
const features: Question = { ...manager, question: "Which features?", header: "Features", multiSelect: true };
const request = (over: Partial<QuestionRequest> = {}): QuestionRequest => ({
  type: "question",
  id: "q1",
  requestId: "q1",
  toolUseId: "t1",
  questions: [manager, features],
  settled: false,
  ...over,
});

describe("answerList", () => {
  it("lists the chosen labels in option order, then the Other text; a label holding the separator stays one entry", () => {
    const q: Question = { ...features, options: [{ label: "pnpm", description: "" }, { label: "npm, yarn", description: "" }] };
    expect(answerList(q, { chosen: ["npm, yarn", "pnpm"], other: " bun " })).toEqual(["pnpm", "npm, yarn", "bun"]);
    expect(answerList(manager, { chosen: [], other: " " })).toEqual([]);
  });
});

describe("answerText", () => {
  it("is the chosen labels in option order, with the Other text last, joined with ', '", () => {
    expect(answerText(manager, { chosen: ["pnpm"], other: undefined })).toBe("pnpm");
    expect(answerText(manager, { chosen: [], other: "  yarn " })).toBe("yarn");
    expect(answerText(features, { chosen: ["pnpm", "npm"], other: "bun" })).toBe("npm, pnpm, bun");
  });

  it("is empty when nothing is chosen or Other is blank", () => {
    expect(answerText(manager, { chosen: [], other: undefined })).toBe("");
    expect(answerText(manager, { chosen: [], other: " " })).toBe("");
  });
});

describe("QuestionPanel", () => {
  it("is an OpenCode dock: one question per page with option cards plus a free answer; radios for single select", () => {
    const html = renderToStaticMarkup(<QuestionPanel part={request()} onAnswer={() => {}} onDismiss={() => {}} />);
    for (const t of ["Manager", "1 of 2 questions", "Which package manager?", "Select one answer", "npm", "Default", "pnpm", "Faster", "Type your own answer"]) expect(html).toContain(t);
    expect(html).not.toContain("Which features?");
    expect(html.match(/type="radio"/g)).toHaveLength(3);
    expect(html).toContain(">Dismiss<");
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled[^>]*>Next</);
  });
});

describe("QuestionPanel previews", () => {
  it("renders the question and every option's preview as Markdown, side by side, each with its option's label", async () => {
    await loadMessageResponse();
    const q: Question = { ...manager, question: "Pick **one**", options: [{ label: "A", description: "", preview: "_alpha_" }, { label: "B", description: "", preview: "_beta_" }, { label: "C", description: "" }] };
    const html = renderToStaticMarkup(<QuestionPanel part={request({ questions: [q] })} onAnswer={() => {}} />);
    expect(html).toMatch(/data-streamdown="strong">one</);
    expect(html.match(/data-testid="question-preview"/g)).toHaveLength(2);
    expect(html).toMatch(/>alpha<\/em>/);
    expect(html).toMatch(/>beta<\/em>/);
    expect(html).toContain("grid-cols-2");
    // Above the options, so they compare without scrolling past the list.
    expect(html.indexOf("question-previews")).toBeLessThan(html.indexOf('type="radio"'));
    expect(html.match(/aria-pressed="false"/g)).toHaveLength(2);
  });

  it("no preview: no preview grid", () => {
    expect(renderToStaticMarkup(<QuestionPanel part={request()} onAnswer={() => {}} />)).not.toContain("question-previews");
  });
});

describe("QuestionPanel on a phone", () => {
  it("is bounded by the dynamic viewport and scrolls its options; Dismiss, Back and Next/Submit stay outside the scroller", () => {
    const html = renderToStaticMarkup(<QuestionPanel part={request()} onAnswer={() => {}} onDismiss={() => {}} />);
    expect(html).toMatch(/<form[^>]*max-h-\[60dvh\]/);
    // A <fieldset> is no reliable scroll container (older Safari): the scroller wraps it.
    expect(html).toMatch(/<div class="[^"]*overflow-y-auto[^"]*overscroll-contain[^"]*"><fieldset/);
    expect(html.indexOf("</fieldset>")).toBeLessThan(html.indexOf(">Dismiss<"));
    expect(html.indexOf("</fieldset></div>")).toBeGreaterThan(0);
  });
});

describe("QuestionMarker", () => {
  it.each([
    [request(), "Waiting for an answer"],
    [request({ settled: true, answers: { "Which package manager?": "pnpm", "Which features?": "npm, bun" } }), "Manager: pnpm · Features: npm, bun"],
    [request({ settled: true }), "Cancelled"],
  ])("shows the question state in the timeline", (part, label) => {
    expect(renderToStaticMarkup(<QuestionMarker part={part} />)).toContain(label);
  });
});

describe("pendingQuestion", () => {
  it("is the oldest unsettled question, cleared by its settlement event", () => {
    const ev = (seq: number, part: Part): Event => ({ type: "event", sessionId: "s", seq, part });
    let s = applyEvent(emptySession(), ev(1, request()));
    expect(pendingQuestion(s)?.id).toBe("q1");
    s = applyEvent(s, ev(2, request({ settled: true, answers: {} })));
    expect(pendingQuestion(s)).toBeUndefined();
  });
});

describe("question-typed", () => {
  const text = (question: string, extra: Partial<Question> = {}): Question => ({ question, header: question, options: [], multiSelect: false, ...extra });
  const yesNo = [{ label: "Yes", description: "" }, { label: "No", description: "" }];
  const part = (questions: Question[]): QuestionRequest => ({ type: "question", id: "q1", requestId: "q1", toolUseId: "t1", questions, settled: false });

  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  afterEach(() => act(() => root.render(<></>)));

  const mount = (questions: Question[]) => {
    const onAnswer = vi.fn();
    act(() => root.render(<QuestionPanel part={part(questions)} onAnswer={onAnswer} />));
    return onAnswer;
  };
  const input = () => el.querySelector<HTMLInputElement>("input:not([type=radio]):not([type=checkbox])")!;
  const type = (node: HTMLInputElement, value: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(node, value);
      node.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const blur = (node: HTMLElement) => act(() => void node.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  const button = (label: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === label) as HTMLButtonElement | undefined;
  const click = (node: HTMLElement) => act(() => void node.click());
  const submit = () => act(() => void el.querySelector("form")!.requestSubmit());

  it("a date question is a date input and Submit waits for a valid date", () => {
    const onAnswer = mount([text("Due", { input: { type: "date" } })]);
    expect(input().type).toBe("date");
    expect(button("Submit")!.disabled).toBe(true);
    type(input(), "2026-12-01");
    expect(button("Submit")!.disabled).toBe(false);
    submit();
    expect(onAnswer).toHaveBeenCalledWith({ Due: "2026-12-01" }, { Due: ["2026-12-01"] });
  });

  it("a pattern error shows after blur, with the field marked invalid, and Submit stays disabled", () => {
    mount([text("Code", { input: { type: "text", pattern: "^[A-Z]{3}$" } })]);
    type(input(), "ab");
    expect(el.querySelector("[role=alert]")).toBeNull();
    blur(input());
    expect(el.querySelector("[role=alert]")!.textContent).toBe("Does not match the required format");
    expect(input().getAttribute("aria-invalid")).toBe("true");
    expect(button("Submit")!.disabled).toBe(true);
    type(input(), "ABC");
    expect(button("Submit")!.disabled).toBe(false);
  });

  it("a conditional question is no page and is not sent while its condition fails; it becomes a page when the answer matches", () => {
    const onAnswer = mount([text("Deploy", { options: yesNo }), text("Where", { input: { type: "text" }, when: [{ question: "Deploy", op: "eq", value: "Yes" }] })]);
    expect(el.textContent).toContain("1 of 1 questions");
    click(el.querySelector<HTMLInputElement>('input[type=radio]')!);
    expect(el.textContent).toContain("1 of 2 questions");
    expect(button("Next")).toBeDefined();
    click(el.querySelectorAll<HTMLInputElement>('input[type=radio]')[1]!);
    expect(el.textContent).toContain("1 of 1 questions");
    expect(button("Submit")!.disabled).toBe(false);
    submit();
    expect(onAnswer).toHaveBeenCalledWith({ Deploy: "No" }, { Deploy: ["No"] });
  });

  it("an optional question submits empty, without its key", () => {
    const onAnswer = mount([text("Note", { optional: true, input: { type: "text" } }), text("Name", { input: { type: "text" } })]);
    expect(el.textContent).toContain("Optional");
    click(button("Next")!);
    type(input(), "Ada");
    submit();
    expect(onAnswer).toHaveBeenCalledWith({ Name: "Ada" }, { Name: ["Ada"] });
  });

  it("a date-time is sent as RFC 3339 UTC", () => {
    const onAnswer = mount([text("At", { input: { type: "date-time" } })]);
    expect(input().type).toBe("datetime-local");
    type(input(), "2026-12-01T10:00:00");
    submit();
    const sent = onAnswer.mock.calls[0]![0].At as string;
    expect(sent).toBe(new Date("2026-12-01T10:00:00").toISOString().replace(".000Z", "Z"));
    expect(sent).toMatch(/Z$/);
  });

  it("a question that depends on a later one is not the first page: the panel opens on the controlling question", () => {
    const onAnswer = mount([text("Why", { input: { type: "text" }, when: [{ question: "Kind", op: "eq", value: "Other" }] }), text("Kind", { options: [{ label: "Other", description: "" }, { label: "Bug", description: "" }] })]);
    expect(el.textContent).toContain("Kind");
    expect(el.textContent).toContain("1 of 1 questions");
    click(el.querySelector<HTMLInputElement>("input[type=radio]")!);
    expect(el.textContent).toContain("1 of 2 questions");
  });

  it("a free text next to options is checked with the field's rules, an option is not", () => {
    mount([text("Due", { input: { type: "date" }, options: [{ label: "Today", description: "" }] })]);
    click(el.querySelector<HTMLInputElement>("input[type=radio]")!);
    expect(button("Submit")!.disabled).toBe(false);
    type(el.querySelector<HTMLInputElement>("input:not([type=radio])")!, "soon");
    expect(button("Submit")!.disabled).toBe(true);
  });
});
