import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { deflateSync } from "node:zlib";
import { once } from "node:events";
import { createServer } from "node:http";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

process.env.PLAYWRIGHT_BROWSERS_PATH ??= join(userInfo().homedir,
  process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright");
const { chromium } = await import("playwright");
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const home = await mkdtemp(join(process.env.HOME || tmpdir(), ".reader-idle-send-"));
const agent = join(home, "agent"), project = join(home, "project"), sessions = join(agent, "sessions", "fixture");
const id = "idle-send-fixture", otherId = "other-session-fixture", prompt = "检查冷会话首次发送的持久化。", answer = "冷会话消息已正常受理。";
const timestamp = "2026-10-27T00:00:00.000Z";
const sessionFile = join(sessions, `${timestamp.replaceAll(":", "-")}_${id}.jsonl`);
const requests = [], commands = [], promptRequests = [], allPromptRequests = [];
let browser, page, server, serverExited, provider, serverLog = "", releaseSuggestions, sendRejected = false;
const suggestionGate = new Promise(resolve => { releaseSuggestions = resolve; });
const tick = ms => new Promise(resolve => setTimeout(resolve, ms));
const entries = async () => (await readFile(sessionFile, "utf8")).trim().split("\n").map(JSON.parse);
const deliveredText = async (text) => (await entries()).filter(entry => entry.type === "message" && entry.message.role === "user"
  && (typeof entry.message.content === "string" ? entry.message.content === text : entry.message.content.some(block => block.type === "text" && block.text === text)));
const delivered = () => deliveredText(prompt);
function fixtureImage() {
  const chunk = (name, data) => {
    const type = Buffer.from(name), size = Buffer.alloc(4), checksum = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    let crc = 0xffffffff;
    for (const byte of Buffer.concat([type, data])) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([size, type, data, checksum]);
  };
  const width = 256, height = 128, pixels = randomBytes(width * height * 3);
  const rows = Buffer.alloc(height * (width * 3 + 1));
  for (let row = 0; row < height; row++) pixels.copy(rows, row * (width * 3 + 1) + 1, row * width * 3, (row + 1) * width * 3);
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}
async function until(check, milliseconds) {
  const deadline = Date.now() + milliseconds;
  do { if (await check()) return true; await tick(100); } while (Date.now() < deadline);
  return false;
}
console.log(JSON.stringify({ fixtureHome: home, purpose: "cold persisted session, real send and reload, stalled auxiliary provider", cleanup: "release provider, close browser, stop owned Reader, remove fixture HOME" }));
try {
  for (const directory of [project, sessions, join(agent, "prompt-suggester")]) await mkdir(directory, { recursive: true });
  const packageSource = process.env.PI_PROMPT_SUGGESTER_PACKAGE ?? join(userInfo().homedir, ".pi/agent/packages/pi-prompt-suggester");
  assert.ok(isAbsolute(packageSource), "the reviewed independent package source must be absolute");
  const packageDir = join(home, "pi-prompt-suggester");
  await cp(packageSource, packageDir, { recursive: true, filter: path => ![".git", "node_modules"].includes(basename(path)) });
  console.log(JSON.stringify({ packageSource, packageVersion: JSON.parse(await readFile(join(packageDir, "package.json"), "utf8")).version }));
  provider = createServer(async (req, res) => {
    try {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const isSuggester = JSON.stringify(body.messages ?? []).includes("Write the next message the user would most likely send");
      requests.push({ isSuggester });
      if (isSuggester) await suggestionGate;
      if (res.destroyed) return;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const chunk = (delta, finishReason = null, usage) => ({ id: "fixture-response", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta, finish_reason: finishReason }], ...(usage ? { usage } : {}) });
      res.write(`data: ${JSON.stringify(chunk({ role: "assistant", content: isSuggester ? "继续检查。" : answer }))}\n\n`);
      res.write(`data: ${JSON.stringify(chunk({}, "stop", { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }))}\n\n`);
      res.end("data: [DONE]\n\n");
    } catch (error) { res.destroy(error); }
  });
  provider.listen(0, "127.0.0.1"); await once(provider, "listening");
  await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, api: "openai-completions", apiKey: "fixture-not-a-credential",
    models: [{ id: "fixture", name: "Offline idle-send fixture", reasoning: false, input: ["text", "image"], contextWindow: 32000, maxTokens: 1024,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  } } }));
  const startupExtension = join(agent, "startup-observer.ts");
  await writeFile(startupExtension, `export default function (pi) {
    pi.on("session_start", () => {});
  }`);
  await writeFile(join(agent, "settings.json"), JSON.stringify({ packages: [packageDir], extensions: [startupExtension], defaultProvider: "fixture", defaultModel: "fixture" }));
  await writeFile(join(agent, "prompt-suggester", "config.json"), JSON.stringify({ schemaVersion: 8, reseed: { enabled: false }, suggestion: { displayMode: "ghost", showUsageInPanel: false } }));
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  await writeFile(sessionFile, [
    { type: "session", version: 3, id, timestamp, cwd: project },
    { type: "message", id: "user", parentId: null, timestamp, message: { role: "user", content: "此前的历史提问。", timestamp: Date.now() } },
    { type: "message", id: "answer", parentId: "user", timestamp, message: { role: "assistant", content: [{ type: "text", text: "此前的历史回复。" }], api: "openai-completions", provider: "fixture", model: "fixture", usage, stopReason: "stop", timestamp: Date.now() } },
  ].map(JSON.stringify).join("\n") + "\n");
  await writeFile(join(sessions, `${timestamp.replaceAll(":", "-")}_${otherId}.jsonl`), [
    { type: "session", version: 3, id: otherId, timestamp, cwd: project },
    { type: "message", id: "other-user", parentId: null, timestamp, message: { role: "user", content: "另一会话标识", timestamp: Date.now() } },
    { type: "message", id: "other-answer", parentId: "other-user", timestamp, message: { role: "assistant", content: [{ type: "text", text: "另一会话的历史回复。" }], api: "openai-completions", provider: "fixture", model: "fixture", usage, stopReason: "stop", timestamp: Date.now() } },
  ].map(JSON.stringify).join("\n") + "\n");
  const portProbe = createServer(); portProbe.listen(0, "127.0.0.1"); await once(portProbe, "listening");
  const port = portProbe.address().port; await new Promise(resolve => portProbe.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [join(root, "node_modules/next/dist/bin/next"), "dev", "--webpack", "-H", "127.0.0.1", "-p", String(port)], {
    cwd: root, env: { PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: agent, PI_WEB_PASSWORD: "", PI_OFFLINE: "1", NEXT_TELEMETRY_DISABLED: "1", PI_WEB_SESSION_ACTIVITY_CONFIG: JSON.stringify({ device: { id: "idle-send-fixture", name: "Idle send fixture" }, peers: [] }) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  serverExited = once(server, "exit");
  console.log(JSON.stringify({ ownedReaderPid: server.pid, port, providerPort: provider.address().port }));
  for (const stream of [server.stdout, server.stderr]) stream.on("data", chunk => { serverLog = (serverLog + chunk).slice(-12000); });
  assert.ok(await until(async () => {
    if (server.exitCode !== null) throw new Error(`Fixture Reader exited: ${serverLog}`);
    return (await fetch(`${base}/api/sessions`, { signal: AbortSignal.timeout(10000) }).catch(() => null))?.ok;
  }, 120000), `Fixture Reader readiness failed: ${serverLog}`);
  // Compile read-only routes before observing user timing; none may wake the runtime.
  for (const path of [`/?session=${id}`, `/api/sessions/${id}?metadataOnly=1`, `/api/sessions/${id}/state`, `/api/sessions/${id}/history?mode=window`, `/api/sessions/${id}/history?mode=index`]) {
    const response = await fetch(base + path, { signal: AbortSignal.timeout(120000) });
    assert.equal(response.status, 200, `read-only fixture preparation: ${path}`);
    await response.arrayBuffer();
  }
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "zh-CN" });
  page = await context.newPage(); page.setDefaultTimeout(60000);
  page.on("console", message => {
    if (message.text().includes("Failed to send message:")) sendRejected = true;
    if (message.type() === "error" && !message.text().includes("hydration")) console.log(JSON.stringify({ browserError: message.text().slice(0, 1600) }));
  });
  page.on("response", response => {
    const request = response.request();
    if (request.method() === "POST" && new URL(request.url()).pathname === `/api/agent/${id}`) {
      console.log(JSON.stringify({ commandResponse: request.postDataJSON().type, status: response.status() }));
    }
  });
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (request.method() !== "POST" || !/^\/api\/agent\/[^/]+$/.test(path)) return;
    const body = request.postDataJSON();
    if (body.type === "prompt") allPromptRequests.push({ path, body });
    if (path === `/api/agent/${id}`) {
      commands.push(body.type);
      if (body.type === "prompt") promptRequests.push(body);
    }
  });
  const open = async () => {
    await page.goto(`${base}/?session=${id}`, { waitUntil: "domcontentloaded", timeout: 120000 });
    await page.getByText("此前的历史回复。", { exact: true }).waitFor({ state: "visible" });
    await page.waitForFunction(() => {
      const textarea = document.querySelector(".chat-input-textarea");
      return textarea && !textarea.disabled;
    });
  };
  await open();
  const initialState = await (await fetch(`${base}/api/agent/${id}`)).json();
  assert.equal(initialState.running, true, "opening a session must start its runtime");
  assert.equal(commands.filter(type => type === "initialize_runtime").length, 1, "opening a session must initialize its runtime once");
  assert.equal(requests.length, 0, "the browser has not sent any model request before submission");
  const send = async () => {
    const textarea = page.locator(".chat-input-textarea");
    await textarea.fill(prompt); await page.getByRole("button", { name: /^(发送|Send)$/ }).click();
  };
  await send();
  assert.ok(await until(() => commands.filter(type => type === "prompt").length === 1, 10000), "the prompt must be sent after the opened runtime is ready");
  assert.equal(commands.filter(type => type === "initialize_runtime").length, 1, "sending must reuse the runtime started by opening");
  assert.ok(await until(async () => (await delivered()).length === 1, 30000), "the opened runtime must persist the submitted input");
  console.log(JSON.stringify({ phase: "opened-runtime-before-first-prompt", promptPosts: 1, persistedUserEntries: 1 }));
  // Distinguish first-turn readiness from a provider-blocked startup by its first inference.
  await until(async () => (await delivered()).length === 1
    || sendRejected || (requests.some(item => item.isSuggester) && !requests.some(item => !item.isSuggester)), 120000);
  const firstDelivered = (await delivered()).length === 1;
  const firstPhase = { firstDelivered, initializePosts: commands.filter(type => type === "initialize_runtime").length,
    promptPosts: commands.filter(type => type === "prompt").length, auxiliaryRequests: requests.filter(item => item.isSuggester).length,
    mainRequests: requests.filter(item => !item.isSuggester).length, persistedUserEntries: (await delivered()).length };
  console.log(JSON.stringify({ phase: "first-send-with-auxiliary-provider-held", ...firstPhase }));
  if (!firstDelivered) {
    console.log(JSON.stringify({ phase: "first-failure-before-reload", ui: (await page.locator("body").innerText()).slice(-4500), fixtureServerLog: serverLog }));
    await page.reload({ waitUntil: "domcontentloaded", timeout: 120000 });
    await page.getByText("此前的历史回复。", { exact: true }).waitFor({ state: "visible" });
    assert.equal(await page.locator(".chat-transcript [data-chat-message-row]").filter({ hasText: prompt }).count(), 0, "the failed local transcript row is absent after a reload");
    assert.equal((await delivered()).length, 0, "the vanished row was never persisted");
    console.log(JSON.stringify({ phase: "reload-before-initialization-finishes", failedRowVisible: false, persistedUserEntries: 0 }));
    releaseSuggestions();
    assert.ok(await until(async () => {
      const response = await fetch(`${base}/api/agent/${id}`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ type: "get_commands" }), signal: AbortSignal.timeout(15000) });
      return response.ok;
    }, 30000), "the initialized runtime must become usable after auxiliary inference is released");
    await send();
  }
  assert.ok(await until(async () => (await delivered()).length === 1 && requests.some(item => !item.isSuggester), 30000), "a real main-model call and exactly one persisted input are required");
  await page.getByText(answer, { exact: true }).waitFor({ state: "visible" });
  if (firstDelivered) {
    assert.equal(requests[0].isSuggester, false, "startup must not run suggestion inference before the user prompt");
    assert.ok(await until(() => requests.some(item => item.isSuggester), 10000), "live turn suggestions remain enabled");
    assert.equal((await delivered()).length, 1, "a held live-turn suggestion cannot prevent input persistence");
    releaseSuggestions();
  }
  await page.reload({ waitUntil: "domcontentloaded", timeout: 120000 });
  await page.locator(".chat-transcript [data-chat-message-row]").filter({ hasText: prompt }).waitFor({ state: "visible" });
  await page.getByText(answer, { exact: true }).waitFor({ state: "visible" });
  assert.equal((await delivered()).length, 1);
  assert.equal(requests.filter(item => !item.isSuggester).length, 1, "refresh must not dispatch or duplicate a model run");
  console.log(JSON.stringify({ phase: "persisted-after-reload", persistedUserEntries: 1, mainRequests: 1, requiredWarmRetry: !firstDelivered }));
  assert.ok(firstDelivered, "the opened runtime did not reach durable admission; inspect the recorded preparation and request phases");

  const imagePrompt = "含图片的后续消息。";
  const input = page.locator(".chat-input-textarea");
  const sendButton = page.getByRole("button", { name: /^(发送|Send)$/ });
  assert.ok(await until(() => input.isEnabled(), 30000), "the first turn must settle before the next input");
  const image = fixtureImage();
  assert.ok(image.length > 64 * 1024 && image.length < 1024 * 1024, "the valid image must exercise a large uncompressed request");
  await page.locator('input[type="file"][accept="image/*"]').setInputFiles({ name: "fixture.png", mimeType: "image/png", buffer: image });
  await page.getByRole("button", { name: "Remove attached image" }).waitFor({ state: "visible" });
  await input.fill(imagePrompt);
  assert.ok(await until(() => sendButton.isEnabled(), 30000), "the image submission must become available");
  await sendButton.click();
  assert.ok(await until(async () => (await deliveredText(imagePrompt)).length === 1, 30000), "the image input must reach the original session once");
  const imageRequest = promptRequests.find(item => item.message === imagePrompt);
  assert.ok(imageRequest?.images?.[0]?.data.length > 64 * 1024, "the actual prompt payload must exceed the keepalive limit");
  assert.equal(promptRequests.filter(item => item.message === imagePrompt).length, 1);
  assert.ok((await deliveredText(imagePrompt))[0].message.content.some(block => block.type === "image"));
  await page.locator(".chat-transcript [data-chat-message-row]").filter({ hasText: imagePrompt }).waitFor({ state: "visible" });
  assert.ok(await until(() => input.isEnabled(), 30000), "the image turn must settle");

  const lostPrompt = "回包丢失时仍只执行一次。";
  let dropped = false;
  const pattern = `**/api/agent/${id}`;
  const loseResponse = async (route) => {
    const request = route.request();
    if (request.method() === "POST" && request.postDataJSON()?.type === "prompt" && request.postDataJSON()?.message === lostPrompt) {
      await route.fetch(); await route.abort("failed"); dropped = true;
    } else await route.continue();
  };
  await page.route(pattern, loseResponse);
  await input.fill(lostPrompt);
  assert.ok(await until(() => sendButton.isEnabled(), 30000), "the next submission must become available");
  await sendButton.click();
  assert.ok(await until(() => promptRequests.some(item => item.message === lostPrompt), 30000), "the lost-response prompt must be sent");
  assert.ok(await until(() => dropped, 30000), "the admitted response must be dropped");
  await page.unroute(pattern, loseResponse);
  await page.reload({ waitUntil: "domcontentloaded", timeout: 120000 });
  await page.locator(".chat-transcript [data-chat-message-row]").filter({ hasText: lostPrompt }).waitFor({ state: "visible" });
  assert.ok(await until(async () => (await page.locator(".chat-input-textarea").inputValue()) === "", 30000), "receipt reconciliation clears only the submitted draft");
  assert.equal((await deliveredText(lostPrompt)).length, 1);
  assert.equal(promptRequests.filter(item => item.message === lostPrompt).length, 1, "reload must not repeat an admitted message");
  assert.equal(await page.locator(".chat-transcript [data-chat-message-row]").filter({ hasText: lostPrompt }).count(), 1);
  console.log(JSON.stringify({ phase: "image-and-lost-response", imagePayloadBytes: imageRequest.images[0].data.length, persistedImageInputs: 1, persistedLostInputs: 1, lostPromptPosts: 1 }));

  const switchPrompt = "切换会话时原发送继续。", otherDraft = "另一会话正在编辑的草稿";
  let held = false, releaseHeld;
  const hold = new Promise(resolve => { releaseHeld = resolve; });
  const holdResponse = async (route) => {
    const request = route.request();
    if (request.method() === "POST" && request.postDataJSON()?.type === "prompt" && request.postDataJSON()?.message === switchPrompt) {
      const response = await route.fetch(); held = true; await hold;
      await route.fulfill({ response }).catch(() => {});
    } else await route.continue();
  };
  await page.route(pattern, holdResponse);
  await page.locator(".chat-input-textarea").fill(switchPrompt);
  assert.ok(await until(() => sendButton.isEnabled(), 30000));
  await sendButton.click();
  assert.ok(await until(() => held, 30000), "the original session must admit its prompt while the response is held");
  await page.getByText("另一会话标识", { exact: true }).first().click();
  await page.getByText("另一会话的历史回复。", { exact: true }).waitFor({ state: "visible" });
  await page.locator(".chat-input-textarea").fill(otherDraft);
  releaseHeld();
  await page.unroute(pattern, holdResponse);
  assert.ok(await until(async () => (await deliveredText(switchPrompt)).length === 1, 30000));
  assert.equal(await page.locator(".chat-input-textarea").inputValue(), otherDraft, "a late original response must not clear another session's draft");
  await page.getByText("此前的历史提问。", { exact: true }).first().click();
  await page.locator(".chat-transcript [data-chat-message-row]").filter({ hasText: switchPrompt }).waitFor({ state: "visible" });
  assert.equal(promptRequests.filter(item => item.message === switchPrompt).length, 1);
  assert.ok(await until(async () => (await page.locator(".chat-input-textarea").inputValue()) === "", 30000), "the original submitted draft must reconcile after returning");
  await page.getByText("另一会话标识", { exact: true }).first().click();
  await page.getByText("另一会话的历史回复。", { exact: true }).waitFor({ state: "visible" });
  assert.equal(await page.locator(".chat-input-textarea").inputValue(), otherDraft);
  console.log(JSON.stringify({ phase: "switch-session", originalPosts: 1, originalPersisted: 1, otherDraftPreserved: true }));

  const newPrompt = "新会话第一条持久消息。";
  let createdId;
  await page.goto(`${base}/?cwd=${encodeURIComponent(project)}`, { waitUntil: "domcontentloaded", timeout: 120000 });
  await page.waitForFunction(() => { const textarea = document.querySelector(".chat-input-textarea"); return textarea && !textarea.disabled; });
  const creationResponse = page.waitForResponse((response) => {
    const request = response.request();
    return request.method() === "POST"
      && new URL(response.url()).pathname === "/api/agent/new"
      && request.postDataJSON()?.type === "ensure_session";
  });
  await page.locator(".chat-input-textarea").fill(newPrompt);
  const created = await creationResponse;
  assert.equal(created.status(), 200);
  createdId = (await created.json()).sessionId;
  assert.ok(createdId, "typing in a new draft must prewarm one runtime");
  assert.ok(await until(() => sendButton.isEnabled(), 30000));
  await sendButton.click();
  assert.ok(await until(async () => (await page.locator(".chat-input-textarea").inputValue()) === "", 30000), "the submitted draft must leave the composer immediately");
  const newPath = `/api/agent/${createdId}`;
  assert.ok(await until(() => allPromptRequests.some(item => item.path === newPath && item.body.message === newPrompt), 60000), "the first prompt must reuse the prewarmed runtime");
  await page.locator(".chat-transcript [data-chat-message-row]").filter({ hasText: newPrompt }).waitFor({ state: "visible", timeout: 60000 });
  assert.equal(allPromptRequests.filter(item => item.path === newPath && item.body.message === newPrompt).length, 1);
  await page.reload({ waitUntil: "domcontentloaded", timeout: 120000 });
  await page.locator(".chat-transcript [data-chat-message-row]").filter({ hasText: newPrompt }).waitFor({ state: "visible" });
  assert.equal(await page.locator(".chat-transcript [data-chat-message-row]").filter({ hasText: newPrompt }).count(), 1);
  assert.equal(allPromptRequests.filter(item => item.path === newPath && item.body.message === newPrompt).length, 1);
  console.log(JSON.stringify({ phase: "new-session-prewarmed", promptPosts: 1, visibleAfterReload: 1 }));
} catch (error) {
  console.error(JSON.stringify({ commands, requests, ui: page && !page.isClosed() ? (await page.locator("body").innerText().catch(() => "unavailable")).slice(0, 2400) : "unavailable", fixtureServerLog: serverLog }));
  throw error;
} finally {
  releaseSuggestions();
  await browser?.close();
  if (server && server.exitCode === null) {
    server.kill("SIGTERM"); const timer = setTimeout(() => server.kill("SIGKILL"), 10000); timer.unref();
    try { await serverExited; } finally { clearTimeout(timer); }
  }
  if (provider) { provider.closeAllConnections(); await new Promise(resolve => provider.close(resolve)); }
  await rm(home, { recursive: true });
  console.log(JSON.stringify({ cleanedFixtureHome: home, readerExited: !server || server.exitCode !== null || server.signalCode !== null }));
}
