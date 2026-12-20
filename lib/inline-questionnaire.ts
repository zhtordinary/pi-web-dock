import type { AgentMessage, ExtensionUiRequest, ToolCallContent } from "./types";

export interface InlineQuestionOption {
  label: string;
  description: string;
  preview?: string;
}

export interface InlineQuestion {
  header: string;
  question: string;
  options: InlineQuestionOption[];
  multiSelect: boolean;
}

export interface InlineQuestionnaire {
  toolCallId: string;
  questions: InlineQuestion[];
}

export type InlineQuestionnaireRequest = Extract<ExtensionUiRequest, { method: "select" | "input" }>;

export type InlineAnswer =
  | { kind: "option"; index: number }
  | { kind: "custom"; text: string }
  | { kind: "multi"; indices: number[]; text: string };

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export interface QuestionnaireReceipt {
  cancelled: boolean;
  answers: Array<{ question: string; answer: string; notes?: string }>;
  globalNote?: string;
}

export function readQuestionnaireReceipt(message: AgentMessage): QuestionnaireReceipt | null {
  if (message.role !== "toolResult" || message.toolName !== "ask_user_question" || message.isError || !object(message.details)) return null;
  const details = message.details;
  if (typeof details.cancelled !== "boolean" || !Array.isArray(details.answers)) return null;
  if (details.cancelled) return { cancelled: true, answers: [] };
  const answers: QuestionnaireReceipt["answers"] = [];
  for (const entry of details.answers) {
    if (!object(entry) || typeof entry.question !== "string" || (entry.answer !== null && typeof entry.answer !== "string")
      || (entry.selected !== undefined && (!Array.isArray(entry.selected) || !entry.selected.every((item: unknown) => typeof item === "string")))
      || (entry.notes !== undefined && typeof entry.notes !== "string")) return null;
    const values = [...((entry.selected as string[] | undefined) ?? []), ...(typeof entry.answer === "string" && entry.answer ? [entry.answer] : [])];
    answers.push({ question: entry.question, answer: values.join(", "), ...(entry.notes ? { notes: entry.notes } : {}) });
  }
  return { cancelled: false, answers, ...(typeof details.globalNote === "string" && details.globalNote ? { globalNote: details.globalNote } : {}) };
}

/** Only use complete, unambiguous input belonging to one unfinished tool call. */
export function findInlineQuestionnaire(messages: readonly AgentMessage[], activeToolId?: string): InlineQuestionnaire | null {
  const completed = new Set(messages.flatMap((message) => message.role === "toolResult" ? [message.toolCallId] : []));
  const calls: ToolCallContent[] = messages.flatMap((message) => message.role === "assistant"
    ? message.content.filter((block): block is ToolCallContent => block.type === "toolCall" && block.toolName === "ask_user_question" && !completed.has(block.toolCallId) && (!activeToolId || block.toolCallId === activeToolId))
    : []);
  if (calls.length !== 1) return null;
  const call = calls[0];
  const raw = call.input.questions;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 4) return null;
  const questions: InlineQuestion[] = [];
  for (const entry of raw) {
    if (!object(entry) || typeof entry.header !== "string" || typeof entry.question !== "string"
      || !Array.isArray(entry.options) || entry.options.length < 2 || entry.options.length > 4
      || (entry.multiSelect !== undefined && typeof entry.multiSelect !== "boolean")) return null;
    const options: InlineQuestionOption[] = [];
    for (const option of entry.options) {
      if (!object(option) || typeof option.label !== "string" || typeof option.description !== "string"
        || (option.preview !== undefined && typeof option.preview !== "string")) return null;
      options.push({ label: option.label, description: option.description, ...(option.preview === undefined ? {} : { preview: option.preview }) });
    }
    questions.push({ header: entry.header, question: entry.question, options, multiSelect: entry.multiSelect === true });
  }
  return { toolCallId: call.toolCallId, questions };
}

function questionPrefix(question: InlineQuestion): string {
  return `${question.header ? `[${question.header}] ` : ""}${question.question}`;
}

function optionText(option: InlineQuestionOption, index: number): string {
  return `${index + 1}. ${option.label} — ${option.description}`;
}

/** Check the actual advertised prompt before answering it; a mismatched request stays untouched. */
export function matchesQuestionRequest(request: InlineQuestionnaireRequest, question: InlineQuestion): boolean {
  const prefix = questionPrefix(question);
  if (request.title !== prefix && !request.title.startsWith(`${prefix}\n\n`)) return false;
  if (question.multiSelect) {
    if (request.method !== "input") return false;
    const lines = question.options.map(optionText).join("\n");
    return request.title.startsWith(`${prefix}\n\n${lines}\n\n`);
  }
  return request.method === "select"
    && request.options.length === question.options.length + 1
    && question.options.every((option, index) => request.options[index] === optionText(option, index))
    && typeof request.options.at(-1) === "string" && request.options.at(-1)!.length > 0;
}

export function questionResponse(request: InlineQuestionnaireRequest, question: InlineQuestion, answer: InlineAnswer): string | null {
  if (!matchesQuestionRequest(request, question)) return null;
  if (question.multiSelect) {
    if (answer.kind !== "multi" || answer.indices.some((index) => !Number.isInteger(index) || index < 0 || index >= question.options.length)
      || new Set(answer.indices).size !== answer.indices.length) return null;
    const numbers = answer.indices.map((index) => index + 1).join(",");
    return answer.text.trim() ? `${numbers}; ${answer.text}` : numbers;
  }
  if (request.method !== "select") return null;
  if (answer.kind === "option" && Number.isInteger(answer.index) && answer.index >= 0 && answer.index < question.options.length) return request.options[answer.index];
  if (answer.kind === "custom" && answer.text.trim()) return request.options[question.options.length];
  return null;
}

export function matchesCustomRequest(request: InlineQuestionnaireRequest, question: InlineQuestion): boolean {
  if (request.method !== "input") return false;
  const prefix = questionPrefix(question);
  const lines = question.options.map(optionText).join("\n");
  return request.title.startsWith(`${prefix}\n\n${lines}\n\n`) && request.placeholder === "";
}

export function matchesReviewRequest(request: InlineQuestionnaireRequest, questions: readonly InlineQuestion[], answers: readonly InlineAnswer[]): boolean {
  if (request.method !== "select" || answers.length !== questions.length) return false;
  const lines = ["检查你的答案 / Review your answers", ""];
  for (let index = 0; index < questions.length; index += 1) {
    const question = questions[index];
    const answer = answers[index];
    let text: string;
    if (answer.kind === "option" && !question.multiSelect && question.options[answer.index]) text = question.options[answer.index].label;
    else if (answer.kind === "custom" && !question.multiSelect && answer.text.trim()) text = answer.text;
    else if (answer.kind === "multi" && question.multiSelect
      && answer.indices.every((item) => Number.isInteger(item) && item >= 0 && item < question.options.length)
      && new Set(answer.indices).size === answer.indices.length) {
      text = [...answer.indices.map((item) => question.options[item].label), ...(answer.text.trim() ? [answer.text.trim()] : [])].join(", ") || "(no input)";
    } else return false;
    lines.push(`${index + 1}. ${question.header || question.question}`, `   → ${text}`);
  }
  const choices = ["提交答案 / Submit answers", ...questions.map((question, index) => `修改第 ${index + 1} 题 / Edit ${index + 1}: ${question.header || `Q${index + 1}`}`), "取消 / Cancel"];
  return request.title === lines.join("\n") && request.options.length === choices.length && choices.every((choice, index) => request.options[index] === choice);
}
