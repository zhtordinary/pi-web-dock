import assert from "node:assert/strict";
import test from "node:test";
import { applySessionRecapEntry, isSessionRecapUsageEntry, readSessionRecap, sessionRecapDisplay } from "./session-recap.ts";

const result = (data) => ({ type: "custom", customType: "session-recap-title:result", data });
const attempt = (data) => ({ type: "custom", customType: "session-recap-title:attempt", data });

test("reads the unified five-state task array and skips coverage-only results", () => {
  assert.deepEqual(readSessionRecap(result({
    recap: "stored text",
    title: " 修复会话 ",
    tasks: [
      { id: "task-a", title: "定位问题", status: "completed" },
      { title: "补  测试\n", status: "pending" },
      { title: "暂停确认", status: "paused" },
      { title: "受阻部署", status: "blocked" },
      { title: "继续处理", status: "active" },
    ],
    completedAt: 42,
    coverageEndEntryId: "covered",
  })), {
    recap: "stored text",
    title: "修复会话",
    tasks: [
      { id: "task-a", title: "定位问题", status: "completed" },
      { title: "补 测试", status: "pending" },
      { title: "暂停确认", status: "paused" },
      { title: "受阻部署", status: "blocked" },
      { title: "继续处理", status: "active" },
    ],
    completedAt: 42,
  });
  assert.equal(readSessionRecap(result({ recap: "", title: "", tasks: [], coverageEndEntryId: "covered" })), undefined);
  assert.equal(readSessionRecap({ type: "custom", customType: "session-recap-title:title", data: { title: "首标题" } }), undefined);
  assert.equal(readSessionRecap({ type: "message", message: { role: "user", content: "问题" } }), undefined);
});

test("reads the historical split task layout and renders pending as ⋯", () => {
  const mixed = readSessionRecap(result({
    recap: "○ 修复会话",
    title: "修复会话",
    tasks: [
      { id: "t1", title: "定位问题", status: "completed" },
      { id: "t3", title: "等待发布", status: "blocked" },
    ],
    pendingTasks: [{ id: "t2", title: "补单测", status: "pending" }],
    taskOrder: ["t1", "t2", "t3"],
    unresolvedTaskIds: ["t2"],
  }));
  assert.deepEqual(mixed?.tasks, [
    { id: "t1", title: "定位问题", status: "completed" },
    { id: "t2", title: "补单测", status: "pending" },
    { id: "t3", title: "等待发布", status: "blocked" },
  ]);
  assert.deepEqual(sessionRecapDisplay(mixed), {
    title: "修复会话",
    taskFlow: ["├─ 1.定位问题 ✓", "├─ 2.补单测 ⋯", "└─ 3.等待发布 ✗"],
    body: "├─ 1.定位问题 ✓\n├─ 2.补单测 ⋯\n└─ 3.等待发布 ✗",
  });

  const pendingOnly = readSessionRecap(result({
    recap: "○ 修复会话",
    title: "修复会话",
    tasks: [],
    pendingTasks: [{ id: "p1", title: "修复导出范围", status: "pending" }],
    taskOrder: ["p1"],
  }));
  assert.deepEqual(sessionRecapDisplay(pendingOnly), {
    title: "修复会话",
    taskFlow: ["└─ 1.修复导出范围 ⋯"],
    body: "└─ 1.修复导出范围 ⋯",
  });
});

test("rejects malformed current and historical task layouts", () => {
  for (const malformed of [
    { recap: "○ T", title: "T", tasks: [], pendingTasks: [{ id: "p1", title: "A", status: "pending" }] },
    { recap: "○ T", title: "T", tasks: [{ id: "t1", title: "A", status: "pending" }], pendingTasks: [], taskOrder: ["t1"] },
    { recap: "○ T", title: "T", tasks: [{ id: "t1", title: "A", status: "completed" }], pendingTasks: [{ id: "t1", title: "B", status: "pending" }], taskOrder: ["t1", "t1"] },
    { recap: "○ T", title: "T", tasks: [{ id: "t1", title: "A", status: "completed" }, { id: "t1", title: "B", status: "active" }] },
    { recap: "○ T", title: "T", tasks: [{ id: "t1", title: "A", status: "wat" }] },
  ]) assert.equal(readSessionRecap(result(malformed)), undefined);
});

test("attempt entries and empty coverage markers never create review warnings", () => {
  let state = applySessionRecapEntry(undefined, result({
    recap: "○ 标题",
    title: "标题",
    tasks: [{ id: "t1", title: "项一", status: "completed" }, { id: "t2", title: "项二", status: "active" }],
  }));
  state = applySessionRecapEntry(state, attempt({ stateKey: "s1", disputedTaskIds: ["t1", "t2"] }));
  assert.deepEqual(sessionRecapDisplay(state).taskFlow, ["├─ 1.项一 ✓", "└─ 2.项二 ◐"]);
  state = applySessionRecapEntry(state, result({ recap: "", title: "标题", tasks: [], coverageEndEntryId: "m1" }));
  assert.deepEqual(sessionRecapDisplay(state).taskFlow, ["├─ 1.项一 ✓", "└─ 2.项二 ◐"]);
  assert.equal(state?.unresolvedTaskIds, undefined);
});

test("renders every current status from structured tasks instead of stored layout", () => {
  assert.deepEqual(sessionRecapDisplay({
    recap: "stored layout is not parsed",
    title: "修复会话",
    tasks: [
      { title: "定位问题", status: "completed" },
      { title: "等待确认", status: "paused" },
      { title: "上线", status: "blocked" },
      { title: "等待开始", status: "pending" },
      { title: "补测试", status: "active" },
    ],
  }), {
    title: "修复会话",
    taskFlow: ["├─ 1.定位问题 ✓", "├─ 2.等待确认 ○", "├─ 3.上线 ✗", "├─ 4.等待开始 ⋯", "└─ 5.补测试 ◐"],
    body: "├─ 1.定位问题 ✓\n├─ 2.等待确认 ○\n├─ 3.上线 ✗\n├─ 4.等待开始 ⋯\n└─ 5.补测试 ◐",
  });
});

test("shows stored text as-is when a result lacks a title or task flow", () => {
  assert.deepEqual(sessionRecapDisplay({ recap: "• 背景：历史文本", title: "历史标题" }), { taskFlow: [], body: "• 背景：历史文本" });
  assert.deepEqual(sessionRecapDisplay({ recap: "○ 无标题\n└─ 1.任务 ◐", tasks: [{ title: "任务", status: "active" }] }), { taskFlow: [], body: "○ 无标题\n└─ 1.任务 ◐" });
  assert.deepEqual(sessionRecapDisplay(undefined), { taskFlow: [], body: "" });
});

test("counts only recap and title usage records", () => {
  for (const kind of ["recap", "title"]) {
    assert.equal(isSessionRecapUsageEntry({ type: "custom", customType: "session-recap-title:usage", data: { kind } }), true);
  }
  assert.equal(isSessionRecapUsageEntry({ type: "custom", customType: "session-recap-title:usage", data: { kind: "repair" } }), true);
  assert.equal(isSessionRecapUsageEntry({ type: "custom", customType: "other-extension:usage", data: { kind: "recap" } }), true);
  assert.equal(isSessionRecapUsageEntry({ type: "custom", customType: "pi-extension-usage", data: { event: { kind: "suggester" } } }), false);
  assert.equal(isSessionRecapUsageEntry({ type: "message", customType: "session-recap-title:usage" }), false);
});
