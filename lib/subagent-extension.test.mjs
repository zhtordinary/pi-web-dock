import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const {
  createSubagentExtension,
  preferPiWebSubagentExtension,
  subagentFinalText,
  subagentToolDetails,
  subagentNotificationText,
  SUBAGENT_NOTIFICATION_PREFIX,
} = await createJiti(import.meta.url).import("./subagent-extension.ts");

async function loadTools(runtime, getProfiles = () => [{ name: "general-purpose", description: "General", tools: [], enabled: true }], isEnabled = () => true) {
  const tools = new Map();
  const sent = [];
  const extension = createSubagentExtension(runtime, getProfiles, isEnabled);
  await extension.factory({
    registerTool(tool) { tools.set(tool.name, tool); },
    sendMessage(message, options) { sent.push({ message, options }); },
  });
  return { tools, sent };
}

function run(overrides = {}) {
  return {
    sessionId: "child-session",
    sessionPath: "/tmp/child.jsonl",
    parentSessionId: "parent-session",
    parentToolCallId: "tool-call",
    profile: "explore",
    description: "Find parser",
    task: "Find the parser",
    runInBackground: false,
    status: "running",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

test("integrated extension exposes the legacy-compatible tool names", async () => {
  const tools = new Map();
  const extension = createSubagentExtension({
    async start(request) {
      const running = {
        sessionId: "child-session",
        sessionPath: "/tmp/child.jsonl",
        parentSessionId: "parent-session",
        parentToolCallId: request.parentToolCallId,
        profile: request.profile,
        description: request.description,
        task: request.task,
        runInBackground: true,
        status: "running",
        createdAt: "2026-01-01T00:00:00.000Z",
      };
      return {
        run: running,
        completion: Promise.resolve({
          ...running,
          status: "completed",
          completedAt: "2026-01-01T00:01:00.000Z",
          result: "Done",
        }),
      };
    },
    async get() { return null; },
    async steer() {},
    async notifyParent() {},
  }, () => []);
  await extension.factory({
    registerTool(tool) { tools.set(tool.name, tool); },
    sendMessage() {},
  });

  assert.deepEqual([...tools.keys()], ["Agent", "get_subagent_result", "steer_subagent"]);
  const result = await tools.get("Agent").execute(
    "tool-call",
    {
      subagent_type: "explore",
      prompt: "Find the parser",
      input_files: ["docs/parser.md"],
      description: "Find parser",
      run_in_background: true,
    },
    undefined,
    undefined,
    { sessionManager: { getSessionId: () => "parent-session" } },
  );
  assert.equal(result.details.kind, "pi-web-subagent");
  assert.equal(result.details.sessionId, "child-session");
});

test("integrated extension registers no tools while its feature is disabled", async () => {
  let enabled = false;
  const runtime = {
    async start() { throw new Error("unused"); },
    async get() { return null; },
    async steer() {},
    async notifyParent() {},
  };
  const extension = createSubagentExtension(runtime, () => [], () => enabled);
  const disabledTools = new Map();
  await extension.factory({ registerTool(tool) { disabledTools.set(tool.name, tool); } });
  assert.deepEqual([...disabledTools], []);

  enabled = true;
  const enabledTools = new Map();
  await extension.factory({ registerTool(tool) { enabledTools.set(tool.name, tool); } });
  assert.deepEqual([...enabledTools.keys()], ["Agent", "get_subagent_result", "steer_subagent"]);
});

test("Agent tool description lists enabled effective profiles and refreshes when its factory reloads", async () => {
  const runtime = {
    async start() { throw new Error("unused"); },
    async get() { return null; },
    async steer() {},
    async notifyParent() {},
  };
  let profiles = [
    {
      name: "explore",
      displayName: "Explore",
      description: "Inspect the codebase",
      systemPrompt: "Explore",
      tools: ["read", "grep"],
      inheritContext: false,
      runInBackground: false,
      enabled: true,
      scope: "builtin",
    },
    {
      name: "disabled-agent",
      displayName: "Disabled agent",
      description: "Must stay hidden",
      systemPrompt: "Disabled",
      tools: [],
      model: "provider/hidden",
      inheritContext: false,
      runInBackground: false,
      enabled: false,
      scope: "project",
    },
  ];
  const extension = createSubagentExtension(runtime, () => profiles);

  const firstTools = new Map();
  await extension.factory({ registerTool(tool) { firstTools.set(tool.name, tool); }, sendMessage() {} });
  const first = firstTools.get("Agent");
  assert.match(first.description, /- explore: Inspect the codebase \(Tools: read, grep\)/);
  assert.doesNotMatch(first.description, /disabled-agent|Must stay hidden/);
  assert.match(first.parameters.properties.subagent_type.description, /Available types: explore/);

  profiles = [{
    name: "reviewer",
    displayName: "Reviewer",
    description: "Review a change",
    systemPrompt: "Review",
    tools: [],
    model: "provider/review-model",
    inheritContext: false,
    runInBackground: false,
    enabled: true,
    scope: "project",
  }];
  const reloadedTools = new Map();
  await extension.factory({ registerTool(tool) { reloadedTools.set(tool.name, tool); }, sendMessage() {} });
  const reloaded = reloadedTools.get("Agent");
  assert.match(reloaded.description, /- reviewer: Review a change \(Tools: none; Model: provider\/review-model\)/);
  assert.doesNotMatch(reloaded.description, /explore/);
  assert.match(reloaded.parameters.properties.subagent_type.description, /Available types: reviewer/);
});

test("new calls default to general-purpose only when that profile is enabled", async () => {
  const started = [];
  let enabled = false;
  const runtime = {
    async start(request) { started.push(request.profile); throw new Error("test stop"); },
    async get() { return null; }, async steer() {}, async notifyParent() {},
  };
  const profiles = () => [
    { name: "general-purpose", description: "General", tools: [], enabled },
    { name: "explore", description: "Explore", tools: [], enabled: true },
  ];
  const agent = (await loadTools(runtime, profiles)).tools.get("Agent");
  assert.match(agent.parameters.properties.subagent_type.description, /Required for a new subagent/);
  const refused = await agent.execute("call", { prompt: "Task", description: "Task" }, undefined, undefined, {});
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /general-purpose is not enabled/);
  assert.deepEqual(started, []);
  enabled = true;
  await agent.execute("call", { prompt: "Task", description: "Task" }, undefined, undefined, {});
  assert.deepEqual(started, ["general-purpose"]);
});

test("integrated extension removes a legacy extension that owns the same tools", () => {
  const host = {
    path: "<inline:pi-web-subagents>",
    tools: new Map([["Agent", {}], ["get_subagent_result", {}], ["steer_subagent", {}]]),
  };
  const legacy = {
    path: "/tmp/pi-subagents/index.ts",
    tools: new Map([["Agent", {}], ["get_subagent_result", {}], ["steer_subagent", {}]]),
  };
  const other = { path: "/tmp/other.ts", tools: new Map([["search", {}]]) };
  const lookalike = {
    path: "/tmp/unrelated/index.ts",
    tools: new Map([["Agent", {}], ["get_subagent_result", {}], ["steer_subagent", {}], ["custom", {}]]),
  };
  const result = preferPiWebSubagentExtension({
    extensions: [legacy, lookalike, host, other],
    errors: [{ path: legacy.path, error: "duplicate" }, { path: other.path, error: "other" }],
  });

  assert.deepEqual(result.extensions.map((extension) => extension.path), [lookalike.path, host.path, other.path]);
  assert.deepEqual(result.errors.map((error) => error.path), [other.path]);
});

test("integrated extension removes recognized legacy extensions with any reserved tool", () => {
  const host = {
    path: "<inline:pi-web-subagents>",
    tools: new Map([["Agent", {}], ["get_subagent_result", {}], ["steer_subagent", {}]]),
  };
  for (const toolName of ["Agent", "get_subagent_result", "steer_subagent"]) {
    const legacy = {
      path: "/tmp/pi-subagents/index.ts",
      tools: new Map([[toolName, {}], ["other", {}]]),
    };
    const result = preferPiWebSubagentExtension({
      extensions: [legacy, host],
      errors: [{
        path: host.path,
        error: `Tool "${toolName}" conflicts with ${legacy.path}`,
      }],
    });
    assert.deepEqual(result.extensions, [host]);
    assert.deepEqual(result.errors, []);
  }
});

test("foreground Agent streams updates and returns the completed result", async () => {
  const updates = [];
  let request;
  const { tools } = await loadTools({
    async start(value) {
      request = value;
      value.onUpdate(run({ status: "running" }));
      return {
        run: run(),
        completion: Promise.resolve(run({
          status: "completed",
          completedAt: "2026-01-01T00:01:00.000Z",
          result: "Parser is in lib/parser.ts",
        })),
      };
    },
    async get() { return null; },
    async steer() {},
  });
  const result = await tools.get("Agent").execute(
    "tool-call",
    {
      subagent_type: "explore",
      prompt: "Find the parser",
      input_files: ["docs/parser.md"],
      description: "Find parser",
    },
    undefined,
    (update) => updates.push(update),
    { sessionManager: { getSessionId: () => "parent-session" } },
  );

  assert.equal(request.parentToolCallId, "tool-call");
  assert.equal(request.task, "Find the parser");
  assert.deepEqual(request.inputFiles, ["docs/parser.md"]);
  assert.equal(updates[0].details.status, "running");
  // The session ID must be in the text so the model can pass it back to `resume` / `get_subagent_result`.
  assert.equal(result.content[0].text, "Subagent child-session completed.\n\nParser is in lib/parser.ts");
  assert.equal(result.details.status, "completed");
  assert.equal(result.isError, undefined);
});

test("foreground waits do not schedule a timeout unless wait_timeout is explicit", async () => {
  const { tools } = await loadTools({
    async start() {
      return {
        run: run(),
        completion: Promise.resolve(run({ status: "completed", result: "done" })),
      };
    },
    async get() { return run({ status: "completed", result: "done" }); },
    async steer() {},
  });
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const delays = [];
  globalThis.setTimeout = (callback, delay) => {
    delays.push(delay);
    return { callback, delay };
  };
  globalThis.clearTimeout = () => {};
  try {
    await tools.get("Agent").execute(
      "tool-call",
      { prompt: "task", description: "Task" },
      undefined,
      undefined,
      { sessionManager: { getSessionId: () => "parent-session" } },
    );
    await tools.get("get_subagent_result").execute(
      "call",
      { agent_id: "child-session", wait: true },
      undefined,
      undefined,
      { sessionManager: { getSessionId: () => "parent-session" } },
    );
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
  assert.deepEqual(delays, []);
});

test("foreground Agent wait_timeout detaches parent cancellation and notifies once", async () => {
  let finish;
  let childSignal;
  const notifications = [];
  const completion = new Promise((resolve) => { finish = resolve; });
  const { tools } = await loadTools({
    async start(request) {
      childSignal = request.signal;
      return { run: run(), completion };
    },
    async resume() { throw new Error("unused"); },
    async get() { return null; },
    async steer() {},
    async notifyParent(value) { notifications.push(value); },
  });
  const parent = new AbortController();
  const result = await tools.get("Agent").execute(
    "tool-call",
    { prompt: "long task", description: "Long task", wait_timeout: 1 },
    parent.signal,
    undefined,
    { sessionManager: { getSessionId: () => "parent-session" } },
  );
  assert.match(result.content[0].text, /Wait budget exhausted \(1 seconds\)/);
  assert.equal(childSignal.aborted, false, "timeout must not cancel the child");
  parent.abort();
  assert.equal(childSignal.aborted, false, "a Stop after timeout must not cancel the detached child");

  finish(run({ status: "completed", result: "done" }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].result, "done");
});

test("get_subagent_result wait_timeout expires without consuming an active result", async () => {
  let consumed = 0;
  const { tools } = await loadTools({
    async start() { throw new Error("unused"); },
    async resume() { throw new Error("unused"); },
    async get() { return run(); },
    async steer() {},
    markResultConsumed() { consumed += 1; },
  });
  const result = await tools.get("get_subagent_result").execute(
    "call",
    { agent_id: "child-session", wait: true, wait_timeout: 1 },
    undefined,
    undefined,
    { sessionManager: { getSessionId: () => "parent-session" } },
  );
  assert.match(result.content[0].text, /Wait budget exhausted \(1 seconds\)/);
  assert.equal(result.details.status, "running");
  assert.equal(consumed, 0);
});

test("wait_timeout validates explicit bounds for both subagent tools", async () => {
  let starts = 0;
  const { tools } = await loadTools({
    async start() { starts += 1; throw new Error("must not start"); },
    async resume() { throw new Error("must not resume"); },
    async get() { return run(); },
    async steer() {},
  });
  for (const value of [0, -1, 1.5, 2_147_484]) {
    const agent = await tools.get("Agent").execute("call", { prompt: "x", description: "x", wait_timeout: value });
    assert.equal(agent.isError, true);
    assert.match(agent.content[0].text, /wait_timeout must be an integer/);
    await assert.rejects(
      tools.get("get_subagent_result").execute("call", { agent_id: "child-session", wait: true, wait_timeout: value }),
      /wait_timeout must be an integer/,
    );
  }
  assert.equal(starts, 0);
});

test("subagent final text reports recorded worktree outcomes and leaves history without facts unknown", () => {
  const base = run({ status: "completed", result: "done", worktreePath: "/tmp/child-worktree", worktreeBranch: "pi-web-agent/test" });
  assert.equal(subagentFinalText(base), "Subagent child-session completed.\n\ndone", "old records remain unknown");
  assert.match(subagentFinalText({ ...base, worktreeExists: false }), /worktree was removed; branch pi-web-agent\/test keeps any commits/);
  assert.match(subagentFinalText({ ...base, worktreeExists: true, worktreeCleanupError: "worktree contains modified or untracked files" }), /kept at \/tmp\/child-worktree .*uncommitted or untracked/);
  assert.match(subagentFinalText({ ...base, worktreeExists: true, worktreeCleanupError: "permission denied" }), /still at \/tmp\/child-worktree .*cleanup was not completed/);
  assert.match(subagentFinalText({ ...base, worktreeExists: true }), /still at \/tmp\/child-worktree/);
  assert.equal(subagentToolDetails({ ...base, worktreeExists: true }).worktreeExists, true);
});

test("only the background notification text marks itself as not a user message", () => {
  const completed = run({ status: "completed", completedAt: "2026-01-01T00:01:00.000Z", result: "Parser is in lib/parser.ts" });

  // Background completions land as a `custom` message, which pi replays to the model as a user turn;
  // without the marker a compaction pass files the report under Goal / Constraints (#875).
  assert.equal(subagentNotificationText(completed), `${SUBAGENT_NOTIFICATION_PREFIX}${subagentFinalText(completed)}`);
  assert.ok(SUBAGENT_NOTIFICATION_PREFIX.includes("not a message from the user"));
  assert.ok(subagentNotificationText(completed).endsWith("Parser is in lib/parser.ts"));
  // Tool results already carry the `toolResult` role, so they stay unprefixed.
  assert.ok(!subagentFinalText(completed).startsWith(SUBAGENT_NOTIFICATION_PREFIX));
});

test("foreground Agent reports startup and execution failures as tool errors", async () => {
  const { tools: startFailureTools } = await loadTools({
    async start() { throw new Error("profile missing"); },
    async get() { return null; },
    async steer() {},
  });
  const startup = await startFailureTools.get("Agent").execute(
    "tool-call",
    { prompt: "task", description: "desc" },
    undefined,
    undefined,
    { sessionManager: { getSessionId: () => "parent-session" } },
  );
  assert.equal(startup.isError, true);
  assert.equal(startup.content[0].text, "profile missing");

  const { tools: runFailureTools } = await loadTools({
    async start() {
      return {
        run: run(),
        completion: Promise.resolve(run({ status: "failed", error: "model failed" })),
      };
    },
    async get() { return null; },
    async steer() {},
  });
  const failure = await runFailureTools.get("Agent").execute(
    "tool-call",
    { prompt: "task", description: "desc" },
    undefined,
    undefined,
    { sessionManager: { getSessionId: () => "parent-session" } },
  );
  assert.equal(failure.isError, true);
  assert.match(failure.content[0].text, /model failed/);
});

test("Agent resume routes the prompt to the existing-session runtime", async () => {
  let resumed;
  const { tools } = await loadTools({
    async start() { throw new Error("must use resume"); },
    async resume(request) {
      resumed = request;
      return { run: run({ sessionId: "existing", runInBackground: false }), completion: Promise.resolve(run({ sessionId: "existing", status: "completed", result: "continued" })) };
    },
    async get() { return null; },
    async steer() {},
  });
  const result = await tools.get("Agent").execute(
    "tool-call",
    { resume: "existing", prompt: "Continue the review", description: "Continue review" },
    undefined,
    undefined,
    { sessionManager: { getSessionId: () => "parent-session" } },
  );
  assert.equal(resumed.sessionId, "existing");
  assert.equal(resumed.task, "Continue the review");
  assert.equal(result.content[0].text, "Subagent existing completed.\n\ncontinued");
});

test("background Agent returns immediately and delegates one completion notification", async () => {
  let finish;
  const notifications = [];
  const completion = new Promise((resolve) => { finish = resolve; });
  const { tools, sent } = await loadTools({
    async start() {
      return { run: run({ runInBackground: true }), completion };
    },
    async get() { return null; },
    async steer() {},
    async notifyParent(completed) { notifications.push(completed); },
  });
  const result = await tools.get("Agent").execute(
    "tool-call",
    { prompt: "task", description: "desc", run_in_background: true },
    undefined,
    undefined,
    { sessionManager: { getSessionId: () => "parent-session" } },
  );
  assert.match(result.content[0].text, /started in background/);
  assert.equal(sent.length, 0);

  finish(run({ runInBackground: true, status: "completed", result: "done" }));
  await completion;
  await Promise.resolve();
  assert.equal(sent.length, 0);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].result, "done");
});

test("get_subagent_result covers missing, running, completed, failed, and aborted runs", async () => {
  let current = null;
  const { tools } = await loadTools({
    async start() { throw new Error("unused"); },
    async get() { return current; },
    async steer() {},
  });
  const tool = tools.get("get_subagent_result");

  let result = await tool.execute("call", { agent_id: "missing" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /not found/);

  current = run();
  result = await tool.execute("call", { agent_id: "child-session" });
  assert.equal(result.details.status, "running");
  assert.equal(result.content[0].text, "Subagent child-session is running.");

  current = run({ status: "completed", result: "done" });
  result = await tool.execute("call", { agent_id: "child-session" });
  assert.equal(result.content[0].text, "Subagent child-session completed.\n\ndone");

  current = run({ status: "completed", result: "" });
  result = await tool.execute("call", { agent_id: "child-session" });
  assert.equal(result.content[0].text, "Subagent child-session completed without text output.");

  current = run({ status: "failed", error: "boom" });
  result = await tool.execute("call", { agent_id: "child-session" });
  assert.match(result.content[0].text, /boom/);
  assert.equal(result.isError, true);

  current = run({ status: "aborted" });
  result = await tool.execute("call", { agent_id: "child-session" });
  assert.match(result.content[0].text, /was stopped/);

  current = run({ status: "interrupted" });
  result = await tool.execute("call", { agent_id: "child-session" });
  assert.match(result.content[0].text, /interrupted before completion/);
});

test("missing subagents suggest only recent distinct IDs in the current branch", async () => {
  const entry = (id, description) => ({ type: "message", message: { role: "toolResult", details: { kind: "pi-web-subagent", sessionId: id, description } } });
  const branch = [entry("old", "old entry"), ...Array.from({ length: 11 }, (_, index) => entry(`child-${index}`, `task ${index}`)), entry("child-8", "latest description"),
    { type: "message", message: { role: "user", details: { kind: "pi-web-subagent", sessionId: "user-entry" } } },
    { type: "message", message: { role: "toolResult", details: { kind: "other", sessionId: "unrelated" } } },
    { type: "message", message: { role: "toolResult", details: { kind: "pi-web-subagent", sessionId: 7 } } }];
  const ctx = { sessionManager: { getBranch: () => branch, getEntries() { throw new Error("must not read other branches"); } } };
  const calls = [];
  const { tools } = await loadTools({
    async get(id, parent) { calls.push([id, parent]); return null; },
    async resume(request) { assert.equal(request.parentContext, ctx); throw new Error(`Subagent not found: ${request.sessionId}`); },
  });
  const result = await tools.get("get_subagent_result").execute("call", { agent_id: "missing" }, undefined, undefined, ctx);
  assert.equal(result.isError, true);
  assert.equal(calls[0][1], ctx);
  assert.match(result.content[0].text, /^Subagent not found: missing\nSubagents seen in this branch \(they may no longer be accessible\):/);
  const lines = result.content[0].text.split("\n").filter((line) => line.startsWith("- "));
  assert.equal(lines.length, 10);
  assert.equal(lines[0], "- child-8: latest description");
  assert.equal(lines.filter((line) => line.startsWith("- child-8:")).length, 1);
  assert.doesNotMatch(result.content[0].text, /old entry|user-entry|unrelated|task 8/);
  const resume = await tools.get("Agent").execute("call", { resume: "missing", prompt: "continue", description: "resume" }, undefined, undefined, ctx);
  assert.equal(resume.content[0].text, result.content[0].text);
});

test("candidate hints never replace authorization errors or mask an unreadable branch", async () => {
  const ctx = { sessionManager: { getBranch() { throw new Error("unavailable"); } } };
  let error = "Subagent not found: missing";
  const { tools } = await loadTools({ async get() { return null; }, async resume() { throw new Error(error); } });
  const missing = await tools.get("get_subagent_result").execute("call", { agent_id: "missing" }, undefined, undefined, ctx);
  assert.equal(missing.content[0].text, error);
  const agent = tools.get("Agent");
  const resume = { resume: "missing", prompt: "continue", description: "resume" };
  assert.equal((await agent.execute("call", resume, undefined, undefined, ctx)).content[0].text, error);
  error = "Subagent does not belong to this parent session";
  const visible = { sessionManager: { getBranch: () => [{ type: "message", message: { role: "toolResult", details: { kind: "pi-web-subagent", sessionId: "other" } } }] } };
  assert.equal((await agent.execute("call", resume, undefined, undefined, visible)).content[0].text, error);
});

test("queued subagents are reported as queued and wait through completion", async () => {
  let reads = 0;
  const { tools } = await loadTools({
    async start() { throw new Error("unused"); },
    async get() {
      reads += 1;
      if (reads < 3) return run({ status: "queued" });
      if (reads === 3) return run({ status: "running" });
      return run({ status: "completed", result: "done" });
    },
    async steer() {},
  });
  const tool = tools.get("get_subagent_result");
  const queued = await tool.execute("call", { agent_id: "child-session" });
  assert.equal(queued.content[0].text, "Subagent child-session is queued.");
  assert.equal(queued.isError, undefined);
  const completed = await tool.execute("call", { agent_id: "child-session", wait: true }, new AbortController().signal);
  assert.equal(completed.content[0].text, "Subagent child-session completed.\n\ndone");
});

test("get_subagent_result wait honors abort signals", async () => {
  const { tools } = await loadTools({
    async start() { throw new Error("unused"); },
    async get() { return run(); },
    async steer() {},
  });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    tools.get("get_subagent_result").execute("call", { agent_id: "child-session", wait: true }, controller.signal),
    /Result wait aborted/,
  );
});

test("steer_subagent returns success and runtime failures", async () => {
  const calls = [];
  const { tools } = await loadTools({
    async start() { throw new Error("unused"); },
    async get() { return null; },
    async steer(id, message) {
      calls.push([id, message]);
      if (message === "fail") throw new Error("not running");
    },
  });
  const tool = tools.get("steer_subagent");
  const success = await tool.execute("call", { agent_id: "child-session", message: "focus" });
  assert.deepEqual(calls[0], ["child-session", "focus"]);
  assert.match(success.content[0].text, /sent/);

  const failure = await tool.execute("call", { agent_id: "child-session", message: "fail" });
  assert.equal(failure.isError, true);
  assert.equal(failure.content[0].text, "not running");
});

test("legacy preference leaves unrelated and partial-overlap extensions intact", () => {
  const host = { path: "<inline:pi-web-subagents>", tools: new Map() };
  const partial = { path: "/tmp/partial.ts", tools: new Map([["Agent", {}]]) };
  const base = { extensions: [host, partial], errors: [] };
  assert.equal(preferPiWebSubagentExtension(base), base);

  const noHost = { extensions: [partial], errors: [] };
  assert.equal(preferPiWebSubagentExtension(noHost), noHost);
});

function consumingRuntime(runInfo, consumed) {
  return {
    async start() { throw new Error("unused"); },
    async resume() { throw new Error("unused"); },
    async get() { return runInfo; },
    async steer() {},
    async notifyParent() {},
    markResultConsumed(run) {
      consumed.push({ sessionId: run.sessionId, completedAt: run.completedAt });
    },
  };
}

test("collecting a finished background result marks it consumed so the completion notification is skipped", async () => {
  const consumed = [];
  const finished = run({
    runInBackground: true,
    status: "completed",
    completedAt: "2026-01-01T00:01:00.000Z",
    result: "Parser found",
  });
  const { tools } = await loadTools(consumingRuntime(finished, consumed));

  const result = await tools.get("get_subagent_result").execute("call", { agent_id: "child-session" });

  assert.equal(result.content[0].text, "Subagent child-session completed.\n\nParser found");
  assert.deepEqual(consumed, [{ sessionId: "child-session", completedAt: finished.completedAt }]);
});

test("a background result that is still running is not marked consumed", async () => {
  const consumed = [];
  const { tools } = await loadTools(consumingRuntime(run({ runInBackground: true, status: "running" }), consumed));

  await tools.get("get_subagent_result").execute("call", { agent_id: "child-session" });

  assert.deepEqual(consumed, []);
});

test("a foreground result is not marked consumed because it never notifies the parent", async () => {
  const consumed = [];
  const finished = run({
    runInBackground: false,
    status: "failed",
    completedAt: "2026-01-01T00:01:00.000Z",
    error: "stream disconnected",
  });
  const { tools } = await loadTools(consumingRuntime(finished, consumed));

  const result = await tools.get("get_subagent_result").execute("call", { agent_id: "child-session" });

  assert.equal(result.isError, true);
  assert.deepEqual(consumed, []);
});

// Regression cases introduced by upstream v0.10.0, retained with Reader cases.


test("control tools are model-only and activated on registration", async () => {
  const runtime = {
    async start() { throw new Error("unused"); },
    async get() { return null; },
    async steer() {},
    async notifyParent() {},
  };
  const { tools } = await loadTools(runtime);

  assert.deepEqual(
    [...tools.values()].map(({ name, exposure, defaultActive }) => ({ name, exposure, defaultActive })),
    [
      { name: "Agent", exposure: "model-only", defaultActive: undefined },
      { name: "get_subagent_result", exposure: "model-only", defaultActive: undefined },
      { name: "steer_subagent", exposure: "model-only", defaultActive: undefined },
    ],
  );
});


test("a resumed run's notification says it supersedes the earlier report (#985)", () => {
  const first = run({ runInBackground: true, status: "completed", completedAt: "2026-01-01T00:01:00.000Z", result: "Parser is in lib/parser.ts" });
  const resumed = { ...first, completedAt: "2026-01-01T00:20:00.000Z", result: "Parser moved to lib/parse.ts", resumed: true };

  const text = subagentNotificationText(resumed);

  assert.notEqual(text, subagentNotificationText({ ...resumed, resumed: undefined }));
  assert.ok(text.startsWith(SUBAGENT_NOTIFICATION_PREFIX));
  assert.match(text, /resumed run of subagent child-session; it supersedes any earlier report/);
  assert.ok(text.endsWith(subagentFinalText(resumed)));
  // A first run keeps its wording, and tool results never carry the resumed line.
  assert.equal(subagentNotificationText(first), `${SUBAGENT_NOTIFICATION_PREFIX}${subagentFinalText(first)}`);
  assert.doesNotMatch(subagentFinalText(resumed), /resumed run/);
});

test("createSubagentExtension does not install a tool_call cwd blocker for subagent or worktree launches", async () => {
  const registeredEvents = [];
  const runtime = {
    async start() { throw new Error("unused"); },
    async get() { return null; },
    async steer() {},
    async notifyParent() {},
  };
  for (const enabled of [false, true]) {
    await createSubagentExtension(runtime, () => [], () => enabled).factory({
      registerTool() {},
      on(event) { registeredEvents.push(event); },
    });
  }
  assert.deepEqual(registeredEvents, []);
});
