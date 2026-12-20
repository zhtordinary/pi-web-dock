import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import test from "node:test";
import * as React from "react";
import { createRoot } from "react-dom/client";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { fsCache: false, jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { useInlineQuestionnaire } = await jiti.import("./InlineQuestionnaire.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

const questions = [
  { header: "账号", question: "哪个账号？", multiSelect: false, options: [{ label: "工作", description: "工作账号" }, { label: "个人", description: "个人账号" }] },
  { header: "范围", question: "整理哪些？", multiSelect: true, options: [{ label: "消费", description: "消费记录" }, { label: "退款", description: "退款记录" }] },
  { header: "备注", question: "需要说明什么？", multiSelect: false, options: [{ label: "无", description: "没有补充" }, { label: "跨月", description: "跨月退款" }] },
];
const questionnaire = { toolCallId: "tool-1", questions };
const req = (id, method, title, extra) => ({ type: "extension_ui_request", id, runtimeGeneration: "generation-1", method, title, ...extra });
const requests = [
  req("select-1", "select", "[账号] 哪个账号？", { options: ["1. 工作 — 工作账号", "2. 个人 — 个人账号", "3. Type something."] }),
  req("multi-1", "input", "[范围] 整理哪些？\n\n1. 消费 — 消费记录\n2. 退款 — 退款记录\n\nEnter numbers", { placeholder: "1,3; custom answer" }),
  req("select-2", "select", "[备注] 需要说明什么？", { options: ["1. 无 — 没有补充", "2. 跨月 — 跨月退款", "3. Type something."] }),
  req("custom-1", "input", "[备注] 需要说明什么？\n\n1. 无 — 没有补充\n2. 跨月 — 跨月退款\n\nType your answer:", { placeholder: "" }),
  req("review-1", "select", "检查你的答案 / Review your answers\n\n1. 账号\n   → 工作\n2. 范围\n   → 消费, 退款\n3. 备注\n   → 退款属于上月", { options: ["提交答案 / Submit answers", "修改第 1 题 / Edit 1: 账号", "修改第 2 题 / Edit 2: 范围", "修改第 3 题 / Edit 3: 备注", "取消 / Cancel"] }),
];

async function setup({ failFirst = false, replayFirst = false, storageUnavailable = false, replyOnRequestCommit = false, questionnaire: testQuestionnaire = questionnaire, requests: testRequests = requests } = {}) {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://reader.test/", pretendToBeVisual: true });
  if (storageUnavailable) Object.defineProperty(dom.window.Storage.prototype, "setItem", { configurable: true, value() { throw new Error("storage unavailable"); } });
  Object.defineProperty(dom.window.HTMLElement.prototype, "attachEvent", { configurable: true, value(type, handler) { this.addEventListener(type.slice(2), handler); } });
  Object.defineProperty(dom.window.HTMLElement.prototype, "detachEvent", { configurable: true, value(type, handler) { this.removeEventListener(type.slice(2), handler); } });
  const previous = new Map();
  for (const [name, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, sessionStorage: dom.window.sessionStorage, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true })) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const container = document.createElement("div"); document.body.appendChild(container);
  const root = createRoot(container);
  const sent = [];
  const replayed = new Set();
  let setRequest, setScope, current = 0, pendingReply;
  function App() {
    const [request, update] = React.useState(testRequests[current] ?? null); setRequest = update;
    const [scope, updateScope] = React.useState("fixture"); setScope = updateScope;
    React.useLayoutEffect(() => {
      if (pendingReply && pendingReply.nextId === (request?.id ?? null)) {
        const { resolve } = pendingReply; pendingReply = undefined; resolve();
      }
    }, [request]);
    const result = useInlineQuestionnaire({ questionnaire: testQuestionnaire, request, activeToolId: "tool-1", scope, onInteraction() {}, respond: async (actual, response) => {
      sent.push({ id: actual.id, ...response });
      if (failFirst) { failFirst = false; return "unconfirmed"; }
      if (replayFirst) { replayFirst = false; replayed.add(actual.id); current += 1; update(testRequests[current] ?? null); return "replayed"; }
      if (replayed.has(actual.id)) return "replayed";
      if (actual.id !== testRequests[current].id) return "unconfirmed";
      current += 1;
      if (replyOnRequestCommit) await new Promise(resolve => {
        pendingReply = { nextId: testRequests[current]?.id ?? null, resolve };
        update(testRequests[current] ?? null);
      });
      else update(testRequests[current] ?? null);
      return "accepted";
    } });
    return React.createElement(React.Fragment, null, result.element, React.createElement("span", { id: "suppressed" }, String(result.suppressDialog)));
  }
  const view = () => React.createElement(I18nProvider, { initialLocale: "zh-CN" }, React.createElement(App));
  await React.act(async () => { root.render(view()); await tick(); });
  const click = async (target) => { assert.ok(target); await React.act(async () => { target.click(); await tick(); }); };
  const button = (name) => [...container.querySelectorAll("button")].find(item => item.textContent === name || item.getAttribute("aria-label") === name);
  const setText = async (value) => { const el = container.querySelector("textarea"); assert.ok(el); const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value").set; await React.act(async () => { el.focus(); setter.call(el, value); const event = new dom.window.Event("propertychange", { bubbles: true }); Object.defineProperty(event, "propertyName", { value: "value" }); el.dispatchEvent(event); el.dispatchEvent(new dom.window.Event("input", { bubbles: true })); el.dispatchEvent(new dom.window.Event("change", { bubbles: true })); await tick(); }); };
  return { container, sent, click, button, setText, setRequest, setScope, async remount() { await React.act(async () => { root.render(null); await tick(); root.render(view()); await tick(); }); }, async close() { await React.act(async () => { root.unmount(); await tick(); }); dom.window.close(); for (const [name, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name]; } } };
}

async function fillAndReview(h) {
  await h.click(h.container.querySelector('input[type="radio"]'));
  await h.click(h.container.querySelectorAll('input[type="checkbox"]')[0]);
  await h.click(h.container.querySelectorAll('input[type="checkbox"]')[1]);
  await h.click(h.button("下一题"));
  await h.click(h.container.querySelectorAll('input[type="radio"]')[2]);
  await h.setText("退款属于上月");
  await h.click(h.button("核对答案"));
}

test("three questions can be reviewed and a single answer edited before original RPC requests are submitted", async () => {
  const h = await setup();
  try {
    assert.equal(h.container.querySelector("#suppressed").textContent, "true");
    await fillAndReview(h);
    assert.match(h.container.textContent, /消费、退款/);
    await h.click(h.button("修改第 2 题"));
    await h.click(h.button("保存并回到核对"));
    assert.match(h.container.textContent, /退款属于上月/);
    assert.equal(h.sent.length, 0);
    await h.click(h.button("提交全部答案"));
    for (let i = 0; i < 8; i += 1) await React.act(async () => { await tick(); });
    assert.deepEqual(h.sent, [
      { id: "select-1", value: "1. 工作 — 工作账号" },
      { id: "multi-1", value: "1,2" },
      { id: "select-2", value: "3. Type something." },
      { id: "custom-1", value: "退款属于上月" },
      { id: "review-1", value: "提交答案 / Submit answers" },
    ]);
  } finally { await h.close(); }
});

test("review submits all answers with Enter", async () => {
  const h = await setup();
  try {
    await fillAndReview(h);
    const submit = h.button("提交全部答案");
    assert.ok(submit);
    assert.equal(document.activeElement?.textContent, submit.textContent, "review should focus the submit action");
    const event = new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await React.act(async () => { submit.dispatchEvent(event); await tick(); });
    assert.equal(event.defaultPrevented, true, "Enter must be consumed by the submit action");
    for (let i = 0; i < 8; i += 1) await React.act(async () => { await tick(); });
    assert.equal(h.sent.at(-1).id, "review-1");
  } finally { await h.close(); }
});

test("inline questionnaire auto-advances single choices and keeps review typography explicit", async () => {
  const h = await setup();
  try {
    const section = h.container.querySelector('section[aria-label="问答"]');
    const header = section?.querySelector("header");
    const heading = section?.querySelector('[role="heading"]');
    const fieldset = section?.querySelector("fieldset");
    const footer = section?.querySelector("footer");
    const cancel = h.button("取消问答");
    assert.ok(section && header && heading && fieldset && footer && cancel);
    assert.equal(header.style.fontSize, "12px");
    assert.match(header.textContent ?? "", /账号/);
    assert.equal(heading.style.fontSize, "14px");
    assert.equal(h.container.querySelector("textarea"), null, "unanswered single-select must not render the custom textarea prematurely");
    assert.equal(h.button("下一题"), undefined, "single-choice questions advance from the selected option");
    assert.equal(footer.contains(cancel), true);
    assert.equal(footer.style.justifyContent, "space-between");
    assert.match(footer.style.borderTop, /1px solid var\(--border\)/);
    assert.equal(cancel.style.fontSize, "12px");
    assert.equal(cancel.style.color, "var(--text-muted)");
    assert.equal(cancel.style.background, "var(--bg)");

    const firstOption = fieldset.querySelector("label");
    assert.equal(firstOption?.style.display, "grid");
    assert.equal(firstOption?.style.gridTemplateColumns, "16px minmax(0px, 1fr)");
    assert.equal(firstOption?.style.alignItems, "center");
    assert.equal(firstOption?.querySelector("input")?.style.width, "14px");
    assert.equal(firstOption?.querySelector("strong")?.style.fontSize, "13px");
    assert.equal(firstOption?.querySelector("strong + span")?.style.fontSize, "13px");

    const customRadio = [...fieldset.querySelectorAll("label")].find((label) => label.textContent?.includes("输入其他答案"))?.querySelector('input[type="radio"]');
    assert.ok(customRadio, "custom answer option should be a radio inside fieldset");
    assert.equal(footer.textContent?.includes("输入其他答案"), false);

    await h.click(customRadio);
    const textarea = h.container.querySelector("textarea");
    assert.ok(textarea, "selecting the custom option reveals the textarea");
    assert.equal(textarea.style.fontSize, "13px");
    assert.equal(fieldset.contains(textarea), true);
    assert.equal(textarea.closest(".inline-questionnaire-option")?.getAttribute("data-checked"), "true");

    await h.click(firstOption.querySelector('input[type="radio"]'));
    assert.match(h.container.textContent, /整理哪些/);
    const multiTextarea = h.container.querySelector("textarea");
    assert.ok(multiTextarea, "multi-select keeps supplementary textarea visible");
    assert.equal(multiTextarea.style.fontSize, "13px");
    await h.click(h.button("下一题"));
    await h.click(h.container.querySelectorAll('input[type="radio"]')[0]);
    const reviewItems = [...section.querySelectorAll("ol > li")];
    assert.equal(reviewItems.length, 3);
    assert.match(reviewItems[0].textContent, /问题 1/);
    assert.match(reviewItems[0].textContent, /回答：/);
    assert.equal(reviewItems[0].querySelector("div > div:first-child")?.style.fontSize, "13px");
    assert.equal(reviewItems[0].querySelector("div > div:last-child")?.style.fontSize, "13px");
    assert.equal(reviewItems[0].querySelector("div > div:last-child span:last-child")?.style.color, "var(--accent)");
    assert.equal(reviewItems[2].style.borderBottomStyle, "none");
  } finally { await h.close(); }
});

test("custom answer uses Enter to advance and leaves Shift+Enter for newline", async () => {
  const h = await setup();
  try {
    const customRadio = [...h.container.querySelectorAll('input[type="radio"]')].find((input) => input.closest("label")?.textContent?.includes("输入其他答案"));
    await h.click(customRadio);
    await h.setText("第一行");
    const pressEnter = async (shiftKey) => {
      const textarea = h.container.querySelector("textarea");
      assert.ok(textarea);
      const event = new window.KeyboardEvent("keydown", { key: "Enter", shiftKey, bubbles: true, cancelable: true });
      await React.act(async () => { textarea.dispatchEvent(event); await tick(); });
      return event;
    };
    const newline = await pressEnter(true);
    assert.equal(newline.defaultPrevented, false, "Shift+Enter must remain the textarea newline action");
    assert.match(h.container.textContent, /哪个账号/);

    await h.setText("第一行\n第二行");
    const submit = await pressEnter(false);
    assert.equal(submit.defaultPrevented, true, "Enter must be consumed as the answer action");
    assert.match(h.container.textContent, /整理哪些/);

    await h.setText("补充说明");
    const next = await pressEnter(false);
    assert.equal(next.defaultPrevented, true, "Enter must advance a multi-select custom answer");
    assert.match(h.container.textContent, /需要说明什么/);
  } finally { await h.close(); }
});

test("questionnaire collapses to a one-line status and restores the current draft", async () => {
  const h = await setup();
  try {
    const collapse = h.button("收起问答面板");
    assert.ok(collapse);
    assert.equal(collapse.getAttribute("aria-expanded"), "true");
    await h.click(collapse);
    const expand = h.button("展开问答面板");
    assert.ok(expand);
    assert.equal(expand.getAttribute("aria-expanded"), "false");
    assert.equal(h.container.querySelector("fieldset"), null);
    assert.match(h.container.textContent, /1 \/ 3/);
    assert.match(h.container.textContent, /账号/);

    await h.remount();
    assert.ok(h.button("展开问答面板"), "collapsed state should survive draft restoration");
    await h.click(h.button("展开问答面板"));
    assert.ok(h.container.querySelector("fieldset"));

    await h.click(h.container.querySelector('input[type="radio"]'));
    await h.click(h.container.querySelector('input[type="checkbox"]'));
    await h.setText("保留一行");
    await h.click(h.button("收起问答面板"));
    await h.click(h.button("展开问答面板"));
    assert.equal(h.container.querySelector("textarea")?.value, "保留一行");
    assert.equal(h.container.querySelector('input[type="checkbox"]')?.checked, true);

    await h.click(h.button("下一题"));
    await h.click(h.container.querySelector('input[type="radio"]'));
    await h.click(h.button("收起问答面板"));
    assert.equal(h.container.querySelector("ol"), null);
    assert.match(h.container.textContent, /3 个回答/);
    await h.click(h.button("展开问答面板"));
    assert.ok(h.container.querySelector("ol"));
  } finally { await h.close(); }
});

test("a newly committed request cannot race the accepted response's state update", async () => {
  const h = await setup({ replyOnRequestCommit: true });
  try {
    await fillAndReview(h);
    globalThis.IS_REACT_ACT_ENVIRONMENT = false;
    h.button("提交全部答案").click();
    for (let i = 0; i < 30; i += 1) await tick();
    assert.deepEqual(h.sent.map(item => item.id), ["select-1", "multi-1", "select-2", "custom-1", "review-1"]);
    assert.doesNotMatch(h.container.textContent, /提交未确认/);
  } finally { globalThis.IS_REACT_ACT_ENVIRONMENT = true; await h.close(); }
});

test("identical consecutive questions keep their separate answers when a request arrives before its receipt commits", async () => {
  const duplicate = { toolCallId: "tool-1", questions: [questions[0], questions[0]] };
  const selectOptions = requests[0].options;
  const duplicateRequests = [
    requests[0],
    req("select-again", "select", requests[0].title, { options: selectOptions }),
    req("review-duplicates", "select", "检查你的答案 / Review your answers\n\n1. 账号\n   → 工作\n2. 账号\n   → 个人", { options: ["提交答案 / Submit answers", "修改第 1 题 / Edit 1: 账号", "修改第 2 题 / Edit 2: 账号", "取消 / Cancel"] }),
  ];
  const h = await setup({ replyOnRequestCommit: true, questionnaire: duplicate, requests: duplicateRequests });
  try {
    await h.click(h.container.querySelectorAll('input[type="radio"]')[0]);
    await h.click(h.container.querySelectorAll('input[type="radio"]')[1]);
    globalThis.IS_REACT_ACT_ENVIRONMENT = false;
    h.button("提交全部答案").click();
    for (let i = 0; i < 30; i += 1) await tick();
    assert.deepEqual(h.sent, [
      { id: "select-1", value: "1. 工作 — 工作账号" },
      { id: "select-again", value: "2. 个人 — 个人账号" },
      { id: "review-duplicates", value: "提交答案 / Submit answers" },
    ]);
  } finally { globalThis.IS_REACT_ACT_ENVIRONMENT = true; await h.close(); }
});

test("Escape cancels the original request without submitting answers", async () => {
  const h = await setup();
  try {
    const section = h.container.querySelector('section[aria-label="问答"]');
    await React.act(async () => { section.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); await tick(); });
    assert.deepEqual(h.sent, [{ id: "select-1", cancelled: true }]);
    assert.equal(h.container.querySelector('section[aria-label="问答"]'), null);
  } finally { await h.close(); }
});

test("an unconfirmed response stops the sequence and can retry exactly the same request", async () => {
  const h = await setup({ failFirst: true });
  try {
    await fillAndReview(h);
    await h.click(h.button("提交全部答案"));
    assert.match(h.container.textContent, /提交未确认/);
    assert.equal(h.sent.length, 1);
    await h.click(h.button("重试同一请求"));
    for (let i = 0; i < 8; i += 1) await React.act(async () => { await tick(); });
    assert.deepEqual(h.sent[1], h.sent[0]);
    assert.equal(h.sent.at(-1).id, "review-1");
  } finally { await h.close(); }
});

test("a different session does not display or overwrite another session's draft", async () => {
  const h = await setup();
  try {
    await h.click(h.container.querySelector('input[type="radio"]'));
    assert.match(h.container.textContent, /整理哪些/);
    await React.act(async () => { h.setScope("other-session"); await tick(); });
    assert.match(h.container.textContent, /哪个账号/);
    assert.doesNotMatch(h.container.textContent, /整理哪些/);
    await React.act(async () => { h.setScope("fixture"); await tick(); });
    assert.match(h.container.textContent, /整理哪些/);
  } finally { await h.close(); }
});

test("reload restores a staged review without submitting anything", async () => {
  const h = await setup();
  try {
    await fillAndReview(h);
    await h.remount();
    assert.match(h.container.textContent, /退款属于上月/);
    assert.equal(h.sent.length, 0);
    await h.click(h.button("提交全部答案"));
    for (let i = 0; i < 8; i += 1) await React.act(async () => { await tick(); });
    assert.equal(h.sent.at(-1).id, "review-1");
  } finally { await h.close(); }
});

test("reload after an uncertain response offers only an explicit same-request retry", async () => {
  const h = await setup({ failFirst: true });
  try {
    await fillAndReview(h);
    await h.click(h.button("提交全部答案"));
    assert.equal(h.sent.length, 1);
    await h.remount();
    assert.equal(h.sent.length, 1);
    assert.match(h.container.textContent, /提交未确认/);
    await h.click(h.button("重试同一请求"));
    for (let i = 0; i < 8; i += 1) await React.act(async () => { await tick(); });
    assert.deepEqual(h.sent[1], h.sent[0]);
    assert.equal(h.sent.at(-1).id, "review-1");
  } finally { await h.close(); }
});

test("a replay from another controller does not automatically answer later questions", async () => {
  const h = await setup({ replayFirst: true });
  try {
    await fillAndReview(h);
    await h.click(h.button("提交全部答案"));
    assert.equal(h.sent.length, 1);
    assert.match(h.container.textContent, /未继续发送/);
    await h.click(h.button("重试同一请求"));
    for (let i = 0; i < 8; i += 1) await React.act(async () => { await tick(); });
    assert.deepEqual(h.sent[1], h.sent[0]);
    assert.equal(h.sent.at(-1).id, "review-1");
  } finally { await h.close(); }
});

test("unavailable draft storage never starts the multi-request submission", async () => {
  const h = await setup({ storageUnavailable: true });
  try {
    await fillAndReview(h);
    await h.click(h.button("提交全部答案"));
    assert.equal(h.sent.length, 0);
    assert.match(h.container.textContent, /无法保存草稿/);
    assert.ok(h.button("查看原始请求"));
  } finally { await h.close(); }
});

test("an unexpected request is never answered automatically", async () => {
  const h = await setup({ failFirst: true });
  try {
    await fillAndReview(h);
    await h.click(h.button("提交全部答案"));
    await React.act(async () => { h.setRequest(req("foreign", "confirm", "Danger", { message: "Continue?" })); await tick(); });
    assert.equal(h.sent.length, 1);
    assert.match(h.container.textContent, /未继续发送/);
    await h.click(h.button("查看原始请求"));
    assert.equal(h.container.querySelector("#suppressed").textContent, "false");
  } finally { await h.close(); }
});
