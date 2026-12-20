import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";
import { createAgentSessionServices, createAgentSessionFromServices, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { fauxProvider } from "@earendil-works/pi-ai";
import { createInitialSystemMessage, getCurrentSystemMessage } from "@earendil-works/pi-ai/utils/transcript";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { Type } from "typebox";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const activity = await jiti.import("./session-activity.ts");
const model = { provider: "fixture", id: "resume", api: "openai-completions", baseUrl: "https://example.invalid/v1",
  reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 4096,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const usage = { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

for (const status of ["unknown", "failed"]) test(`real SDK resumes a ${status} system-tail run once without another user message`, { timeout: 15000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "reader-batch-resume-"));
  let services, wrapper;
  try {
    const settingsManager = SettingsManager.inMemory({ packages: [], compaction: { enabled: false }, retry: { enabled: false } });
    const manager = SessionManager.inMemory(root);
    manager.appendModelChange(model.provider, model.id);
    manager.appendMessage({ role: "user", content: "Finish the original task", timestamp: 1 });
    manager.appendMessage(createInitialSystemMessage("Keep original recovery policy", []));
    if (status === "failed") manager.appendMessage({ role: "assistant", api: model.api, provider: model.provider, model: model.id,
      content: [], stopReason: "error", errorMessage: "HTTP 503 fixture", usage, timestamp: 2 });
    services = await createAgentSessionServices({ cwd: root, agentDir: root, settingsManager,
      resourceLoaderOptions: { noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true } });
    const requests = [];
    services.modelRuntime.streamSimple = (_model, context) => {
      requests.push(structuredClone(context));
      const stream = new AssistantMessageEventStream();
      const message = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
        content: [{ type: "text", text: "Original task resumed" }], stopReason: "stop", usage, timestamp: Date.now() };
      stream.push({ type: "done", reason: "stop", message });
      stream.end();
      return stream;
    };
    const { session } = await createAgentSessionFromServices({ services, sessionManager: manager, model, tools: [] });
    wrapper = new AgentSessionWrapper(session);
    wrapper.start();
    wrapper.beginExtensionBinding();
    await wrapper.waitUntilReady();
    const run = activity.recordSessionRunStart(session.sessionId, root);
    if (status === "failed") activity.recordSessionRunError(session.sessionId, "HTTP 503 fixture", false, run.runId);
    else activity.recordSessionRunUnknown(session.sessionId, run.runId);
    const errors = [];
    const done = new Promise(resolve => wrapper.onEvent(event => {
      if (event.type === "prompt_error") errors.push(event.errorMessage);
      if (event.type === "prompt_done") resolve();
    }));
    await wrapper.send({ type: "retry_continue_only", expectedRunId: run.runId });
    await done;
    assert.deepEqual(errors, []);
    assert.equal(requests.length, 1);
    assert.match(JSON.stringify(requests[0]), /Keep original recovery policy/);
    assert.equal(manager.getBranch().filter(entry => entry.type === "message" && entry.message.role === "user").length, 1);
    assert.equal(activity.getSessionRunRecords().find(record => record.sessionId === session.sessionId).status, "completed");
    await assert.rejects(wrapper.send({ type: "retry_continue_only", expectedRunId: run.runId }), error => error.code === "retry_target_changed");
    assert.equal(requests.length, 1);
  } finally {
    await wrapper?.shutdown();
    services?.resourceLoader.getExtensions().runtime.invalidate();
    await rm(root, { recursive: true, force: true });
  }
});

test("real SDK keeps a failed turn's follow-up queued until retry succeeds", { timeout: 15000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "reader-follow-up-retry-order-"));
  let services, wrapper;
  try {
    const settingsManager = SettingsManager.inMemory({ packages: [], compaction: { enabled: false }, retry: { enabled: false } });
    const manager = SessionManager.inMemory(root);
    services = await createAgentSessionServices({ cwd: root, agentDir: root, settingsManager,
      resourceLoaderOptions: { noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true } });
    services.modelRuntime.hasConfiguredAuth = () => true;
    const requests = [];
    let firstStream;
    let releaseFirst;
    const firstStarted = new Promise(resolve => {
      releaseFirst = resolve;
    });
    services.modelRuntime.streamSimple = (_model, context) => {
      requests.push(structuredClone(context));
      const stream = new AssistantMessageEventStream();
      if (requests.length === 1) {
        firstStream = stream;
        releaseFirst();
      } else {
        const message = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
          content: [{ type: "text", text: requests.length === 2 ? "retry response" : "follow-up response" }],
          stopReason: "stop", usage, timestamp: Date.now() };
        stream.push({ type: "done", reason: "stop", message });
        stream.end();
      }
      return stream;
    };
    const { session } = await createAgentSessionFromServices({ services, sessionManager: manager, model, tools: [] });
    wrapper = new AgentSessionWrapper(session);
    wrapper.start();
    wrapper.beginExtensionBinding();
    await wrapper.waitUntilReady();

    const originalPrompt = session.prompt("original task");
    await firstStarted;
    assert.equal(await session.followUp("queued follow-up"), "queued");
    assert.equal(requests.length, 1);

    const failure = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
      content: [], stopReason: "error", errorMessage: "HTTP 503 fixture", usage, timestamp: Date.now() };
    firstStream.push({ type: "error", reason: "error", error: failure });
    firstStream.end();
    await originalPrompt;

    assert.equal(requests.length, 1, "the queued follow-up must not start before retry");
    assert.equal(session.agent.followUpQueue.messages.length, 1, "the follow-up must remain queued after failure");

    await wrapper.retryLastFailedTurn();
    assert.equal(requests.length, 3, "retry and then follow-up should each make one model request");
    assert.match(JSON.stringify(requests[1].messages), /original task/);
    assert.match(JSON.stringify(requests[2].messages), /queued follow-up/);
    assert.equal(session.agent.followUpQueue.messages.length, 0);
  } finally {
    await wrapper?.shutdown();
    services?.resourceLoader.getExtensions().runtime.invalidate();
    await rm(root, { recursive: true, force: true });
  }
});

for (const triggerKind of ["user", "custom"]) for (const mode of ["unchanged", "changed", "forced", "aborted"]) test(`retry handles ${mode} runtime state across ${triggerKind} tool turns`, { timeout: 15000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "reader-retry-sections-"));
  let services, wrapper;
  try {
    let mcp = "available server", enteredRetry, releaseRetry;
    const entered = new Promise(resolve => { enteredRetry = resolve; });
    const gate = new Promise(resolve => { releaseRetry = resolve; });
    const triggers = [];
    const extension = { name: "retry-sections-fixture", factory(pi) {
      pi.on("before_agent_start", async event => {
        triggers.push(event.messageType === "user" ? ["user", event.prompt] : ["custom", event.message.customType]);
        if (mode === "aborted" && triggers.length === 2) { enteredRetry(); await gate; }
        event.systemPromptOptions.sections.ponytail = "active mode";
        if (mcp) event.systemPromptOptions.sections.mcp_servers = mcp;
        else delete event.systemPromptOptions.sections.mcp_servers;
        return { message: { customType: "fixture-prepared", content: "runtime context", display: false },
          ...(mode === "forced" ? { systemPrompt: `forced ${mcp || "unavailable"}` } : {}) };
      });
      pi.registerTool({ name: "fixture_lookup", label: "fixture", description: "offline fixture", parameters: Type.Object({}),
        async execute() { return { content: [{ type: "text", text: "done" }], details: {} }; } });
    } };
    const settingsManager = SettingsManager.inMemory({ packages: [], compaction: { enabled: false }, retry: { enabled: false } });
    const manager = SessionManager.inMemory(root);
    if (triggerKind === "custom") {
      manager.appendMessage({ role: "user", content: "Previous completed task", timestamp: 1 });
      manager.appendMessage({ role: "assistant", api: model.api, provider: model.provider, model: model.id,
        content: [{ type: "text", text: "done" }], stopReason: "stop", usage, timestamp: 2 });
    }
    const faux = fauxProvider({ provider: model.provider, api: model.api, models: [{ id: model.id }] });
    const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
    modelRuntime.registerNativeProvider(faux.provider);
    services = await createAgentSessionServices({ cwd: root, agentDir: root, settingsManager, modelRuntime,
      resourceLoaderOptions: { extensionFactories: [extension], disabledBuiltinExtensions: ["mcp"], noSkills: true,
        noThemes: true, noPromptTemplates: true, noContextFiles: true } });
    const requests = [];
    services.modelRuntime.streamSimple = (_model, context) => {
      requests.push(structuredClone(context));
      const n = requests.length;
      const stream = new AssistantMessageEventStream();
      const message = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
        content: n === 2 ? [] : n === 1 || n === 3 ? [{ type: "toolCall", id: `fixture-call-${n}`, name: "fixture_lookup", arguments: {} }]
          : [{ type: "text", text: "finished" }],
        stopReason: n === 2 ? "error" : n === 1 || n === 3 ? "toolUse" : "stop",
        ...(n === 2 ? { errorMessage: "HTTP 503 fixture" } : {}), usage, timestamp: Date.now() };
      if (n === 2) stream.push({ type: "error", reason: "error", error: message });
      else stream.push({ type: "done", reason: message.stopReason, message });
      stream.end();
      return stream;
    };
    const { session } = await createAgentSessionFromServices({ services, sessionManager: manager, model, tools: [] });
    wrapper = new AgentSessionWrapper(session);
    wrapper.start();
    wrapper.beginExtensionBinding();
    await wrapper.waitUntilReady();
    if (triggerKind === "user") await session.prompt("Finish the original task");
    else await session.sendCustomMessage({ customType: "fixture-task", content: "Finish the original task", display: false }, { triggerTurn: true });
    assert.equal(requests.length, 2);
    const initial = getCurrentSystemMessage(requests[0].messages);
    if (mode === "forced") assert.equal(initial.content, "forced available server");
    else {
      assert.match(initial.sections.ponytail, /active mode/);
      assert.match(initial.sections.mcp_servers, /available server/);
    }
    if (mode === "changed" || mode === "forced") mcp = "";
    const retry = wrapper.retryLastFailedTurn();
    if (mode === "aborted") {
      await entered;
      const stopped = session.abort();
      releaseRetry();
      await Promise.all([retry, stopped]);
      assert.equal(requests.length, 2, "Stop during extension preparation prevents another provider request");
    } else {
      await retry;
      assert.equal(requests.length, 4);
      for (const context of requests.slice(2)) {
        const current = getCurrentSystemMessage(context.messages);
        if (mode === "forced") assert.equal(current.content, "forced unavailable");
        else {
          assert.match(current.sections.ponytail, /active mode/);
          if (mode === "changed") assert.equal(current.sections.mcp_servers, undefined);
          else assert.match(current.sections.mcp_servers, /available server/);
        }
      }
    }
    assert.equal(session._runSystemPromptOptions, undefined, "retry releases per-run prompt options");
    const expectedTrigger = triggerKind === "user" ? ["user", "Finish the original task"] : ["custom", "fixture-task"];
    assert.deepEqual(triggers, [expectedTrigger, expectedTrigger]);
    const branch = manager.getBranch();
    assert.equal(branch.filter(entry => entry.type === "message" && entry.message.role === "user").length, 1);
    assert.equal(branch.filter(entry => entry.type === "custom_message" && entry.customType === "fixture-task").length, triggerKind === "custom" ? 1 : 0);
    assert.equal(branch.filter(entry => entry.type === "custom_message" && entry.customType === "fixture-prepared").length, mode === "aborted" ? 1 : 2);
  } finally {
    await wrapper?.shutdown();
    services?.resourceLoader.getExtensions().runtime.invalidate();
    await rm(root, { recursive: true, force: true });
  }
});
