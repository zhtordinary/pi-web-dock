import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";

const QUESTIONNAIRE_TOOL = "ask_user_question";
const DECLINE_MESSAGE = "User declined to answer questions";
const ENVELOPE_PREFIX = "User has answered your questions:";
const ENVELOPE_SUFFIX = "You can now continue with the user's answers in mind.";
const REVIEW_TITLE = "检查你的答案 / Review your answers";
const SUBMIT_LABEL = "提交答案 / Submit answers";
const CANCEL_LABEL = "取消 / Cancel";
const EDIT_LABEL = (index: number, header: string): string => `修改第 ${index + 1} 题 / Edit ${index + 1}: ${header}`;
const OTHER_LABEL = "输入内容 / Type something";
const MULTI_PLACEHOLDER = "1,3; 自定义答案 / custom answer";

export interface ReviewOption {
  label: string;
  description: string;
  preview?: string;
}

export interface ReviewQuestion {
  question: string;
  header: string;
  options: ReviewOption[];
  multiSelect?: boolean;
}

export interface ReviewAnswer {
  questionIndex: number;
  question: string;
  kind: "option" | "custom" | "multi";
  answer: string | null;
  selected?: string[];
  notes?: string;
  preview?: string;
}

export interface ReviewResult {
  answers: ReviewAnswer[];
  cancelled: boolean;
  globalNote?: string;
  unanswered?: number[];
  error?: string;
}

export interface QuestionnaireReviewUi {
  select(title: string, options: string[]): Promise<string | undefined>;
  input(title: string, placeholder?: string): Promise<string | undefined>;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isReviewQuestion(value: unknown): value is ReviewQuestion {
  if (!record(value) || typeof value.question !== "string" || typeof value.header !== "string" || !Array.isArray(value.options)) {
    return false;
  }
  return value.options.every((option) =>
    record(option) && typeof option.label === "string" && typeof option.description === "string"
    && (option.preview === undefined || typeof option.preview === "string"),
  );
}

function isReviewAnswer(value: unknown): value is ReviewAnswer {
  if (!record(value) || typeof value.questionIndex !== "number" || typeof value.question !== "string"
    || !["option", "custom", "multi"].includes(String(value.kind))
    || (value.answer !== null && typeof value.answer !== "string")) return false;
  return value.selected === undefined || (Array.isArray(value.selected) && value.selected.every((item) => typeof item === "string"));
}

function readQuestions(value: unknown): ReviewQuestion[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || !value.every(isReviewQuestion)) return undefined;
  return value as ReviewQuestion[];
}

function readResult(value: unknown): ReviewResult | undefined {
  if (!record(value) || typeof value.cancelled !== "boolean" || !Array.isArray(value.answers)
    || !value.answers.every(isReviewAnswer)) return undefined;
  // SAFETY: isReviewAnswer validates every array member; the remaining optional fields are preserved structurally.
  return value as unknown as ReviewResult;
}

function formatAnswerScalar(answer: ReviewAnswer): string {
  if (answer.kind === "multi") {
    const values = [...(answer.selected ?? [])];
    if (answer.answer) values.push(answer.answer);
    return values.length > 0 ? values.join(", ") : "(no input)";
  }
  return answer.answer || "(no input)";
}

function formatOption(option: ReviewOption, index: number): string {
  return `${index + 1}. ${option.label} — ${option.description}`;
}

function parseIndex(value: string, count: number): number | undefined {
  if (!/^\d+\.?$/.test(value.trim())) return undefined;
  const index = Number.parseInt(value, 10) - 1;
  return index >= 0 && index < count ? index : undefined;
}

function preserveNotes(answer: ReviewAnswer | undefined, next: ReviewAnswer): ReviewAnswer {
  return answer?.notes ? { ...next, notes: answer.notes } : next;
}

function resolveSingleSelection(chosen: string, options: readonly string[], question: ReviewQuestion): number | undefined {
  const exact = options.indexOf(chosen);
  if (exact >= 0) return exact;
  const numeric = parseIndex(chosen.trim(), options.length);
  if (numeric !== undefined) return numeric;
  const label = question.options.findIndex((option) => option.label === chosen.trim());
  return label >= 0 ? label : undefined;
}

function parseMultiAnswer(value: string, question: ReviewQuestion, questionIndex: number, old?: ReviewAnswer): ReviewAnswer {
  const trimmed = value.trim();
  if (trimmed.length === 0) return preserveNotes(old, {
    questionIndex,
    question: question.question,
    kind: "multi",
    answer: null,
    selected: [],
  });

  const [selectionPart = "", ...customParts] = trimmed.split(";");
  const selection = selectionPart.trim();
  const custom = customParts.join(";").trim();
  const tokens = selection.split(/[,\s]+/).filter((token) => token.length > 0);
  const indices = tokens.map((token) => parseIndex(token, question.options.length));
  if (selection.length === 0 || indices.every((index): index is number => index !== undefined)) {
    const selected: string[] = [];
    for (const index of indices) {
      if (index === undefined) continue;
      const label = question.options[index]?.label;
      if (label && !selected.includes(label)) selected.push(label);
    }
    return preserveNotes(old, {
      questionIndex,
      question: question.question,
      kind: "multi",
      answer: custom || null,
      selected,
    });
  }
  return preserveNotes(old, {
    questionIndex,
    question: question.question,
    kind: "multi",
    answer: trimmed,
    selected: [],
  });
}

async function editQuestion(
  ui: QuestionnaireReviewUi,
  question: ReviewQuestion,
  questionIndex: number,
  old: ReviewAnswer | undefined,
): Promise<ReviewAnswer | undefined> {
  const header = question.header ? `[${question.header}] ` : "";
  if (question.multiSelect) {
    const options = question.options.map(formatOption).join("\n");
    const value = await ui.input(
      `${header}${question.question}\n\n${options}\n\n输入所有选项编号，逗号分隔；可用分号追加自定义答案 / Enter numbers separated by commas; use semicolon for custom text`,
      MULTI_PLACEHOLDER,
    );
    return value === undefined ? undefined : parseMultiAnswer(value, question, questionIndex, old);
  }

  const options = question.options.map(formatOption);
  options.push(`${question.options.length + 1}. ${OTHER_LABEL}`);
  const chosen = await ui.select(`${header}${question.question}`, options);
  if (chosen === undefined) return undefined;
  const reply = chosen.trim();
  if (!reply) return undefined;
  const index = resolveSingleSelection(chosen, options, question);
  if (index === undefined) return preserveNotes(old, {
    questionIndex,
    question: question.question,
    kind: "custom",
    answer: reply,
  });
  if (index < question.options.length) {
    const option = question.options[index]!;
    return preserveNotes(old, {
      questionIndex,
      question: question.question,
      kind: "option",
      answer: option.label,
      ...(option.preview ? { preview: option.preview } : {}),
    });
  }

  const typed = await ui.input(
    `${header}${question.question}\n\n${question.options.map(formatOption).join("\n")}\n\n${OTHER_LABEL}`,
    "",
  );
  return typed === undefined || typed.trim().length === 0
    ? undefined
    : preserveNotes(old, { questionIndex, question: question.question, kind: "custom", answer: typed });
}

export function buildReviewTitle(questions: readonly ReviewQuestion[], answers: readonly ReviewAnswer[], globalNote?: string): string {
  const byIndex = new Map(answers.map((answer) => [answer.questionIndex, answer]));
  const lines = [REVIEW_TITLE, ""];
  for (let index = 0; index < questions.length; index += 1) {
    const question = questions[index]!;
    const answer = byIndex.get(index);
    lines.push(`${index + 1}. ${question.header || question.question}`);
    lines.push(`   → ${answer ? formatAnswerScalar(answer) : "(未回答 / unanswered)"}`);
  }
  if (globalNote) lines.push("", `备注 / Note: ${globalNote}`);
  return lines.join("\n");
}

export function buildQuestionnaireText(questions: readonly ReviewQuestion[], result: ReviewResult): string {
  if (result.cancelled) return DECLINE_MESSAGE;
  const byIndex = new Map(result.answers.map((answer) => [answer.questionIndex, answer]));
  const segments: string[] = [];
  const unanswered: number[] = [];
  for (let index = 0; index < questions.length; index += 1) {
    const answer = byIndex.get(index);
    if (!answer) {
      unanswered.push(index);
      continue;
    }
    const parts = [`"${answer.question}"="${formatAnswerScalar(answer)}"`];
    if (answer.preview) parts.push(`selected preview: ${answer.preview}`);
    if (answer.notes) parts.push(`user notes: ${answer.notes}`);
    segments.push(`${parts.join(". ")}.`);
  }
  if (unanswered.length > 0) {
    segments.push(`unanswered: ${unanswered.map((index) => `"${questions[index]?.question}"`).join(", ")}.`);
  }
  if (result.globalNote) segments.push(`global note: ${result.globalNote}.`);
  if (segments.length === 0) return DECLINE_MESSAGE;
  return `${ENVELOPE_PREFIX} ${segments.join(" ")} ${ENVELOPE_SUFFIX}`;
}

export async function reviewQuestionnaireResult(
  ui: QuestionnaireReviewUi,
  questions: readonly ReviewQuestion[],
  original: ReviewResult,
): Promise<{ result: ReviewResult; changed: boolean }> {
  let result: ReviewResult = { ...original, answers: [...original.answers] };
  let changed = false;
  const choices = [SUBMIT_LABEL, ...questions.map((question, index) => EDIT_LABEL(index, question.header || `Q${index + 1}`)), CANCEL_LABEL];
  for (;;) {
    const choice = await ui.select(buildReviewTitle(questions, result.answers, result.globalNote), choices);
    if (choice === undefined || choice === CANCEL_LABEL) {
      return { result: { ...result, cancelled: true }, changed: true };
    }
    if (choice === SUBMIT_LABEL) return { result: { ...result, cancelled: false }, changed };
    const editIndex = choices.indexOf(choice) - 1;
    if (editIndex < 0 || editIndex >= questions.length) continue;
    const old = result.answers.find((answer) => answer.questionIndex === editIndex);
    const edited = await editQuestion(ui, questions[editIndex]!, editIndex, old);
    if (!edited) continue;
    const answers = result.answers.filter((answer) => answer.questionIndex !== editIndex);
    answers.push(edited);
    answers.sort((left, right) => left.questionIndex - right.questionIndex);
    const next = { ...result, answers, cancelled: false };
    delete next.unanswered;
    result = next;
    changed = true;
  }
}

export function createQuestionnaireReviewExtension(): InlineExtension {
  return {
    name: "pi-web-questionnaire-review",
    hidden: true,
    factory: (pi) => {
      pi.on("tool_result", async (event, ctx) => {
        if (event.toolName !== QUESTIONNAIRE_TOOL || event.isError) return;
        const questions = readQuestions(event.input.questions);
        const original = readResult(event.details);
        if (!questions || !original || original.cancelled) return;
        const reviewed = await reviewQuestionnaireResult(ctx.ui, questions, original);
        if (!reviewed.changed) return;
        return {
          content: [{ type: "text" as const, text: buildQuestionnaireText(questions, reviewed.result) }],
          details: reviewed.result,
          isError: false,
        };
      });
    },
  };
}
