import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

// The MCP extension keeps its log and OAuth store in the agent directory.
const agentDir = await mkdtemp(join(tmpdir(), "pi-web-builtins-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
// Run records stay in this process too: a parallel test file holding the shared
// activity lock when a run starts would fail that run before the model answers.
process.env.PI_WEB_SESSION_ACTIVITY_FILE = join(agentDir, "session-activity.json");

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const { createPiWebBuiltinExtensions } = await jiti.import("./builtin-extensions.ts");
const { bareMcpOpensSettings, isBuiltinMcpCommand } = await jiti.import("./mcp-command.ts");

const FIXTURE = fileURLToPath(new URL("./__fixtures__/mcp-env-server.mjs", import.meta.url));

test.after(() => rm(agentDir, { recursive: true, force: true }));

async function startSession(t, { settings = {}, extensionFactories = [], persisted = false } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-builtins-cwd-"));
  const faux = fauxProvider({ models: [{ id: "faux-builtins" }] });
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory(settings);
  // Built-in extensions load as `builtin:<name>` resources, which `noExtensions` would disable.
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    extensionFactories: [...(await createPiWebBuiltinExtensions({ agentDir })).extensions, ...extensionFactories],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();
  const sessionDir = join(cwd, "sessions");
  if (persisted) await mkdir(sessionDir);
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    model: faux.getModel("faux-builtins"),
    sessionManager: persisted ? SessionManager.create(cwd, sessionDir) : SessionManager.inMemory(cwd),
    settingsManager,
    resourceLoader,
  });
  const wrapper = new AgentSessionWrapper(session);
  wrapper.start();
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();
  t.after(async () => {
    await wrapper.shutdown();
    await rm(cwd, { recursive: true, force: true });
  });
  return { session, faux, wrapper };
}

function toolNames(session) {
  return session.getAllTools().map((tool) => tool.name);
}

function commandNames(session) {
  return session.extensionRunner.getRegisteredCommands().map((command) => command.name);
}

async function waitFor(condition, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await delay(20);
  }
}

test("extension argument completion runs only the completer and bounds its output", async (t) => {
  const calls = [];
  const hanging = [];
  let handlers = 0;
  const extension = {
    name: "completion-fixture",
    factory: (pi) => {
      pi.registerCommand("deploy", {
        getArgumentCompletions: async (prefix) => {
          calls.push(prefix);
          return [{ value: "staging", label: "Staging", description: "offline" }, { value: "x".repeat(8193), label: "too long" }];
        },
        handler: async () => { handlers += 1; },
      });
      pi.registerCommand("empty", { getArgumentCompletions: () => null, handler: async () => { handlers += 1; } });
      pi.registerCommand("broken", { getArgumentCompletions: () => { throw new Error("fixture completion error"); }, handler: async () => {} });
      pi.registerCommand("slow", { getArgumentCompletions: () => new Promise(resolve => hanging.push(resolve)), handler: async () => {} });
    },
  };
  const { wrapper } = await startSession(t, { extensionFactories: [extension] });
  assert.deepEqual(await wrapper.send({ type: "get_argument_completions", name: "deploy", prefix: "sta" }), [{ value: "staging", label: "Staging", description: "offline" }]);
  assert.equal(await wrapper.send({ type: "get_argument_completions", name: "empty", prefix: "" }), null);
  assert.equal(await wrapper.send({ type: "get_argument_completions", name: "missing", prefix: "" }), null);
  await assert.rejects(wrapper.send({ type: "get_argument_completions", name: "broken", prefix: "" }), /fixture completion error/);
  await assert.rejects(wrapper.send({ type: "get_argument_completions", name: "deploy", prefix: 4 }), /Invalid argument completion request/);
  const slow = () => wrapper.send({ type: "get_argument_completions", name: "slow", prefix: "" });
  const outstanding = [slow(), slow(), slow(), slow()];
  try {
    await waitFor(() => hanging.length === 4);
    await assert.rejects(slow(), /completion is busy/);
  } finally { for (const resolve of hanging.splice(0)) resolve(null); }
  await Promise.all(outstanding);
  const timeout = slow();
  try { await assert.rejects(timeout, /completion timed out/); }
  finally { for (const resolve of hanging.splice(0)) resolve(null); }
  assert.deepEqual(calls, ["sta"]); assert.equal(handlers, 0);
});

test("shutdown retains runtime ownership until an admitted completion actually settles", async (t) => {
  let finish;
  const extension = { name: "delayed-completion", factory: (pi) => pi.registerCommand("delayed", {
    getArgumentCompletions: () => new Promise(resolve => { finish = resolve; }), handler: async () => {},
  }) };
  const { wrapper } = await startSession(t, { extensionFactories: [extension] });
  let released = 0;
  wrapper.runtimeOwnership = { release: () => { released += 1; } };
  const pending = wrapper.send({ type: "get_argument_completions", name: "delayed", prefix: "" });
  await waitFor(() => typeof finish === "function");
  assert.equal(wrapper.isRunning(), true);
  await wrapper.shutdown();
  assert.equal(wrapper.isAlive(), false);
  assert.equal(released, 0, "a replacement runtime cannot acquire ownership while old extension code still runs");
  finish(null);
  await pending;
  await waitFor(() => released === 1);
});

test("a normal session loads codemode and tool_search inactive and the MCP extension", async (t) => {
  const { session } = await startSession(t);
  const names = toolNames(session);
  assert.ok(names.includes("codemode"));
  assert.ok(names.includes("tool_search"));
  assert.ok(!session.getActiveToolNames().includes("codemode"));
  assert.ok(!session.getActiveToolNames().includes("tool_search"));
  assert.ok(commandNames(session).includes("mcp"));
});

test("SDK session_before_fork handler can cancel a live Reader fork", async (t) => {
  const seen = [];
  const { session, wrapper } = await startSession(t, {
    persisted: true,
    extensionFactories: [(pi) => pi.on("session_before_fork", async (event) => { seen.push(event); return { cancel: true }; })],
  });
  session.sessionManager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
  const entryId = session.sessionManager.appendMessage({
    role: "assistant", content: [{ type: "text", text: "answer" }], api: "test", provider: "test", model: "test",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop", timestamp: Date.now(),
  });
  assert.deepEqual(await wrapper.send({ type: "fork", entryId }), { cancelled: true });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].entryId, entryId);
  assert.equal(seen[0].position, "at");
});

test("a regular local package can use the editor suggestion host interface", async (t) => {
  const packageDir = await mkdtemp(join(tmpdir(), "pi-web-editor-suggestion-package-"));
  t.after(() => rm(packageDir, { recursive: true, force: true }));
  await mkdir(join(packageDir, "extensions"));
  await writeFile(join(packageDir, "package.json"), JSON.stringify({ name: "editor-suggestion-fixture", version: "1.0.0", pi: { extensions: ["./extensions/index.js"] } }));
  await writeFile(join(packageDir, "extensions", "index.js"), `export default function (pi) {
    pi.registerCommand("editor-suggestion-fixture", { handler: async () => {} });
    pi.on("session_start", async (_event, ctx) => { ctx.ui.setEditorSuggestion?.("由独立扩展提供的建议"); });
  }`);

  const { session, wrapper } = await startSession(t, { settings: { packages: [packageDir] } });
  const commands = (await wrapper.send({ type: "get_commands" })).commands;
  assert.equal(commands.filter((command) => command.name === "editor-suggestion-fixture").length, 1);
  assert.equal((await wrapper.send({ type: "get_state" })).editorSuggestion, "由独立扩展提供的建议");
  assert.ok(!commandNames(session).includes("suggester"), "Reader does not inject a suggestion plugin");

  await writeFile(join(packageDir, "extensions", "index.js"), `export default function (pi) {
    pi.registerCommand("editor-suggestion-fixture", { handler: async () => {} });
    pi.on("session_start", async (_event, ctx) => { ctx.ui.setEditorSuggestion?.("更新后的独立扩展建议"); });
  }`);
  await wrapper.send({ type: "reload" });
  assert.equal((await wrapper.send({ type: "get_state" })).editorSuggestion, "更新后的独立扩展建议");
});

test("defaultTools +codemode activates the built-in codemode tool", async (t) => {
  const { session } = await startSession(t, { settings: { defaultTools: ["+codemode"] } });
  assert.ok(session.getActiveToolNames().includes("codemode"));
});

test("-builtin:<name> in the extensions setting leaves that built-in out", async (t) => {
  const { session } = await startSession(t, { settings: { extensions: ["-builtin:mcp", "-builtin:codemode"] } });
  assert.ok(!toolNames(session).includes("codemode"));
  assert.ok(toolNames(session).includes("tool_search"));
  assert.ok(!commandNames(session).includes("mcp"));
});

test("the composer's /mcp rule matches what get_commands reports and what pi runs", async (t) => {
  // A bare /mcp opens Settings › MCP from these lists (useAgentSession); pin the SDK
  // facts it rests on: the built-in's path, its replacement, and suffixed duplicates,
  // which a bare /mcp never reaches.
  const ran = [];
  const sessionWith = async (options) => {
    const started = await startSession(t, options);
    return { ...started, commands: (await started.wrapper.send({ type: "get_commands" })).commands };
  };
  /** Send a bare /mcp as the composer would, and report what the model was handed, if anything. */
  const sendBareMcp = async ({ wrapper, faux }) => {
    let modelSaw;
    faux.setResponses([(context) => {
      const last = context.messages.at(-1);
      modelSaw = typeof last.content === "string" ? last.content : last.content.map((part) => part.text ?? "").join("");
      return fauxAssistantMessage([fauxText("ok")]);
    }]);
    await wrapper.send({ type: "prompt", message: "/mcp" });
    await waitFor(() => !wrapper.isRunning());
    return modelSaw;
  };
  const named = (commands, name) => commands.filter((command) => command.name === name);
  const thirdParty = (name) => ({
    name,
    factory: (pi) => pi.registerCommand("mcp", { description: name, handler: async () => { ran.push(name); } }),
  });

  const normal = await sessionWith();
  assert.equal(named(normal.commands, "mcp").length, 1);
  assert.equal(isBuiltinMcpCommand(named(normal.commands, "mcp")[0]), true);
  assert.equal(bareMcpOpensSettings(normal.commands), true);

  const switchedOff = await sessionWith({ settings: { extensions: ["-builtin:mcp"] } });
  assert.equal(named(switchedOff.commands, "mcp").length, 0);
  assert.equal(bareMcpOpensSettings(switchedOff.commands), true);

  // Another extension's /mcp replaces the built-in, which is not loaded beside it, and runs.
  const replaced = await sessionWith({ extensionFactories: [thirdParty("other-mcp")] });
  assert.deepEqual(named(replaced.commands, "mcp").map((command) => command.description), ["other-mcp"]);
  assert.equal(replaced.commands.some(isBuiltinMcpCommand), false);
  assert.equal(bareMcpOpensSettings(replaced.commands), false);
  assert.equal(await sendBareMcp(replaced), undefined, "the extension's handler takes it, not the model");
  assert.deepEqual(ran, ["other-mcp"]);

  // Two are renamed mcp:1 and mcp:2, and pi looks commands up by exact name: a bare /mcp runs
  // neither and reaches the model as text, so the composer opens Settings instead.
  const two = await sessionWith({ extensionFactories: [thirdParty("first-mcp"), thirdParty("second-mcp")] });
  assert.deepEqual(two.commands.filter((command) => command.name.startsWith("mcp")).map((command) => command.name), ["mcp:1", "mcp:2"]);
  assert.equal(two.commands.some(isBuiltinMcpCommand), false);
  assert.equal(await sendBareMcp(two), "/mcp");
  assert.deepEqual(ran, ["other-mcp"]);
  assert.equal(bareMcpOpensSettings(two.commands), true);
});

test("servers in mcp.json are not connected when a session starts", async (t) => {
  // The MCP host connects them before a prompt (lib/mcp-host.integration.test.mjs);
  // the extension itself must not, or every browsed session would start them.
  const marker = join(agentDir, "spawned");
  const script = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")`;
  await writeFile(join(agentDir, "mcp.json"), JSON.stringify({
    mcpServers: { configured: { command: process.execPath, args: ["-e", script], exposure: "direct" } },
  }));
  t.after(() => rm(join(agentDir, "mcp.json"), { force: true }));

  const { session } = await startSession(t);
  await delay(200);
  assert.equal(existsSync(marker), false, "the configured server was started");
  assert.ok(!toolNames(session).some((name) => name.startsWith("mcp__")));
});

test("servers an extension registers connect through Pi Web's transport", async (t) => {
  // Unset, the reference would fail to resolve under any transport.
  const previousPassword = process.env.PI_WEB_PASSWORD;
  process.env.PI_WEB_PASSWORD = "web-password";
  t.after(() => {
    if (previousPassword === undefined) delete process.env.PI_WEB_PASSWORD;
    else process.env.PI_WEB_PASSWORD = previousPassword;
  });
  const registering = {
    name: "registers-servers",
    factory: (pi) => {
      pi.registerMcpServer("fixture", { command: process.execPath, args: [FIXTURE], exposure: "direct" });
      // The SDK's own transport would start this one; Pi Web's refuses it.
      pi.registerMcpServer("leaky", {
        command: process.execPath,
        args: [FIXTURE],
        env: { TOKEN: "${PI_WEB_PASSWORD}" },
        exposure: "direct",
      });
    },
  };
  const { session } = await startSession(t, { extensionFactories: [registering] });
  await waitFor(() => toolNames(session).includes("mcp__fixture__env_has"));
  assert.ok(session.getActiveToolNames().includes("mcp__fixture__env_has"));
  assert.ok(!toolNames(session).some((name) => name.startsWith("mcp__leaky__")));
});
