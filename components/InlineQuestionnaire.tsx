"use client";

import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { ExtensionUiRequest } from "@/lib/types";
import { useI18n } from "@/hooks/useI18n";
import { MarkdownBody } from "./MarkdownBody";
import {
  getExtensionDialogInputCompositionEndAtOnBlur,
  handleExtensionDialogEscape,
  handleExtensionDialogInputKeyDown,
} from "@/lib/extension-dialog-keyboard";
import {
  matchesCustomRequest, matchesQuestionRequest, matchesReviewRequest, questionResponse,
  type InlineAnswer, type InlineQuestionnaire, type InlineQuestionnaireRequest,
} from "@/lib/inline-questionnaire";

type Request = Extract<ExtensionUiRequest, { method: "select" | "confirm" | "input" | "editor" }>;
type Response = { value: string } | { confirmed: boolean } | { cancelled: true };
type Phase = "answer" | "review" | "sending" | "error" | "done";
interface State {
  scope: string;
  questionnaire: InlineQuestionnaire;
  initialId: string;
  generation: string | undefined;
  answers: Array<InlineAnswer | null>;
  index: number;
  phase: Phase;
  collapsed: boolean;
  cursor: number;
  custom: boolean;
  editing?: boolean;
  editingOriginal?: InlineAnswer | null;
  storageError?: boolean;
  lastResolvedId?: string;
  last?: { request: InlineQuestionnaireRequest; value?: string; cancelled?: true; cursor: number; custom: boolean };
}

function initial(scope: string, questionnaire: InlineQuestionnaire, request: InlineQuestionnaireRequest): State {
  return { scope, questionnaire, initialId: request.id, generation: request.runtimeGeneration, answers: questionnaire.questions.map(() => null), index: 0, phase: "answer", collapsed: false, cursor: 0, custom: false };
}

function draftKey(scope: string, questionnaire: InlineQuestionnaire, generation: string | undefined): string {
  return `reader:inline-questionnaire:${encodeURIComponent(scope)}:${encodeURIComponent(questionnaire.toolCallId)}:${encodeURIComponent(generation ?? "")}`;
}

function saveDraft(scope: string, state: State): boolean {
  try {
    if (state.phase === "done") sessionStorage.removeItem(draftKey(scope, state.questionnaire, state.generation));
    else sessionStorage.setItem(draftKey(scope, state.questionnaire, state.generation), JSON.stringify(state));
    return true;
  } catch { return false; }
}

function restoreDraft(scope: string, questionnaire: InlineQuestionnaire, request: InlineQuestionnaireRequest): State | null {
  try {
    const raw = sessionStorage.getItem(draftKey(scope, questionnaire, request.runtimeGeneration));
    if (!raw) return null;
    const saved = JSON.parse(raw) as State;
    if (saved.scope !== scope || JSON.stringify(saved.questionnaire) !== JSON.stringify(questionnaire) || saved.generation !== request.runtimeGeneration
      || typeof saved.initialId !== "string" || !Array.isArray(saved.answers) || saved.answers.length !== questionnaire.questions.length
      || !Number.isInteger(saved.index) || saved.index < 0 || saved.index >= questionnaire.questions.length
      || !Number.isInteger(saved.cursor) || saved.cursor < 0 || saved.cursor > questionnaire.questions.length
      || typeof saved.custom !== "boolean" || (saved.collapsed !== undefined && typeof saved.collapsed !== "boolean")
      || !["answer", "review", "sending", "error"].includes(saved.phase)) return null;
    for (let index = 0; index < saved.answers.length; index += 1) {
      const answer = saved.answers[index];
      const question = questionnaire.questions[index];
      if (answer === null) continue;
      if (!answer || typeof answer !== "object") return null;
      if (answer.kind === "custom" && !question.multiSelect && typeof answer.text === "string") continue;
      if (answer.kind === "option" && !question.multiSelect && Number.isInteger(answer.index) && answer.index >= 0 && answer.index < question.options.length) continue;
      if (answer.kind === "multi" && question.multiSelect && typeof answer.text === "string" && Array.isArray(answer.indices)
        && answer.indices.every((item) => Number.isInteger(item) && item >= 0 && item < question.options.length)
        && new Set(answer.indices).size === answer.indices.length) continue;
      return null;
    }
    if ((saved.phase === "answer" || saved.phase === "review") && request.id !== saved.initialId) return null;
    return { ...saved, questionnaire, collapsed: saved.collapsed === true, phase: saved.phase === "sending" ? "error" : saved.phase };
  } catch { return null; }
}

function fieldAnswer(question: InlineQuestionnaire["questions"][number], answer: InlineAnswer | null): InlineAnswer | null {
  if (answer) return answer;
  return question.multiSelect ? { kind: "multi", indices: [], text: "" } : null;
}

function isTrustedQuestionnaireRequest(request: Request | null, toolCallId: string | null): boolean {
  return Boolean(
    request
    && (request.method === "select" || request.method === "input")
    && request.toolName === "ask_user_question"
    && typeof request.toolCallId === "string"
    && request.toolCallId === toolCallId,
  );
}

export function useInlineQuestionnaire({
  questionnaire, request, activeToolId, respond, onInteraction, scope, waitingCount = 0,
}: {
  questionnaire: InlineQuestionnaire | null;
  request: Request | null;
  activeToolId: string | null;
  respond: (request: Request, response: Response) => Promise<"accepted" | "replayed" | "unconfirmed">;
  onInteraction: () => void;
  scope: string;
  waitingCount?: number;
}): { element: ReactNode; suppressDialog: boolean } {
  const [state, setState] = useState<State | null>(null);
  const inFlight = useRef<{ scope: string; initialId: string; requestId: string; settled: boolean } | null>(null);
  const ignored = useRef(new Set<string>());
  const focusCustomTextareaRef = useRef(false);
  const reviewSubmitRef = useRef<HTMLButtonElement | null>(null);
  const inputCompositionActiveRef = useRef(false);
  const inputCompositionEndAtRef = useRef(0);
  const { t } = useI18n();
  const nativeRequest = request && (request.method === "select" || request.method === "input") ? request : null;
  const trustedQuestionnaireRequest = isTrustedQuestionnaireRequest(nativeRequest, activeToolId);
  const scopedState = state?.scope === scope ? state : null;
  const candidate = !scopedState && questionnaire && nativeRequest && !ignored.current.has(`${scope}:${nativeRequest.id}`) && questionnaire.toolCallId === activeToolId
    ? restoreDraft(scope, questionnaire, nativeRequest) ?? (matchesQuestionRequest(nativeRequest, questionnaire.questions[0]) ? initial(scope, questionnaire, nativeRequest) : null)
    : null;
  const current = scopedState ?? candidate;

  useEffect(() => {
    if (candidate) setState((previous) => previous?.scope === scope ? previous : candidate);
  }, [scope, candidate?.initialId, candidate?.generation]);

  useEffect(() => {
    if (!state) return;
    if (state.scope !== scope || activeToolId !== state.questionnaire.toolCallId) setState((previous) => previous && previous.scope === scope && previous.questionnaire.toolCallId === activeToolId ? previous : null);
  }, [scope, activeToolId, state?.scope, state?.questionnaire.toolCallId]);

  useEffect(() => {
    if (state?.scope === scope && state.phase === "review" && !state.collapsed) reviewSubmitRef.current?.focus();
  }, [scope, state?.scope, state?.phase, state?.collapsed]);

  useEffect(() => { if (state?.scope === scope) saveDraft(scope, state); }, [scope, state]);

  useEffect(() => {
    const flight = inFlight.current;
    if (!flight) return;
    if (!state || state.scope !== flight.scope || state.initialId !== flight.initialId
      || (flight.settled && (state.lastResolvedId === flight.requestId || (state.phase === "error" && state.last?.request.id === flight.requestId)))) {
      inFlight.current = null;
    }
  }, [state]);

  const send = async (attempt: NonNullable<State["last"]>, retry = false) => {
    if (inFlight.current) return;
    const before = scopedState ?? candidate;
    if (!before) return;
    if (!saveDraft(scope, { ...before, phase: "error", last: attempt })) {
      setState((previous) => previous?.scope === scope ? { ...previous, phase: "error", storageError: true, last: undefined } : previous);
      return;
    }
    const flight = { scope: before.scope, initialId: before.initialId, requestId: attempt.request.id, settled: false };
    inFlight.current = flight;
    const receipt = await respond(attempt.request, attempt.cancelled ? { cancelled: true } : { value: attempt.value! }).catch(() => "unconfirmed" as const);
    if (inFlight.current !== flight) return;
    // A new request may render before React commits this response's state transition.
    flight.settled = true;
    setState((previous) => {
      if (!previous || previous.scope !== before.scope || previous.initialId !== before.initialId) return previous;
      if (receipt === "unconfirmed" || (receipt === "replayed" && !retry)) return { ...previous, phase: "error", last: attempt };
      if (attempt.cancelled || attempt.cursor === previous.questionnaire.questions.length) return { ...previous, phase: "done", last: undefined, lastResolvedId: attempt.request.id };
      const answer = previous.answers[attempt.cursor];
      const nextCustom = !attempt.custom && answer?.kind === "custom";
      return { ...previous, phase: "sending", cursor: nextCustom ? attempt.cursor : attempt.cursor + 1, custom: nextCustom, last: undefined, lastResolvedId: attempt.request.id };
    });
  };

  useEffect(() => {
    if (!state || state.scope !== scope || state.phase !== "sending" || !request || inFlight.current || request.id === state.lastResolvedId) return;
    if (
      !nativeRequest
      || nativeRequest.runtimeGeneration !== state.generation
      || (nativeRequest.toolName !== undefined && !isTrustedQuestionnaireRequest(nativeRequest, state.questionnaire.toolCallId))
    ) {
      setState((previous) => previous ? { ...previous, phase: "error" } : previous);
      return;
    }
    const questions = state.questionnaire.questions;
    const answers = state.answers;
    let value: string | null = null;
    if (state.cursor === questions.length) {
      if (answers.every((answer): answer is InlineAnswer => answer !== null) && matchesReviewRequest(nativeRequest, questions, answers)) value = "提交答案 / Submit answers";
    } else {
      const question = questions[state.cursor];
      const answer = answers[state.cursor];
      if (answer && state.custom && answer.kind === "custom" && matchesCustomRequest(nativeRequest, question)) value = answer.text;
      else if (answer && !state.custom) value = questionResponse(nativeRequest, question, answer);
    }
    if (value === null) {
      setState((previous) => previous ? { ...previous, phase: "error" } : previous);
      return;
    }
    void send({ request: nativeRequest, value, cursor: state.cursor, custom: state.custom });
  }, [scope, state?.scope, state?.phase, state?.cursor, state?.custom, state?.lastResolvedId, request?.id, request?.runtimeGeneration, request?.toolCallId, request?.toolName]);

  if (!current || current.phase === "done") return { element: null, suppressDialog: trustedQuestionnaireRequest };
  const originalPending = request?.id === current.initialId && request.runtimeGeneration === current.generation;
  const suppressDialog = current.phase === "answer" || current.phase === "review"
    ? originalPending || trustedQuestionnaireRequest
    : current.phase === "sending" || current.phase === "error"
      ? originalPending || trustedQuestionnaireRequest
      : false;
  const question = current.questionnaire.questions[current.index];
  const answer = fieldAnswer(question, current.answers[current.index]);
  const setAnswer = (next: InlineAnswer) => setState((previous) => {
    const base = previous?.scope === scope ? previous : candidate;
    if (!base) return previous;
    const answers = [...base.answers];
    answers[base.index] = next;
    return { ...base, answers };
  });
  const commitAnswer = (next: InlineAnswer) => setState((previous) => {
    const base = previous?.scope === scope ? previous : candidate;
    if (!base) return previous;
    const answers = [...base.answers];
    answers[base.index] = next;
    return base.editing || base.index === base.questionnaire.questions.length - 1
      ? { ...base, answers, phase: "review", editing: false, editingOriginal: undefined }
      : { ...base, answers, index: base.index + 1 };
  });
  const handleCustomInputKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey) return;
    handleExtensionDialogInputKeyDown(
      event.nativeEvent,
      inputCompositionActiveRef.current,
      inputCompositionEndAtRef.current,
      () => { if (answer) commitAnswer(answer); },
    );
  };
  const handleCustomInputCompositionStart = () => { inputCompositionActiveRef.current = true; };
  const handleCustomInputCompositionEnd = () => {
    inputCompositionActiveRef.current = false;
    inputCompositionEndAtRef.current = Date.now();
  };
  const handleCustomInputBlur = () => {
    inputCompositionEndAtRef.current = getExtensionDialogInputCompositionEndAtOnBlur(
      inputCompositionActiveRef.current,
      inputCompositionEndAtRef.current,
    );
    inputCompositionActiveRef.current = false;
  };
  const change = (update: Partial<State>) => setState((previous) => previous?.scope === scope ? { ...previous, ...update } : candidate ? { ...candidate, ...update } : previous);
  const valid = Boolean(answer && (answer.kind === "option" || answer.kind === "multi" || answer.text.trim()));
  const label = (item: InlineAnswer | null, index: number) => {
    if (!item) return t("chat.inlineQuestionnaire.unanswered");
    const options = current.questionnaire.questions[index].options;
    if (item.kind === "option") return options[item.index]?.label ?? "";
    if (item.kind === "custom") return item.text;
    return [...item.indices.map((i) => options[i]?.label ?? ""), ...(item.text.trim() ? [item.text] : [])].join("、") || t("chat.inlineQuestionnaire.noSelection");
  };
  const submitAllAnswers = () => change({ phase: "sending", cursor: 0, custom: false });
  const handleReviewSubmitKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    submitAllAnswers();
  };
  const cancel = () => {
    if (!nativeRequest || inFlight.current) return;
    change({ phase: "sending" });
    void send({ request: nativeRequest, cancelled: true, cursor: -1, custom: false });
  };
  const bodyHeight = "max(100px, min(38dvh, 420px, calc(var(--app-viewport-height, 100dvh) - 240px)))";
  const primary: React.CSSProperties = {
    minHeight: 32,
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    padding: "6px 14px",
    border: "1px solid var(--accent)",
    borderRadius: 8,
    color: "var(--accent-contrast, #fff)",
    background: "var(--accent)",
    fontFamily: "inherit",
    fontSize: 12,
    fontWeight: 600,
    lineHeight: 1.25,
    whiteSpace: "nowrap",
    cursor: "pointer",
  };
  const disabledPrimary: React.CSSProperties = {
    ...primary,
    border: "1px solid var(--border)",
    color: "var(--text-dim)",
    background: "var(--bg-hover)",
    cursor: "not-allowed",
  };
  const secondary: React.CSSProperties = {
    minHeight: 32,
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    padding: "6px 12px",
    border: "1px solid var(--border)",
    borderRadius: 8,
    color: "var(--text-muted)",
    background: "var(--bg)",
    fontFamily: "inherit",
    fontSize: 12,
    fontWeight: 500,
    lineHeight: 1.25,
    whiteSpace: "nowrap",
    cursor: "pointer",
  };
  const isCustomAnswer = !question.multiSelect && answer?.kind === "custom";
  const showAnswerAction = question.multiSelect || isCustomAnswer || current.editing;
  const collapsedSummary = current.phase === "answer"
    ? `${current.index + 1} / ${current.questionnaire.questions.length} · ${question.header.trim() || question.question}`
    : current.phase === "review"
      ? t("chat.inlineQuestionnaire.reviewCount", { count: current.questionnaire.questions.length })
      : current.phase === "sending"
        ? t("chat.inlineQuestionnaire.sending")
        : t(current.storageError ? "chat.inlineQuestionnaire.storageFailed" : "chat.inlineQuestionnaire.failed");
  const collapseButtonStyle: React.CSSProperties = {
    minHeight: 28,
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    padding: "3px 8px",
    border: "1px solid var(--border)",
    borderRadius: 7,
    color: "var(--text-muted)",
    background: "var(--bg)",
    fontFamily: "inherit",
    fontSize: 12,
    fontWeight: 500,
    lineHeight: 1.25,
    whiteSpace: "nowrap",
    cursor: "pointer",
  };
  const sectionStyle: React.CSSProperties = { boxSizing: "border-box", width: "100%", minWidth: 0, margin: "0 auto 8px", border: "1px solid var(--border)", borderRadius: 12, background: "var(--bg)", boxShadow: "0 1px 2px rgba(15,23,42,0.04), 0 6px 20px -10px rgba(15,23,42,0.08)", overflow: "hidden", color: "var(--text)" };
  const element = <section className="inline-questionnaire" aria-label={t("chat.inlineQuestionnaire.title")} onPointerDownCapture={onInteraction} onKeyDownCapture={(event) => { onInteraction(); if (current.phase === "answer" || current.phase === "review") handleExtensionDialogEscape(event.nativeEvent, cancel); }} style={sectionStyle}>
    {current.collapsed ? (
      <button type="button" className="inline-questionnaire-collapse inline-questionnaire-collapsed" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, width: "100%", minWidth: 0, minHeight: 38, padding: "8px 12px 8px 16px", border: 0, color: "var(--text-muted)", background: "var(--bg-panel)", fontFamily: "inherit", fontSize: 12, lineHeight: 1.35, textAlign: "left", cursor: "pointer" }} aria-expanded="false" aria-label={t("chat.inlineQuestionnaire.expand")} onClick={() => change({ collapsed: false })}>
        <span aria-live="polite" title={collapsedSummary} style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{collapsedSummary}</span>
        <span style={{ flexShrink: 0, color: "var(--accent)", fontWeight: 600 }}>{t("chat.inlineQuestionnaire.expand")}</span>
      </button>
    ) : <>
    <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, padding: "10px 16px", borderBottom: "1px solid var(--border)", background: "var(--bg-panel)", fontSize: 12, lineHeight: 1.4, color: "var(--text-muted)" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flexWrap: "wrap" }}>
        <strong style={{ fontWeight: 600, color: "var(--text-muted)" }}>{current.phase === "review" ? t("chat.inlineQuestionnaire.review") : t("chat.inlineQuestionnaire.answer")}</strong>
        {current.phase === "answer" && question.header.trim() && (
          <span style={{ fontSize: 12, fontWeight: 600, padding: "1px 7px", borderRadius: 5, background: "var(--bg-selected)", color: "var(--accent)", border: "1px solid color-mix(in srgb, var(--accent) 28%, var(--border))", lineHeight: 1.35 }}>
            {question.header}
          </span>
        )}
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flexShrink: 0 }}>
        <span style={{ fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>{current.phase === "review" ? t("chat.inlineQuestionnaire.reviewCount", { count: current.questionnaire.questions.length }) : `${current.index + 1} / ${current.questionnaire.questions.length}`}{waitingCount > 0 && ` · ${t("chat.extensionMoreWaiting", { count: waitingCount })}`}</span>
        <button type="button" className="inline-questionnaire-collapse" style={collapseButtonStyle} aria-expanded="true" aria-label={t("chat.inlineQuestionnaire.collapse")} onClick={() => change({ collapsed: true })}>{t("chat.inlineQuestionnaire.collapse")}</button>
      </div>
    </header>
    {current.phase === "answer" && <div style={{ maxHeight: bodyHeight, overflowY: "auto", padding: "14px 16px" }}>
      <div role="heading" aria-level={2} aria-live="polite" style={{ fontSize: 14, fontWeight: 650, lineHeight: 1.5, color: "var(--text)", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{question.question}</div>
      {question.multiSelect && <div style={{ marginTop: 4, color: "var(--text-muted)", fontSize: 12, lineHeight: 1.45 }}>{t("chat.inlineQuestionnaire.multiple")}</div>}
      <fieldset style={{ border: 0, margin: "12px 0 0", padding: 0, display: "grid", gap: 8, minWidth: 0 }} aria-label={question.question}>
        {question.options.map((option, index) => {
          const checked = answer?.kind === "option" ? answer.index === index : answer?.kind === "multi" && answer.indices.includes(index);
          return <label key={index} className="inline-questionnaire-option" data-checked={checked ? "true" : "false"} style={{ display: "grid", gridTemplateColumns: "16px minmax(0, 1fr)", gap: 9, alignItems: "center", minWidth: 0, padding: "10px 12px", border: `1px solid ${checked ? "var(--accent)" : "var(--border)"}`, borderRadius: 8, background: checked ? "color-mix(in srgb, var(--accent) 8%, var(--bg))" : "var(--bg)", cursor: "pointer" }}>
            <span style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", height: 21 }}>
              <input type={question.multiSelect ? "checkbox" : "radio"} name={`inline-${current.index}`} checked={checked} onChange={() => {
                if (!question.multiSelect) commitAnswer({ kind: "option", index });
                else { const existing = answer?.kind === "multi" ? answer : { kind: "multi" as const, indices: [], text: "" }; setAnswer({ ...existing, indices: checked ? existing.indices.filter((item) => item !== index) : [...existing.indices, index].sort((a, b) => a - b) }); }
              }} style={{ width: 14, height: 14, margin: 0, accentColor: "var(--accent)", cursor: "pointer" }} />
            </span>
            <span style={{ minWidth: 0 }}>
              <strong style={{ display: "block", fontSize: 13, fontWeight: 600, lineHeight: "20px", color: "var(--text)", overflowWrap: "anywhere" }}>{option.label}</strong>
              {option.description && <span style={{ display: "block", marginTop: 3, color: "var(--text-muted)", fontSize: 13, lineHeight: 1.45, overflowWrap: "anywhere" }}>{option.description}</span>}
              {checked && option.preview && <div inert className="inline-questionnaire-preview" style={{ marginTop: 8, padding: "8px 10px", border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg-panel)", overflowWrap: "anywhere" }}><MarkdownBody>{option.preview}</MarkdownBody></div>}
            </span>
          </label>;
        })}
        {!question.multiSelect && (
          <div className="inline-questionnaire-option" data-checked={isCustomAnswer ? "true" : "false"} style={{ minWidth: 0, border: `1px solid ${isCustomAnswer ? "var(--accent)" : "var(--border)"}`, borderRadius: 8, background: isCustomAnswer ? "color-mix(in srgb, var(--accent) 8%, var(--bg))" : "var(--bg)" }}>
            <label style={{ display: "grid", gridTemplateColumns: "16px minmax(0, 1fr)", gap: 9, alignItems: "center", minWidth: 0, padding: "10px 12px", cursor: "pointer" }}>
              <span style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", height: 21 }}>
                <input
                  type="radio"
                  name={`inline-${current.index}`}
                  checked={isCustomAnswer}
                  onChange={() => {
                    focusCustomTextareaRef.current = true;
                    setAnswer({ kind: "custom", text: answer?.kind === "custom" ? answer.text : "" });
                  }}
                  style={{ width: 14, height: 14, margin: 0, accentColor: "var(--accent)", cursor: "pointer" }}
                />
              </span>
              <span style={{ minWidth: 0 }}>
                <strong style={{ display: "block", fontSize: 13, fontWeight: 600, lineHeight: "20px", color: "var(--text)" }}>{t("chat.inlineQuestionnaire.other")}</strong>
              </span>
            </label>
            {isCustomAnswer && (
              <div className="inline-questionnaire-custom-box" style={{ padding: "0 12px 12px 40px" }}>
                <textarea
                  ref={(node) => {
                    if (node && focusCustomTextareaRef.current) {
                      focusCustomTextareaRef.current = false;
                      node.focus();
                    }
                  }}
                  className="inline-questionnaire-textarea"
                  aria-label={t("chat.inlineQuestionnaire.custom")}
                  value={answer.text}
                  onChange={(event) => setAnswer({ kind: "custom", text: event.target.value })}
                  onKeyDown={handleCustomInputKeyDown}
                  onCompositionStart={handleCustomInputCompositionStart}
                  onCompositionEnd={handleCustomInputCompositionEnd}
                  onBlur={handleCustomInputBlur}
                  placeholder={t("chat.inlineQuestionnaire.placeholder")}
                  rows={2}
                  style={{ boxSizing: "border-box", width: "100%", resize: "vertical", padding: "8px 10px", border: "1px solid var(--border)", borderRadius: 6, color: "var(--text)", background: "var(--bg)", fontFamily: "inherit", fontSize: 13, lineHeight: 1.45 }}
                />
              </div>
            )}
          </div>
        )}
      </fieldset>
      {question.multiSelect && (
        <div style={{ marginTop: 12 }}>
          <div style={{ marginBottom: 6, fontSize: 12, fontWeight: 500, color: "var(--text-muted)" }}>{t("chat.inlineQuestionnaire.custom")}</div>
          <textarea
            className="inline-questionnaire-textarea"
            aria-label={t("chat.inlineQuestionnaire.custom")}
            value={answer?.kind === "multi" ? answer.text : ""}
            onChange={(event) => setAnswer({ ...(answer?.kind === "multi" ? answer : { kind: "multi", indices: [], text: "" }), text: event.target.value })}
            onKeyDown={handleCustomInputKeyDown}
            onCompositionStart={handleCustomInputCompositionStart}
            onCompositionEnd={handleCustomInputCompositionEnd}
            onBlur={handleCustomInputBlur}
            placeholder={t("chat.inlineQuestionnaire.placeholder")}
            rows={2}
            style={{ boxSizing: "border-box", width: "100%", resize: "vertical", padding: "8px 10px", border: "1px solid var(--border)", borderRadius: 6, color: "var(--text)", background: "var(--bg)", fontFamily: "inherit", fontSize: 13, lineHeight: 1.45 }}
          />
        </div>
      )}
    </div>}
    {current.phase === "review" && <ol style={{ maxHeight: bodyHeight, overflowY: "auto", listStyle: "none", padding: "4px 16px", margin: 0 }}>
      {current.questionnaire.questions.map((item, index) => <li key={index} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, padding: "10px 0", borderBottom: index < current.questionnaire.questions.length - 1 ? "1px solid var(--border)" : "none" }}>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ fontSize: 13, fontWeight: 600, lineHeight: "20px", color: "var(--text)" }}>
            <span style={{ color: "var(--text-muted)", fontWeight: 500 }}>{t("chat.inlineQuestionnaire.questionLabel", { number: index + 1 })}</span>
            <span style={{ marginLeft: 8 }}>{item.header || item.question}</span>
          </div>
          <div style={{ marginTop: 3, fontSize: 13, lineHeight: "20px", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
            <span style={{ color: "var(--text-muted)", fontWeight: 500 }}>{t("chat.inlineQuestionnaire.answerLabel")} </span>
            <span style={{ color: "var(--accent)", fontWeight: 600 }}>{label(current.answers[index], index)}</span>
          </div>
        </div>
        <button type="button" className="inline-questionnaire-btn inline-questionnaire-btn-secondary" style={{ ...secondary, minHeight: 30, padding: "5px 10px" }} aria-label={t("chat.inlineQuestionnaire.editQuestion", { number: index + 1 })} onClick={() => change({ phase: "answer", index, editing: true, editingOriginal: current.answers[index] })}>{t("chat.inlineQuestionnaire.edit")}</button>
      </li>)}
    </ol>}
    {current.phase === "sending" && <p role="status" style={{ padding: "14px 16px", margin: 0, fontSize: 13, lineHeight: 1.45, color: "var(--text-muted)" }}>{t("chat.inlineQuestionnaire.sending")}</p>}
    {current.phase === "error" && <div role="alert" style={{ padding: "14px 16px", display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 10, fontSize: 13, lineHeight: 1.45, color: "var(--text)" }}>
      <span>{t(current.storageError ? "chat.inlineQuestionnaire.storageFailed" : "chat.inlineQuestionnaire.failed")}</span>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        {!current.storageError && (current.last
          ? <button type="button" className="inline-questionnaire-btn inline-questionnaire-btn-primary" style={primary} onClick={() => void send(current.last!, true)}>{t("chat.inlineQuestionnaire.retry")}</button>
          : <button type="button" className="inline-questionnaire-btn inline-questionnaire-btn-primary" style={primary} onClick={() => change({ phase: "sending" })}>{t("chat.inlineQuestionnaire.resume")}</button>)}
        <button type="button" className="inline-questionnaire-btn inline-questionnaire-btn-secondary" style={secondary} onClick={() => { if (request) ignored.current.add(`${scope}:${request.id}`); saveDraft(scope, { ...current, phase: "done" }); setState(null); }}>{t("chat.inlineQuestionnaire.original")}</button>
      </div>
    </div>}
    {(current.phase === "answer" || current.phase === "review") && <footer style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, padding: "10px 16px", borderTop: "1px solid var(--border)", background: "var(--bg-panel)", flexWrap: "wrap" }}>
      <button type="button" className="inline-questionnaire-btn inline-questionnaire-btn-secondary" style={secondary} onClick={cancel}>{t("chat.inlineQuestionnaire.cancel")}</button>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", flexWrap: "wrap", gap: 8, marginLeft: "auto" }}>
        {current.phase === "answer" && current.editing && <button type="button" className="inline-questionnaire-btn inline-questionnaire-btn-secondary" style={secondary} onClick={() => { const answers = [...current.answers]; answers[current.index] = current.editingOriginal ?? null; change({ answers, phase: "review", editing: false, editingOriginal: undefined }); }}>{t("chat.inlineQuestionnaire.discard")}</button>}
        {current.phase === "answer" && !current.editing && current.index > 0 && <button type="button" className="inline-questionnaire-btn inline-questionnaire-btn-secondary" style={secondary} onClick={() => change({ index: current.index - 1 })}>{t("chat.inlineQuestionnaire.previous")}</button>}
        {current.phase === "review" ? <button type="button" ref={reviewSubmitRef} className="inline-questionnaire-btn inline-questionnaire-btn-primary" style={primary} onKeyDown={handleReviewSubmitKeyDown} onClick={submitAllAnswers}>{t("chat.inlineQuestionnaire.submit")}</button> : showAnswerAction ? <button type="button" className="inline-questionnaire-btn inline-questionnaire-btn-primary" style={valid ? primary : disabledPrimary} disabled={!valid} onClick={() => {
          if (!answer) return;
          commitAnswer(answer);
        }}>{current.editing ? t("chat.inlineQuestionnaire.save") : current.index === current.questionnaire.questions.length - 1 ? t("chat.inlineQuestionnaire.review") : t("chat.inlineQuestionnaire.next")}</button> : null}
      </div>
    </footer>}
    </>}
  </section>;
  return { element, suppressDialog };
}
