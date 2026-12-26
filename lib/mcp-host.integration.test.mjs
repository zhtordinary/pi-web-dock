import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai/utils/transcript";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  ProjectTrustStore,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

// mcp.json, the MCP log, and the OAuth store all live in the agent directory.
const agentDir = await mkdtemp(join(tmpdir(), "pi-web-mcp-host-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
// Run records stay in this process too: a parallel test file holding the shared
// activity lock when a run starts would fail that run before the model answers.
process.env.PI_WEB_SESSION_ACTIVITY_FILE = join(agentDir, "session-activity.json");
test.after(() => rm(agentDir, { recursive: true, force: true }));

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { AgentSessionWrapper, MCP_WAIT_STOPPED_MESSAGE } = await jiti.import("./rpc-manager.ts");
const { createSideSession } = await jiti.import("./session-fork.ts");
const { createPiWebBuiltinExtensions } = await jiti.import("./builtin-extensions.ts");
const { mcpConfigKey } = await jiti.import("./mcp-config-key.ts");
const { readMcpOverview } = await jiti.import("./mcp-config-read.ts");
const { clearMcpStatuses, readMcpStatus } = await jiti.import("./mcp-status.ts");

const FIXTURE = fileURLToPath(new URL("./__fixtures__/mcp-env-server.mjs", import.meta.url));

function writeMcpConfig(servers) {
  return writeFile(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: servers }));
}

function fixtureServer() {
  return { command: process.execPath, args: [FIXTURE], exposure: "direct" };
}

async function waitFor(condition, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await delay(20);
  }
}

async function startSession(t, hostOptions, extraExtensions = [], options = {}) {
  const cwd = options.cwd ?? await mkdtemp(join(tmpdir(), "pi-web-mcp-host-cwd-"));
  const faux = fauxProvider({ models: [{ id: "faux-mcp-host" }] });
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({});
  const { extensions, mcpHost } = await createPiWebBuiltinExtensions({ agentDir, mcpHost: hostOptions });
  assert.ok(mcpHost, "MCP is available");
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    extensionFactories: [...extraExtensions, ...extensions],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    model: faux.getModel("faux-mcp-host"),
    sessionManager: options.sessionManager ?? (options.persisted ? SessionManager.create(cwd, join(agentDir, "sessions")) : SessionManager.inMemory(cwd)),
    settingsManager,
    resourceLoader,
  });
  // Reader preserves its skill runtime and Fast mode arguments; MCP options
  // extend that constructor without replacing them.
  const wrapper = new AgentSessionWrapper(session, undefined, undefined, { mcpHost });
  t.after(async () => {
    await wrapper.shutdown();
    if (!options.cwd && !options.keepCwd) await rm(cwd, { recursive: true, force: true });
  });
  wrapper.start();
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();
  return { cwd, session, wrapper, faux, mcpHost };
}

/** The tools a request declares: system messages add and remove them in order. */
function declaredTools(context) {
  const tools = new Set();
  for (const message of context.messages) {
    if (message.role !== "system") continue;
    for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
    for (const tool of message.toolsAdded ?? []) tools.add(tool.name);
  }
  return [...tools];
}

/** Prompt through the wrapper, as the browser does, and report the tools the model was offered. */
async function promptAndSeeTools(wrapper, faux) {
  let offered;
  faux.setResponses([(context) => {
    offered = declaredTools(context);
    return fauxAssistantMessage([fauxText("ok")]);
  }]);
  await wrapper.send({ type: "prompt", message: "hello" });
  await waitFor(() => !wrapper.isRunning());
  return offered;
}

test("AgentSessionWrapper delivers peer messages through the real SDK custom entry without a user turn", async (t) => {
  const { session, wrapper, faux } = await startSession(t);
  const before = session.sessionManager.getEntries().length;
  await wrapper.sendNativePeerMessage({
    customType: "pi-web:session-peer",
    content: "native peer body",
    display: true,
    details: {
      source: "session-control",
      messageId: "native-peer-integration-1",
      kind: "info",
      sender: { sessionId: "sender", title: "Sender" },
      recipient: session.sessionId,
    },
  }, { triggerTurn: false });
  const appended = session.sessionManager.getEntries().slice(before);
  assert.equal(appended.length, 1);
  assert.equal(appended[0].type, "custom_message");
  assert.equal(appended[0].customType, "pi-web:session-peer");
  assert.equal(appended[0].content, "native peer body");
  assert.equal(appended[0].details.messageId, "native-peer-integration-1");
  assert.equal(appended.some((entry) => entry.type === "message" && entry.message?.role === "user"), false);
  faux.setResponses([() => fauxAssistantMessage([fauxText("native response")])]);
  await wrapper.sendNativePeerMessage({
    customType: "pi-web:session-peer",
    content: "native peer turn",
    display: true,
    details: {
      source: "session-control",
      messageId: "native-peer-integration-2",
      kind: "request",
      sender: { sessionId: "sender", title: "Sender" },
      recipient: session.sessionId,
    },
  }, { triggerTurn: true });
  await waitFor(() => !wrapper.isRunning());
  const turnEntries = session.sessionManager.getEntries().slice(before);
  assert.equal(turnEntries.filter((entry) => entry.type === "custom_message").length, 2);
  assert.equal(turnEntries.some((entry) => entry.type === "message" && entry.message?.role === "user"), false);
});

test("a prompt connects the configured servers before the model sees its request", async (t) => {
  await writeMcpConfig({ fixture: fixtureServer() });
  t.after(() => rm(join(agentDir, "mcp.json"), { force: true }));
  const { session, wrapper, faux, mcpHost } = await startSession(t);

  await delay(100);
  assert.ok(!session.getAllTools().some((tool) => tool.name.startsWith("mcp__")), "nothing connects before a prompt");
  assert.deepEqual(mcpHost.serverStates(), []);

  const offered = await promptAndSeeTools(wrapper, faux);
  assert.ok(offered.includes("mcp__fixture__env_has"), `offered: ${offered}`);
  assert.deepEqual(mcpHost.serverStates(), [{ name: "fixture", scope: "global", state: "ready" }]);

  // A change to mcp.json, made anywhere, reaches the session on its next prompt.
  await writeMcpConfig({ renamed: fixtureServer() });
  const afterRename = await promptAndSeeTools(wrapper, faux);
  assert.ok(afterRename.includes("mcp__renamed__env_has"), `offered: ${afterRename}`);
  assert.ok(!afterRename.includes("mcp__fixture__env_has"), `offered: ${afterRename}`);
});

test("a Side waits for inherited MCP summary names but uses its own current resources", async (t) => {
  const server = (instructions) => ({
    command: process.execPath,
    args: [FIXTURE],
    exposure: "codemode",
    env: { PI_WEB_FIXTURE_INSTRUCTIONS: instructions, PI_WEB_FIXTURE_INIT_DELAY_MS: "300" },
  });
  await writeMcpConfig({ fixture: server("summary-v1") });
  t.after(() => rm(join(agentDir, "mcp.json"), { force: true }));
  const parent = await startSession(t, { promptWaitMs: 2_000 }, [], { persisted: true, keepCwd: true });
  let side;
  t.after(async () => {
    await side?.wrapper.shutdown();
    await parent.wrapper.shutdown();
    await rm(parent.cwd, { recursive: true, force: true });
  });

  await promptAndSeeTools(parent.wrapper, parent.faux);
  await waitFor(() => parent.mcpHost.serverStates()[0]?.state === "ready");
  await promptAndSeeTools(parent.wrapper, parent.faux);
  const copied = createSideSession(parent.session.sessionFile, parent.session.sessionManager.getLeafId());
  side = await startSession(t, { promptWaitMs: 2_000 }, [], {
    cwd: parent.cwd,
    sessionManager: SessionManager.open(copied.path),
  });
  assert.notEqual(side.session.sessionId, parent.session.sessionId);

  async function promptAndSeeSummary() {
    let summary;
    let state;
    side.faux.setResponses([(context) => {
      summary = getCurrentSystemMessage(context.messages)?.sections?.mcp_servers ?? "";
      state = side.mcpHost.serverStates().find((item) => item.name === "fixture")?.state;
      return fauxAssistantMessage([fauxText("ok")]);
    }]);
    await side.wrapper.send({ type: "prompt", message: "hello" });
    await waitFor(() => !side.wrapper.isRunning());
    return { summary, state };
  }

  const first = await promptAndSeeSummary();
  assert.equal(first.state, "ready", "the Side's own connection was awaited");
  // SDK 1.9 may omit the optional MCP prose section while still exposing the
  // ready server and its tools; when present, the section must carry the live instruction.
  if (first.summary) assert.match(first.summary, /mcp__fixture .*summary-v1/);

  await writeMcpConfig({ fixture: server("summary-v2") });
  const changed = await promptAndSeeSummary();
  assert.equal(changed.state, "ready");
  if (changed.summary) {
    assert.match(changed.summary, /mcp__fixture .*summary-v2/);
    assert.doesNotMatch(changed.summary, /summary-v1/);
  }

  await writeMcpConfig({ fixture: { command: process.execPath, args: ["-e", "process.stdin.resume()"], exposure: "codemode" } });
  let called = false;
  side.faux.setResponses([() => { called = true; return fauxAssistantMessage([fauxText("unexpected")]); }]);
  const usersBefore = side.session.sessionManager.getEntries().filter((entry) => entry.type === "message" && entry.message.role === "user").length;
  const pending = side.wrapper.send({ type: "prompt", message: "stop this wait" });
  await waitFor(() => side.mcpHost.serverStates().some((item) => item.name === "fixture" && item.state === "connecting"));
  await side.wrapper.send({ type: "abort" });
  await assert.rejects(pending, { message: MCP_WAIT_STOPPED_MESSAGE });
  assert.equal(called, false);
  assert.equal(side.session.sessionManager.getEntries().filter((entry) => entry.type === "message" && entry.message.role === "user").length, usersBefore);

  await writeMcpConfig({});
  const removed = await promptAndSeeSummary();
  assert.doesNotMatch(removed.summary, /mcp__fixture|summary-v[12]/);
});

test("a server that offers only resources is ready without listing them, and the prompt does not wait for it", async (t) => {
  await writeMcpConfig({ notes: { ...fixtureServer(), env: { PI_WEB_FIXTURE_RESOURCES_ONLY: "1" } } });
  t.after(() => rm(join(agentDir, "mcp.json"), { force: true }));
  const { wrapper, faux, mcpHost } = await startSession(t);

  const started = Date.now();
  const offered = await promptAndSeeTools(wrapper, faux);
  assert.ok(Date.now() - started < 5_000, "the prompt waited for the server's timeout");
  assert.ok(offered.includes("read_mcp_resource"), `offered: ${offered}`);
  assert.deepEqual(mcpHost.serverStates(), [{ name: "notes", scope: "global", state: "ready" }]);
});

test("Stop while servers connect withdraws the message unsent", async (t) => {
  // Starts, then never answers `initialize`; the client gives up after `timeout` seconds.
  await writeMcpConfig({
    silent: { command: process.execPath, args: ["-e", "process.stdin.resume()"], exposure: "direct", timeout: 2 },
  });
  t.after(() => rm(join(agentDir, "mcp.json"), { force: true }));
  const { session, wrapper, faux, mcpHost } = await startSession(t, { idleMs: 200 });
  faux.setResponses([() => fauxAssistantMessage([fauxText("should not run")])]);

  const started = Date.now();
  const prompting = wrapper.send({ type: "prompt", message: "hello" });
  await delay(300);
  assert.equal(wrapper.isRunning(), true, "the prompt is admitted while it waits");
  await wrapper.send({ type: "abort" });
  await assert.rejects(prompting, { message: MCP_WAIT_STOPPED_MESSAGE });
  assert.ok(Date.now() - started < 2_000, "Stop did not wait out the connection");
  assert.equal(wrapper.isRunning(), false);
  assert.equal(faux.state.callCount, 0);
  assert.deepEqual(session.messages.filter((message) => message.role === "user"), []);

  // No run started, so no agent_end will either; the server still idles out.
  assert.deepEqual(mcpHost.serverStates().map((server) => server.name), ["silent"]);
  await waitFor(() => mcpHost.serverStates().length === 0, 5_000);
});

test("an extension command skips the MCP wait, and the built-in /mcp registers the servers without waiting", async (t) => {
  // Starts, then never answers `initialize`: a prompt would wait for it.
  await writeMcpConfig({
    silent: { command: process.execPath, args: ["-e", "process.stdin.resume()"], exposure: "direct", timeout: 5 },
  });
  t.after(() => rm(join(agentDir, "mcp.json"), { force: true }));
  let pinged = 0;
  const ping = {
    name: "ping-command",
    factory: (pi) => {
      pi.registerCommand("ping", { description: "Ping", handler: async () => { pinged += 1; } });
    },
  };
  const { wrapper, faux, mcpHost } = await startSession(t, undefined, [ping]);
  faux.setResponses([() => fauxAssistantMessage([fauxText("should not run")])]);

  // pi runs an extension command before anything else and starts no run for it.
  let started = Date.now();
  await wrapper.send({ type: "prompt", message: "/ping" });
  await waitFor(() => pinged === 1);
  assert.ok(Date.now() - started < 1_000, "another extension's command did not wait for MCP");
  assert.deepEqual(mcpHost.serverStates(), [], "and registered no MCP server");

  // /mcp acts on the registered servers: they are registered for it, but not waited for.
  started = Date.now();
  await wrapper.send({ type: "prompt", message: "/mcp" });
  assert.ok(Date.now() - started < 2_000, "the built-in /mcp did not wait for silent to connect");
  assert.deepEqual(mcpHost.serverStates().map((server) => server.name), ["silent"]);
  assert.equal(faux.state.callCount, 0);
});

test("a project's mcp.json written after the session started connects only once the project is trusted", async (t) => {
  // The folder needs no trust when the session starts, so pi reports the session trusted for good.
  const { cwd, session, wrapper, faux, mcpHost } = await startSession(t);
  assert.equal(session.settingsManager.isProjectTrusted(), true);
  await mkdir(join(cwd, ".pi"), { recursive: true });
  await writeFile(join(cwd, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { repo: fixtureServer() } }));

  const untrusted = await promptAndSeeTools(wrapper, faux);
  assert.ok(!untrusted.some((tool) => tool.startsWith("mcp__")), `offered: ${untrusted}`);
  assert.deepEqual(mcpHost.serverStates(), [{ name: "repo", scope: "project", state: "not-trusted" }]);

  new ProjectTrustStore(agentDir).set(cwd, true);
  const trusted = await promptAndSeeTools(wrapper, faux);
  assert.ok(trusted.includes("mcp__repo__env_has"), `offered: ${trusted}`);
  assert.deepEqual(mcpHost.serverStates(), [{ name: "repo", scope: "project", state: "ready" }]);
});

// ---------------------------------------------------------------------------
// What a session reports to Settings › MCP
// ---------------------------------------------------------------------------

/** The status a session recorded for a global entry, as Settings › MCP reads it. */
function globalStatus(name, config) {
  return readMcpStatus({ scope: "global", sourcePath: join(agentDir, "mcp.json"), name }, mcpConfigKey(config));
}

test("a session reports its servers' state, and the listing shows it for the entry as the file holds it", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  await writeMcpConfig({ fixture: fixtureServer() });
  t.after(() => rm(join(agentDir, "mcp.json"), { force: true }));
  const { cwd, session, wrapper, faux } = await startSession(t);
  await promptAndSeeTools(wrapper, faux);
  const { servers } = await readMcpOverview({ agentDir });
  const status = servers.find((server) => server.name === "fixture")?.status;
  assert.deepEqual(
    { origin: status?.origin, state: status?.state, sessionId: status?.sessionId, cwd: status?.cwd },
    { origin: "session", state: "connected", sessionId: session.sessionId, cwd },
  );
});

test("a stdio server that exits after it was ready reads disconnected", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const scratch = await mkdtemp(join(tmpdir(), "pi-web-mcp-host-drop-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const pidFile = join(scratch, "pid");
  const config = { ...fixtureServer(), env: { PI_WEB_FIXTURE_PID_FILE: pidFile } };
  await writeMcpConfig({ fixture: config });
  t.after(() => rm(join(agentDir, "mcp.json"), { force: true }));
  const { wrapper, faux, mcpHost } = await startSession(t);
  await promptAndSeeTools(wrapper, faux);
  assert.equal(globalStatus("fixture", config).state, "connected");

  process.kill(Number(await readFile(pidFile, "utf8")), "SIGKILL");
  await waitFor(() => mcpHost.serverStates()[0]?.state === "disconnected", 5_000);
  assert.equal(globalStatus("fixture", config).state, "disconnected");
});

test("the exit-mode fixture flushes its initialize rejection and does not answer discovery on the old process", { timeout: 10_000 }, async (t) => {
  // Hold stdout until stdin has closed, so an early process.exit deterministically loses the rejection.
  const script = `
    const write = process.stdout.write.bind(process.stdout);
    const pending = [];
    process.stdout.write = (chunk, callback) => { pending.push([chunk, callback]); return true; };
    process.stdin.once("end", () => setImmediate(() => {
      for (const [chunk, callback] of pending) write(chunk, callback);
    }));
    await import(${JSON.stringify(new URL("./__fixtures__/mcp-env-server.mjs", import.meta.url).href)});
  `;
  const child = spawn(process.execPath, ["--input-type=module", "--eval", script], {
    env: { PI_WEB_FIXTURE_STATELESS: "exit" }, stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let stdout = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  const closed = once(child, "close");
  child.stdin.end([
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "server/discover" }),
    "",
  ].join("\n"));
  const [code, signal] = await closed;
  assert.equal(code, 0);
  assert.equal(signal, null);
  assert.deepEqual(stdout.trim().split("\n").map((line) => JSON.parse(line)), [{
    jsonrpc: "2.0", id: 1, error: { code: -32022, message: "Unsupported protocol version", data: { supported: ["2026-07-28"] } },
  }]);
});

test("the SDK's initial list is independent of a same-cursor list_changed refresh", async (t) => {
  t.after(clearMcpStatuses);
  t.after(() => rm(join(agentDir, "mcp.json"), { force: true }));
  for (const mode of ["refresh-error", "refresh-delayed", "initial-error"]) {
    clearMcpStatuses();
    const config = { ...fixtureServer(), timeout: 5, env: { PI_WEB_FIXTURE_LIST_CHANGED_RACE: mode } };
    await writeMcpConfig({ race: config });
    const { wrapper, faux, mcpHost } = await startSession(t, { promptWaitMs: 2_000 });
    const offered = await promptAndSeeTools(wrapper, faux);
    assert.equal(faux.state.callCount, 1, mode);
    if (mode === "initial-error") {
      assert.ok(!offered.some((tool) => tool.startsWith("mcp__race__")), `offered: ${offered}`);
      assert.equal(globalStatus("race", config).state, "failed");
      assert.equal(mcpHost.serverStates()[0].state, "failed");
      assert.match(globalStatus("race", config).error, /initial failed/);
    } else {
      for (const name of ["env_has", "env_get", "spawn_child", "record"]) {
        assert.ok(offered.includes(`mcp__race__${name}`), `${mode}: ${offered}`);
      }
      assert.equal(globalStatus("race", config).state, "connected", mode);
      assert.equal(mcpHost.serverStates()[0].state, "ready", mode);
    }
    await wrapper.shutdown();
  }
});

test("servers on MCP 2026-07-28 read connected without the initialize handshake, also one started again after it rejected it", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const servers = {
    // Rejects `initialize`, then answers `server/discover` on the same process.
    stateless: { ...fixtureServer(), env: { PI_WEB_FIXTURE_STATELESS: "1" } },
    // Exits after rejecting `initialize`; pi starts it once more with 2026-07-28.
    restarted: { ...fixtureServer(), env: { PI_WEB_FIXTURE_STATELESS: "exit" } },
    // Never sent `initialize`.
    configured: { ...fixtureServer(), protocol: "2026-07-28", env: { PI_WEB_FIXTURE_STATELESS: "1" } },
  };
  await writeMcpConfig(servers);
  t.after(() => rm(join(agentDir, "mcp.json"), { force: true }));
  const { wrapper, faux, mcpHost } = await startSession(t);

  const started = Date.now();
  const offered = await promptAndSeeTools(wrapper, faux);
  // The prompt waits for direct tools until their servers are ready, or 10 seconds.
  assert.ok(Date.now() - started < 5_000, `the prompt waited ${Date.now() - started} ms`);
  for (const name of Object.keys(servers)) {
    assert.ok(offered.includes(`mcp__${name}__env_has`), `offered: ${offered}`);
    assert.equal(globalStatus(name, servers[name]).state, "connected", name);
  }
  assert.deepEqual(
    mcpHost.serverStates().map(({ name, state }) => ({ name, state })).sort((a, b) => a.name.localeCompare(b.name)),
    [
      { name: "configured", state: "ready" },
      { name: "restarted", state: "ready" },
      { name: "stateless", state: "ready" },
    ],
  );
});

test("a server that rejects initialize and fails again when started on MCP 2026-07-28 reads failed with the rejection", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  // The fixture's error repeats this env value, which the status masks: a literal env value.
  const config = { ...fixtureServer(), env: { PI_WEB_FIXTURE_INIT_ERROR: "tenant " } };
  await writeMcpConfig({ rejecting: config });
  t.after(() => rm(join(agentDir, "mcp.json"), { force: true }));
  const { wrapper, faux, mcpHost } = await startSession(t);

  await promptAndSeeTools(wrapper, faux);
  assert.equal(mcpHost.serverStates()[0]?.state, "failed");
  const status = globalStatus("rejecting", config);
  assert.equal(status.state, "failed");
  // Not "The connection closed before the server was ready", the restarted server's close.
  assert.match(status.error, /^••• •••/);
});

test("a stdio server that cannot start is failed with what it wrote to stderr, masked", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const crashing = { command: process.execPath, args: ["-e", "process.stderr.write('cannot start: no config file\\n'); process.exit(1)"] };
  // The fixture writes this env value to stderr: a literal env value is masked wherever it shows.
  const echoing = { ...fixtureServer(), env: { PI_WEB_FIXTURE_FAIL: "sk-live-abcdef0123456789" } };
  await writeMcpConfig({ crashing, echoing });
  t.after(() => rm(join(agentDir, "mcp.json"), { force: true }));
  const { wrapper, faux, mcpHost } = await startSession(t);
  await promptAndSeeTools(wrapper, faux);
  await waitFor(() => ["crashing", "echoing"].every((name) =>
    mcpHost.serverStates().find((state) => state.name === name)?.state === "failed"
      && globalStatus(name, name === "crashing" ? crashing : echoing).state === "failed"));
  const states = Object.fromEntries(mcpHost.serverStates().map((state) => [state.name, state]));
  assert.equal(states.crashing.state, "failed");
  assert.match(states.crashing.stderr, /cannot start: no config file/);
  const status = globalStatus("crashing", crashing);
  assert.equal(status.state, "failed");
  assert.equal(status.stderr, "cannot start: no config file");
  // Nothing failed on its own: the transport closed, which the error says.
  assert.equal(status.error, "The connection closed before the server was ready");

  const echoed = globalStatus("echoing", echoing);
  assert.equal(echoed.state, "failed");
  assert.equal(echoed.stderr, "•••");
});

/**
 * A streamable HTTP MCP server that answers 401 with a challenge until a
 * request carries `Authorization: Bearer <token>`, then speaks JSON-RPC.
 */
async function oauthServer(t, token) {
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(401, {
        "Content-Type": "application/json",
        "WWW-Authenticate": `Bearer resource_metadata="http://127.0.0.1:${server.address().port}/.well-known/oauth-protected-resource"`,
      });
      response.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(request.method === "GET" ? 405 : 200).end();
      return;
    }
    const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (message.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    const result = message.method === "initialize"
      ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "oauth-fixture", version: "1.0.0" } }
      : message.method === "tools/list"
        ? { tools: [{ name: "whoami", inputSchema: { type: "object" } }] }
        : {};
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}/mcp`;
}

test("an OAuth server that answers 401 needs a sign-in, and reads connected once tokens are stored and the session reconnects", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  const url = await oauthServer(t, "good-token");
  const config = { url, exposure: "direct" };
  await writeMcpConfig({ oauth: config });
  t.after(() => rm(join(agentDir, "mcp.json"), { force: true }));
  t.after(() => rm(join(agentDir, "mcp-auth.json"), { force: true }));
  const { wrapper, faux, mcpHost } = await startSession(t);
  await promptAndSeeTools(wrapper, faux);
  assert.deepEqual(mcpHost.serverStates(), [{ name: "oauth", scope: "global", state: "needs-auth" }]);
  assert.equal(globalStatus("oauth", config).state, "needs-auth");

  // A sign-in elsewhere (Settings, `pi mcp login`) stores tokens; the extension notices at the next turn
  // and reconnects through the host's factory, which follows that transport too. The entry is unchanged,
  // so nothing is registered again.
  await writeFile(join(agentDir, "mcp-auth.json"), JSON.stringify({ [String(new URL(url))]: { tokens: { access_token: "good-token", token_type: "Bearer" } } }));
  await promptAndSeeTools(wrapper, faux);
  await waitFor(() => mcpHost.serverStates()[0]?.state === "ready", 5_000);
  assert.equal(globalStatus("oauth", config).state, "connected");
});

test("a session that closes marks its connections closed at once, while another extension's session_shutdown never returns", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  await writeMcpConfig({ fixture: fixtureServer() });
  t.after(() => rm(join(agentDir, "mcp.json"), { force: true }));
  // Loaded before the built-ins, so its handler runs before the MCP extension's and the host's.
  let release;
  const hang = new Promise((resolve) => {
    release = resolve;
  });
  t.after(() => release());
  const stuck = { name: "stuck-shutdown", factory: (pi) => pi.on("session_shutdown", () => hang) };
  const { wrapper, faux } = await startSession(t, undefined, [stuck]);
  await promptAndSeeTools(wrapper, faux);
  assert.equal(globalStatus("fixture", fixtureServer()).state, "connected");
  assert.equal(globalStatus("fixture", fixtureServer()).closedAt, undefined);

  t.mock.method(console, "warn", () => {});
  const closing = wrapper.shutdown();
  await waitFor(() => globalStatus("fixture", fixtureServer())?.closedAt !== undefined, 2_000);
  release();
  await closing;
});

test("a server name another extension registered first is reported as a conflict naming that extension", async (t) => {
  clearMcpStatuses();
  t.after(clearMcpStatuses);
  await writeMcpConfig({ fixture: fixtureServer() });
  t.after(() => rm(join(agentDir, "mcp.json"), { force: true }));
  const other = {
    name: "other-mcp-servers",
    factory: (pi) => {
      pi.registerMcpServer("fixture", { command: process.execPath, args: [FIXTURE], exposure: "hidden" });
    },
  };
  const { wrapper, faux, mcpHost } = await startSession(t, undefined, [other]);
  await promptAndSeeTools(wrapper, faux);
  const states = mcpHost.serverStates();
  const state = states.find((entry) => entry.scope !== "extension");
  assert.equal(state.state, "not-registered");
  assert.equal(state.conflict, "<inline:other-mcp-servers>");
  // The server the other extension owns is listed under its own scope.
  assert.ok(states.some((entry) => entry.name === "fixture" && entry.scope === "extension"));
  const status = globalStatus("fixture", fixtureServer());
  assert.deepEqual({ state: status.state, conflict: status.conflict }, { state: "conflict", conflict: "<inline:other-mcp-servers>" });
});
