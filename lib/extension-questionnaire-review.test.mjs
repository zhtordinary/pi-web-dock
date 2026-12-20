import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true, moduleCache: false });
const {
  buildQuestionnaireText,
  buildReviewTitle,
  createQuestionnaireReviewExtension,
  reviewQuestionnaireResult,
} = await jiti.import("./extension-questionnaire-review.ts");

const questions = [
  {
    question: "Where should we go?",
    header: "Destination",
    options: [
      { label: "Beach", description: "Relax by the sea." },
      { label: "Mountains", description: "Find quiet trails." },
      { label: "City", description: "Explore museums." },
    ],
  },
  {
    question: "Which abilities?",
    header: "Abilities",
    multiSelect: true,
    options: [
      { label: "Flight", description: "Move through the air." },
      { label: "Speed", description: "Move quickly." },
      { label: "Healing", description: "Restore health." },
    ],
  },
];

const original = {
  answers: [
    { questionIndex: 0, question: questions[0].question, kind: "option", answer: "Beach" },
    { questionIndex: 1, question: questions[1].question, kind: "multi", answer: null, selected: ["Speed"] },
  ],
  cancelled: false,
};

function queuedUi({ selects = [], inputs = [] } = {}) {
  const selectCalls = [];
  const inputCalls = [];
  return {
    select: async (title, options) => {
      selectCalls.push({ title, options });
      return selects.shift();
    },
    input: async (title, placeholder) => {
      inputCalls.push({ title, placeholder });
      return inputs.shift();
    },
    selectCalls,
    inputCalls,
  };
}

test("review summary lists every answer and preserves notes", () => {
  const title = buildReviewTitle(questions, [{ ...original.answers[0], notes: "Bring sunscreen" }, original.answers[1]], "Keep it short");
  assert.match(title, /Destination/);
  assert.match(title, /Beach/);
  assert.match(title, /Abilities/);
  assert.match(title, /Speed/);
  assert.match(title, /Keep it short/);
});

test("review edits a single-select answer before submitting", async () => {
  const ui = queuedUi({
    selects: [
      "修改第 1 题 / Edit 1: Destination",
      "3. City — Explore museums.",
      "提交答案 / Submit answers",
    ],
  });
  const reviewed = await reviewQuestionnaireResult(ui, questions, original);
  assert.equal(reviewed.changed, true);
  assert.equal(reviewed.result.cancelled, false);
  assert.equal(reviewed.result.answers[0].answer, "City");
  assert.equal(reviewed.result.answers[1].answer, null);
  assert.equal(ui.selectCalls.length, 3);
});

test("review edits a multi-select answer and keeps the final summary loop", async () => {
  const ui = queuedUi({
    selects: [
      "修改第 2 题 / Edit 2: Abilities",
      "提交答案 / Submit answers",
    ],
    inputs: ["1,3; custom ability"],
  });
  const reviewed = await reviewQuestionnaireResult(ui, questions, original);
  assert.equal(reviewed.changed, true);
  assert.deepEqual(reviewed.result.answers[1].selected, ["Flight", "Healing"]);
  assert.equal(reviewed.result.answers[1].answer, "custom ability");
});

test("cancel from the final review becomes an explicit cancelled result", async () => {
  const ui = queuedUi({ selects: ["取消 / Cancel"] });
  const reviewed = await reviewQuestionnaireResult(ui, questions, original);
  assert.equal(reviewed.changed, true);
  assert.equal(reviewed.result.cancelled, true);
  assert.deepEqual(reviewed.result.answers, original.answers);
});

test("modified answers regenerate the model-facing result envelope", () => {
  const text = buildQuestionnaireText(questions, {
    ...original,
    answers: [{ ...original.answers[0], answer: "City" }, original.answers[1]],
  });
  assert.match(text, /User has answered your questions/);
  assert.match(text, /Where should we go\?\"=\"City/);
  assert.match(text, /Which abilities\?\"=\"Speed/);
});

test("the Reader extension waits for review and replaces cancelled results", async () => {
  let handler;
  createQuestionnaireReviewExtension().factory({
    on(name, callback) {
      assert.equal(name, "tool_result");
      handler = callback;
    },
  });
  const ui = queuedUi({ selects: ["取消 / Cancel"] });
  const changed = await handler({
    toolName: "ask_user_question",
    toolCallId: "question-1",
    input: { questions },
    content: [{ type: "text", text: "old result" }],
    details: original,
    isError: false,
  }, { ui });
  assert.equal(changed.isError, false);
  assert.equal(changed.details.cancelled, true);
  assert.equal(changed.content[0].text, "User declined to answer questions");
});

test("the Reader extension leaves errors, cancelled tools, and submitted results untouched", async () => {
  let handler;
  createQuestionnaireReviewExtension().factory({ on(_name, callback) { handler = callback; } });
  const base = {
    toolName: "ask_user_question",
    toolCallId: "question-1",
    input: { questions },
    content: [{ type: "text", text: "original" }],
    details: original,
    isError: false,
  };
  const error = await handler({ ...base, isError: true }, { ui: queuedUi() });
  assert.equal(error, undefined);
  const cancelled = await handler({ ...base, details: { ...original, cancelled: true } }, { ui: queuedUi() });
  assert.equal(cancelled, undefined);
  const submitted = await handler({ ...base }, { ui: queuedUi({ selects: ["提交答案 / Submit answers"] }) });
  assert.equal(submitted, undefined);
});
