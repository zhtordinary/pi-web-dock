import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { findInlineQuestionnaire, matchesQuestionRequest, matchesCustomRequest, matchesReviewRequest, questionResponse, readQuestionnaireReceipt } =
  await createJiti(import.meta.url, { tsconfigPaths: true }).import("./inline-questionnaire.ts");

const questions = [
  { header: "账单", question: "归属哪个账号？", options: [
    { label: "工作", description: "工作账号" }, { label: "个人", description: "个人账号", preview: "示例" },
  ] },
  { header: "范围", question: "整理什么？", multiSelect: true, options: [
    { label: "消费", description: "消费记录" }, { label: "退款", description: "退款记录" },
  ] },
];
const call = { type: "toolCall", toolCallId: "call-1", toolName: "ask_user_question", input: { questions } };
const assistant = (...content) => ({ role: "assistant", content });
const select = { type: "extension_ui_request", id: "request-1", method: "select", title: "[账单] 归属哪个账号？\n\n--- 2. 个人 preview ---\n示例", options: ["1. 工作 — 工作账号", "2. 个人 — 个人账号", "3. Type something."] };
const multi = { type: "extension_ui_request", id: "request-2", method: "input", title: "[范围] 整理什么？\n\n1. 消费 — 消费记录\n2. 退款 — 退款记录\n\nEnter numbers", placeholder: "1,3; custom answer" };

test("a receipt is based on the actual tool result and never exposes cancelled answers", () => {
  const message = { role: "toolResult", toolName: "ask_user_question", toolCallId: "call-1", content: [], details: { cancelled: false, answers: [
    { question: "账号？", answer: "工作" }, { question: "范围？", answer: "备注", selected: ["消费", "退款"] },
  ] } };
  assert.deepEqual(readQuestionnaireReceipt(message), { cancelled: false, answers: [{ question: "账号？", answer: "工作" }, { question: "范围？", answer: "消费, 退款, 备注" }] });
  assert.deepEqual(readQuestionnaireReceipt({ ...message, details: { ...message.details, cancelled: true } }), { cancelled: true, answers: [] });
  assert.equal(readQuestionnaireReceipt({ ...message, isError: true }), null);
  assert.equal(readQuestionnaireReceipt({ ...message, toolName: "other" }), null);
  assert.equal(readQuestionnaireReceipt({ ...message, details: { cancelled: false, answers: [{ question: "bad", answer: 3 }] } }), null);
});

test("find exactly one complete unfinished questionnaire", () => {
  const found = findInlineQuestionnaire([assistant(call)]);
  assert.equal(found.toolCallId, "call-1");
  assert.equal(found.questions.length, 2);
  assert.equal(found.questions[0].multiSelect, false);
  assert.equal(found.questions[1].multiSelect, true);
  assert.equal(findInlineQuestionnaire([assistant(call), { role: "toolResult", toolCallId: "call-1" }]), null);
  assert.equal(findInlineQuestionnaire([assistant(call, { ...call, toolCallId: "call-2" })]), null);
  assert.equal(findInlineQuestionnaire([assistant({ ...call, input: { questions: [{ ...questions[0], options: [] }] } })]), null);
});

test("match only the advertised prompt and exact options", () => {
  const [single, multiple] = findInlineQuestionnaire([assistant(call)]).questions;
  assert.equal(matchesQuestionRequest(select, single), true);
  assert.equal(matchesQuestionRequest({ ...select, options: ["wrong", ...select.options.slice(1)] }, single), false);
  assert.equal(matchesQuestionRequest({ ...select, title: "[账单] 归属哪个账号？ extra" }, single), false);
  assert.equal(matchesQuestionRequest(multi, multiple), true);
  assert.equal(matchesQuestionRequest({ ...multi, title: multi.title.replace("退款记录", "different") }, multiple), false);
});

test("translate staged answers to original extension responses", () => {
  const [single, multiple] = findInlineQuestionnaire([assistant(call)]).questions;
  assert.equal(questionResponse(select, single, { kind: "option", index: 1 }), select.options[1]);
  assert.equal(questionResponse(select, single, { kind: "custom", text: "保留原始输入" }), select.options[2]);
  assert.equal(questionResponse(select, single, { kind: "custom", text: "  " }), null);
  assert.equal(questionResponse(multi, multiple, { kind: "multi", indices: [0, 1], text: "跨月; 对账" }), "1,2; 跨月; 对账");
  assert.equal(questionResponse(multi, multiple, { kind: "multi", indices: [2], text: "" }), null);
  assert.equal(questionResponse(multi, multiple, { kind: "multi", indices: [1, 1], text: "" }), null);
});

test("review must exactly match all staged answers and advertised actions", () => {
  const parsed = findInlineQuestionnaire([assistant(call)]).questions;
  const answers = [{ kind: "custom", text: " 自定义 " }, { kind: "multi", indices: [0, 1], text: " 增补 " }];
  const review = { type: "extension_ui_request", id: "review", method: "select",
    title: "检查你的答案 / Review your answers\n\n1. 账单\n   →  自定义 \n2. 范围\n   → 消费, 退款, 增补",
    options: ["提交答案 / Submit answers", "修改第 1 题 / Edit 1: 账单", "修改第 2 题 / Edit 2: 范围", "取消 / Cancel"] };
  assert.equal(matchesReviewRequest(review, parsed, answers), true);
  assert.equal(matchesReviewRequest({ ...review, title: review.title.replace("退款", "别的") }, parsed, answers), false);
  assert.equal(matchesReviewRequest({ ...review, options: ["提交答案 / Submit answers"] }, parsed, answers), false);
});

test("custom input is a separate request, not the original select", () => {
  const single = findInlineQuestionnaire([assistant(call)]).questions[0];
  const input = { type: "extension_ui_request", id: "request-3", method: "input", title: "[账单] 归属哪个账号？\n\n1. 工作 — 工作账号\n2. 个人 — 个人账号\n\nType your answer:", placeholder: "" };
  assert.equal(matchesCustomRequest(input, single), true);
  assert.equal(matchesCustomRequest(select, single), false);
  assert.equal(matchesCustomRequest({ ...input, placeholder: "else" }, single), false);
});
