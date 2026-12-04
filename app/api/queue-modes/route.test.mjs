import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { link, mkdir, mkdtemp, readFile, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { acquireSettingsLease } from "../../../bin/reader-settings-lease.cjs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Agent } from "@earendil-works/pi-agent-core";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const root = await mkdtemp(path.join(os.tmpdir(), "reader-queue-modes-"));
const agentDir = path.join(root, "agent");
const cwd = path.join(root, "project");
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousStateRoot = process.env.PI_WEB_QUEUE_MODES_STATE_ROOT;
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_WEB_QUEUE_MODES_STATE_ROOT = path.join(root, "state");
await mkdir(agentDir);
await mkdir(cwd);
test.after(async () => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  if (previousStateRoot === undefined) delete process.env.PI_WEB_QUEUE_MODES_STATE_ROOT;
  else process.env.PI_WEB_QUEUE_MODES_STATE_ROOT = previousStateRoot;
  await rm(root, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const { GET, POST, PUT } = await jiti.import("./route.ts");
const { ReaderQueueIdentity } = await jiti.import("../../../lib/reader-queue-identity.ts");
const { acquireQueueModesState } = await jiti.import("../../../lib/queue-modes-state.ts");
const settingsPath = path.join(agentDir, "settings.json");
const defaults = { steeringMode: "one-at-a-time", followUpMode: "one-at-a-time" };
const request = (method, body, headers = { host: "localhost", "Content-Type": "application/json" }) => new Request("http://localhost/api/queue-modes", {
  method, headers, ...(method === "PUT" ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
});
const reserve = () => POST(request("POST"));
const put = async (body) => {
  const reservation = await reserve();
  assert.equal(reservation.status, 200);
  const { operationId } = await reservation.json();
  return PUT(request("PUT", { ...body, operationId }));
};
const get = () => GET(request("GET"));

async function waitForQueueStateLock() {
  for (let attempt = 0; attempt < 100; attempt++) {
    try { acquireQueueModesState().release(); }
    catch (error) { if (error.code === "ELOCKED") return; throw error; }
    await delay(5);
  }
  assert.fail("the request did not take the queue-state lock");
}

function withSessions(t, wrappers) {
  const previous = globalThis.__piSessions;
  globalThis.__piSessions = new Map(wrappers.map((wrapper, index) => [`session-${index}`, wrapper]));
  t.after(() => { globalThis.__piSessions = previous; });
}
function liveSession(directory, alive = true) {
  const settingsManager = SettingsManager.create(directory, agentDir);
  const agent = new Agent({ steeringMode: settingsManager.getSteeringMode(), followUpMode: settingsManager.getFollowUpMode() });
  return { cwd: directory, agentDir, isAlive: () => alive, inner: { settingsManager, agent } };
}

test("persists each mode without clobbering unrelated settings and migrates legacy steering", async (t) => {
  withSessions(t, []);
  await rm(settingsPath, { force: true });
  assert.deepEqual(await (await get()).json(), { ...defaults, pending: false });
  assert.deepEqual(await (await put({ steeringMode: "one-at-a-time" })).json(), { ...defaults, failed: 0 });
  await assert.rejects(readFile(settingsPath, "utf8"), { code: "ENOENT" });
  await writeFile(settingsPath, JSON.stringify({ unrelated: "keep", queueMode: "all" }));
  assert.deepEqual(await (await get()).json(), { ...defaults, steeringMode: "all", pending: false });
  await put({ followUpMode: "all" });
  assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), { unrelated: "keep", queueMode: "all", followUpMode: "all" });
  await put({ steeringMode: "one-at-a-time" });
  assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), { unrelated: "keep", followUpMode: "all" });
  assert.equal((await put({ steeringMode: "all" })).status, 200);
  assert.equal((await put({ followUpMode: "one-at-a-time" })).status, 200);
  assert.deepEqual(await (await get()).json(), { steeringMode: "all", followUpMode: "one-at-a-time", pending: false });
});

test("live modes respect project overrides, queue identity, closing sessions and partial failures", async (t) => {
  await writeFile(settingsPath, "{}");
  const pinned = path.join(root, "pinned");
  await mkdir(path.join(pinned, ".pi"), { recursive: true });
  await writeFile(path.join(pinned, ".pi", "settings.json"), JSON.stringify({ steeringMode: "one-at-a-time", followUpMode: "one-at-a-time" }));
  const open = liveSession(cwd);
  const project = liveSession(pinned);
  const closing = liveSession(cwd, false);
  const failed = { isAlive: () => true, inner: { settingsManager: { isProjectTrusted: () => { throw new Error("fixture"); } } } };
  withSessions(t, [open, project, closing, failed]);
  const tracker = new ReaderQueueIdentity(open.inner.agent, "fixture", () => {});
  t.after(() => tracker.dispose());
  const message = (text) => ({ role: "user", timestamp: 1, content: [{ type: "text", text }] });
  open.inner.agent.steer(message("first")); open.inner.agent.steer(message("second"));
  const before = tracker.snapshot();
  open.inner.settingsManager.applyOverrides({ theme: "reader-runtime-override", followUpMode: "all" });
  open.inner.agent.followUpMode = "all";
  await put({ steeringMode: "all" });
  assert.equal(open.inner.settingsManager.getFollowUpMode(), "all", "steering saves leave the in-memory follow-up mode untouched");
  assert.equal(open.inner.agent.followUpMode, "all");
  open.inner.settingsManager.applyOverrides({ steeringMode: "one-at-a-time" });
  open.inner.agent.steeringMode = "one-at-a-time";
  await put({ followUpMode: "all" });
  assert.equal(open.inner.settingsManager.getSteeringMode(), "one-at-a-time", "follow-up saves leave the in-memory steering mode untouched");
  assert.equal(open.inner.agent.steeringMode, "one-at-a-time");
  const result = await (await put({ steeringMode: "all", followUpMode: "all" })).json();
  assert.deepEqual(result, { steeringMode: "all", followUpMode: "all", failed: 1 });
  assert.equal(open.inner.agent.steeringMode, "all"); assert.equal(open.inner.agent.followUpMode, "all");
  assert.equal(open.inner.settingsManager.getSettings().theme, "reader-runtime-override", "unrelated runtime overrides are retained");
  assert.equal(project.inner.agent.steeringMode, "one-at-a-time"); assert.equal(project.inner.agent.followUpMode, "one-at-a-time");
  assert.equal(closing.inner.agent.steeringMode, "one-at-a-time");
  assert.equal(open.inner.agent.steeringQueue.drain().length, 2);
  assert.deepEqual(tracker.snapshot().steering, []);
  assert.equal(before.steering.length, 2);
});

test("a delayed PUT cannot follow a readback that declared its reservation expired", async (t) => {
  withSessions(t, []);
  await writeFile(settingsPath, "{}");
  const originalNow = Date.now;
  try {
    let now = originalNow();
    Date.now = () => now;
    const { operationId } = await (await reserve()).json();
    assert.equal((await (await get()).json()).pending, true);
    assert.equal((await reserve()).status, 409, "another client cannot overtake a reservation");
    now += 15_001;
    assert.equal((await (await get()).json()).pending, false);
    assert.equal((await PUT(request("PUT", { operationId, steeringMode: "all" }))).status, 409);
    assert.equal(JSON.parse(await readFile(settingsPath, "utf8")).steeringMode, undefined);
  } finally { Date.now = originalNow; }
});

test("readback reports pending while an accepted PUT is still running", async (t) => {
  withSessions(t, []);
  await writeFile(settingsPath, "{}");
  const { operationId } = await (await reserve()).json();
  const { release } = acquireSettingsLease(settingsPath);
  const write = PUT(request("PUT", { operationId, steeringMode: "all" }));
  try {
    await waitForQueueStateLock();
    assert.equal((await (await get()).json()).pending, true);
  } finally { release(); }
  assert.equal((await write).status, 200);
  const result = await (await get()).json();
  assert.equal(result.pending, false); assert.equal(result.steeringMode, "all");
});

test("readback holds the queue-state lock until its settings snapshot completes", async (t) => {
  withSessions(t, []);
  await writeFile(settingsPath, "{}");
  const { release } = acquireSettingsLease(settingsPath);
  const read = get();
  try {
    await waitForQueueStateLock();
    assert.equal((await reserve()).status, 409, "a reservation cannot overtake an in-flight read");
    assert.equal((await (await get()).json()).pending, true);
  } finally { release(); }
  assert.deepEqual(await (await read).json(), { ...defaults, pending: false });
  assert.equal((await put({ steeringMode: "all" })).status, 200);
  assert.deepEqual(await (await get()).json(), { ...defaults, steeringMode: "all", pending: false });
});

test("separate Reader processes share reservations and cannot overtake an unknown write", async (t) => {
  withSessions(t, []);
  await writeFile(settingsPath, "{}");
  const { operationId } = await (await reserve()).json();
  const childScript = `
    import { createJiti } from "jiti";
    const jiti = createJiti(process.cwd() + "/child.mjs", { alias: { "@": process.cwd() }, interopDefault: true });
    const route = await jiti.import("./app/api/queue-modes/route.ts");
    const request = (method) => new Request("http://localhost/api/queue-modes", { method, headers: { host: "localhost", "Content-Type": "application/json" } });
    const get = await route.GET(request("GET"));
    const post = await route.POST(request("POST"));
    console.log(JSON.stringify({ pending: (await get.json()).pending, status: post.status }));
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", childScript], { cwd: process.cwd(), env: process.env });
  assert.deepEqual(JSON.parse(stdout), { pending: true, status: 409 });
  assert.equal((await PUT(request("PUT", { operationId, steeringMode: "all" }))).status, 200);
  assert.equal((await (await get()).json()).steeringMode, "all");
});

test("settings-file symlink aliases share one cross-process reservation", async (t) => {
  withSessions(t, []);
  await writeFile(settingsPath, "{}");
  const physical = path.join(root, "shared-settings.json");
  const otherAgent = path.join(root, "other-agent");
  await mkdir(otherAgent);
  await rename(settingsPath, physical);
  await symlink(physical, settingsPath);
  await symlink(physical, path.join(otherAgent, "settings.json"));
  try {
    const { operationId } = await (await reserve()).json();
    const script = `
      import { createJiti } from "jiti";
      const jiti = createJiti(process.cwd() + "/child.mjs", { alias: { "@": process.cwd() }, interopDefault: true });
      const route = await jiti.import("./app/api/queue-modes/route.ts");
      const request = (method) => new Request("http://localhost/api/queue-modes", { method, headers: { host: "localhost", "Content-Type": "application/json" } });
      const get = await route.GET(request("GET"));
      const post = await route.POST(request("POST"));
      console.log(JSON.stringify({ pending: (await get.json()).pending, status: post.status }));
    `;
    const env = { ...process.env, PI_CODING_AGENT_DIR: otherAgent };
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { cwd: process.cwd(), env });
    assert.deepEqual(JSON.parse(stdout), { pending: true, status: 409 });
    assert.equal((await PUT(request("PUT", { operationId, steeringMode: "all" }))).status, 200);
  } finally {
    await unlink(settingsPath);
    await rename(physical, settingsPath);
  }
});

test("queue PUT and another settings writer serialize across symlink aliases", async (t) => {
  withSessions(t, []);
  await writeFile(settingsPath, "{}");
  const physical = path.join(root, "concurrent-settings.json");
  const otherAlias = path.join(root, "settings-alias.json");
  await rename(settingsPath, physical);
  await symlink(physical, settingsPath);
  await symlink(physical, otherAlias);
  const script = `
    import { createJiti } from "jiti";
    const jiti = createJiti(process.cwd() + "/child.mjs", { alias: { "@": process.cwd() }, interopDefault: true });
    const { updateGlobalSettings } = await jiti.import("./lib/global-settings-file.ts");
    await updateGlobalSettings(${JSON.stringify(otherAlias)}, async settings => {
      console.log("locked");
      await new Promise(resolve => process.stdin.once("data", resolve));
      settings.external = "preserved";
    });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { cwd: process.cwd(), env: process.env, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = ""; child.stderr.on("data", chunk => { stderr += chunk; });
  const exited = new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", code => code === 0 ? resolve() : reject(new Error(`child exit ${code}: ${stderr}`))); });
  try {
    await new Promise((resolve, reject) => {
      child.stdout.once("data", resolve);
      child.once("error", reject);
      child.once("exit", code => reject(new Error(`child exited before lock: ${code}`)));
    });
    const { operationId } = await (await reserve()).json();
    let settled = false;
    const write = PUT(request("PUT", { operationId, steeringMode: "all" })).then(response => { settled = true; return response; });
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(settled, false, "the queue writer must wait for the physical settings lock");
    child.stdin.end("continue");
    await exited;
    assert.equal((await write).status, 200);
    assert.deepEqual(JSON.parse(await readFile(physical, "utf8")), { external: "preserved", steeringMode: "all" });
  } finally {
    child.stdin.end();
    if (child.exitCode === null) await exited;
    await unlink(settingsPath);
    await rename(physical, settingsPath);
  }
});

test("retargeting a settings symlink while a write waits does not modify either target", async (t) => {
  withSessions(t, []);
  await writeFile(settingsPath, "{}");
  const first = path.join(root, "settings-first.json");
  const second = path.join(root, "settings-second.json");
  await rename(settingsPath, first);
  await writeFile(second, "{}");
  await symlink(first, settingsPath);
  try {
    const { operationId } = await (await reserve()).json();
    const { release } = acquireSettingsLease(settingsPath);
    const write = PUT(request("PUT", { operationId, steeringMode: "all" }));
    try {
      await waitForQueueStateLock();
      await unlink(settingsPath);
      await symlink(second, settingsPath);
    } finally { release(); }
    assert.equal((await write).status, 500);
    assert.deepEqual(JSON.parse(await readFile(first, "utf8")), {});
    assert.deepEqual(JSON.parse(await readFile(second, "utf8")), {});
  } finally {
    await unlink(settingsPath);
    await rename(first, settingsPath);
  }
});

test("dangling settings-file symlinks fail closed without replacing the link", async (t) => {
  withSessions(t, []);
  await rm(settingsPath, { force: true });
  const missing = path.join(root, "missing-settings.json");
  await symlink(missing, settingsPath);
  try {
    assert.equal((await get()).status, 500);
    assert.equal((await reserve()).status, 500);
    await assert.rejects(readFile(settingsPath, "utf8"), { code: "ENOENT" });
  } finally { await unlink(settingsPath); }
});

test("hard-linked settings fail closed rather than splitting aliases", async (t) => {
  withSessions(t, []);
  await writeFile(settingsPath, "{}");
  const alias = path.join(root, "hard-linked-settings.json");
  await link(settingsPath, alias);
  try {
    assert.equal((await get()).status, 500);
    assert.equal((await reserve()).status, 500);
    assert.deepEqual(JSON.parse(await readFile(alias, "utf8")), {});
  } finally { await unlink(alias); }
});

test("a dead writer releases its kernel lock and an old token cannot write", async (t) => {
  withSessions(t, []);
  await writeFile(settingsPath, "{}");
  const { operationId } = await (await reserve()).json();
  const childScript = `
    import { createJiti } from "jiti";
    const jiti = createJiti(process.cwd() + "/child.mjs", { alias: { "@": process.cwd() }, interopDefault: true });
    const { acquireQueueModesState } = await jiti.import("./lib/queue-modes-state.ts");
    const state = acquireQueueModesState();
    state.write({ state: "running", id: ${JSON.stringify(operationId)} });
    process.exit(0);
  `;
  await promisify(execFile)(process.execPath, ["--input-type=module", "-e", childScript], { cwd: process.cwd(), env: process.env });
  assert.equal((await (await get()).json()).pending, false);
  assert.equal((await PUT(request("PUT", { operationId, steeringMode: "all" }))).status, 409);
  assert.equal(JSON.parse(await readFile(settingsPath, "utf8")).steeringMode, undefined);
});

test("rejects untrusted, malformed and invalid changes without writing", async (t) => {
  withSessions(t, []);
  await writeFile(settingsPath, JSON.stringify({ unrelated: "keep" }));
  assert.equal((await put({})).status, 400);
  assert.equal((await put({ steeringMode: "all", followUpMode: "invalid" })).status, 400);
  assert.equal((await PUT(request("PUT", "{"))).status, 400);
  assert.equal((await PUT(request("PUT", { steeringMode: "all" }, { host: "localhost", "Content-Type": "text/plain" }))).status, 415);
  assert.equal((await PUT(request("PUT", { steeringMode: "all" }, { host: "localhost", origin: "https://evil.example", "Content-Type": "application/json" }))).status, 403);
  assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), { unrelated: "keep" });
});
