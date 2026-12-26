import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtemp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const root = await mkdtemp(join(tmpdir(), "pi-subagent-activity-"));
const asyncRoot = join(root, "async-subagent-runs");
await mkdir(asyncRoot, { recursive: true });
process.env.PI_SUBAGENTS_TEMP_ROOT = root;
const activity = await import("./subagent-activity.ts");

async function writeStatus(runId, status) {
  const directory = join(asyncRoot, runId);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "status.json"), `${JSON.stringify(status)}\n`);
}

async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for subagent activity change");
}

function session(id) {
  return { id, path: `/tmp/${id}.jsonl` };
}

test.after(async () => {
  delete process.env.PI_SUBAGENTS_TEMP_ROOT;
  await rm(root, { recursive: true, force: true });
});

test("projects a live async child onto its parent session", async () => {
  const parent = session("parent-running");
  await writeStatus("run-running", {
    runId: "run-running",
    sessionId: parent.path,
    state: "running",
    activityState: "active_long_running",
    currentTool: "bash",
  });

  assert.deepEqual(activity.getSubagentActivityForSessions([parent]).get(parent.id), {
    active: true,
  });
});

test("projects a detached runner's live state onto its child transcript", async () => {
  const parent = session("parent-with-child");
  const child = session("child-running");
  await writeStatus("run-child-running", {
    runId: "run-child-running",
    sessionId: parent.path,
    state: "running",
    steps: [{ sessionFile: child.path, status: "running" }],
  });

  const activities = activity.getSubagentActivityForSessions([parent, child]);
  assert.deepEqual(activities.get(parent.id), { active: true });
  assert.deepEqual(activities.get(child.id), { active: true });
  assert.deepEqual(activity.getSessionBackgroundRunIds(child), ["run-child-running"]);
});

test("an observed process terminal overrides a stale running artifact", async () => {
  const parent = session("parent-stale-running");
  await writeStatus("run-stale-running", {
    sessionId: parent.path, state: "running", pid: process.pid,
    processTerminal: { state: "observed" }, steps: [{ status: "running" }],
  });
  assert.notEqual(activity.getSubagentActivityForSessions([parent]).get(parent.id)?.active, true);
});

test("keeps supervisor attention as internal activity", async () => {
  const parent = session("parent-attention");
  await writeStatus("run-attention", {
    runId: "run-attention",
    sessionId: parent.path,
    state: "running",
    activityState: "needs_attention",
    currentTool: "contact_supervisor",
  });

  assert.deepEqual(activity.getSubagentActivityForSessions([parent]).get(parent.id), {
    active: true,
  });
});

test("keeps paused supervisor attention as internal activity", async () => {
  const parent = session("parent-paused-attention");
  await writeStatus("run-paused-attention", {
    runId: "run-paused-attention",
    sessionId: parent.path,
    state: "paused",
    activityState: "needs_attention",
    currentTool: "contact_supervisor",
  });

  assert.deepEqual(activity.getSubagentActivityForSessions([parent]).get(parent.id), {
    active: true,
  });
});

test("ignores terminal and foreign async runs", async () => {
  const parent = session("parent-terminal");
  await writeStatus("run-terminal", {
    runId: "run-terminal",
    sessionId: parent.path,
    state: "complete",
  });
  await writeStatus("run-foreign", {
    runId: "run-foreign",
    sessionId: "/tmp/another-session.jsonl",
    state: "running",
  });

  assert.equal(activity.getSubagentActivityForSessions([parent]).has(parent.id), false);
});

test("projects an observed terminal completion without reviving activity", async () => {
  const parent = session("parent-completed");
  await writeStatus("run-completed", {
    runId: "run-completed",
    sessionId: parent.path,
    state: "complete",
    startedAt: 100,
    endedAt: 200,
    processTerminal: { state: "observed" },
  });
  assert.deepEqual(activity.getSubagentActivityForSessions([parent]).get(parent.id), {
    active: false,
    terminalState: "completed",
    terminalAt: 200,
  });
});
test("terminal workflow state overrides stale live steps", async () => {
  const parent = session("parent-failed-with-stale-step");
  await writeStatus("run-failed-with-stale-step", {
    runId: "run-failed-with-stale-step",
    sessionId: parent.path,
    state: "failed",
    pid: process.pid,
    steps: [{ status: "running" }],
    workflowChildren: {
      version: 1,
      workflowState: "failed",
      inventoryComplete: true,
      children: [{ childId: "child", state: "failed" }],
    },
  });

  assert.equal(activity.getSubagentActivityForSessions([parent]).has(parent.id), false);
});

test("status observations recheck process liveness and never retain a replaced, malformed or removed run", async (t) => {
  const parent = session("observed-parent");
  const run = "observed-run";
  const file = join(asyncRoot, run, "status.json");
  let alive = true;
  const kill = process.kill;
  t.mock.method(process, "kill", (pid, signal) => {
    if (pid !== 424242 || signal !== 0) return kill(pid, signal);
    if (!alive) throw Object.assign(new Error("process exited"), { code: "ESRCH" });
    return true;
  });
  const observe = () => activity.getSubagentActivityForSessions([parent], activity.readSubagentActivitySnapshot()).get(parent.id);
  const running = { sessionId: parent.id, state: "running", pid: 424242 };
  await writeStatus(run, running);
  assert.equal(observe()?.active, true);
  alive = false;
  assert.equal(observe(), undefined, "an unchanged file is not proof that the process is alive");
  alive = true;
  await writeFile(file + ".next", JSON.stringify({ ...running, state: "stopped", processTerminal: { state: "observed" } }));
  await rename(file + ".next", file);
  assert.deepEqual(observe(), { active: false, terminalState: "stopped" });
  await writeFile(file, "invalid JSON");
  assert.equal(observe(), undefined);
  await writeStatus(run, running);
  assert.equal(observe()?.active, true);
  await rm(file);
  assert.equal(observe(), undefined);
});

test("a continually replaced status file cannot certify an idle runtime", async () => {
  const parent = session("race-parent");
  const file = join(asyncRoot, "race-run", "status.json");
  const running = { sessionId: parent.id, state: "running" };
  await writeStatus("race-run", running);
  const swap = [file + ".first", file + ".second"];
  await Promise.all(swap.map(path => writeFile(path, JSON.stringify(running))));
  const read = fs.readFileSync;
  const replacements = [...swap];
  fs.readFileSync = (fd, ...args) => {
    const result = read(fd, ...args);
    if (typeof fd === "number" && replacements.length && fs.fstatSync(fd).ino === fs.statSync(file).ino) {
      fs.renameSync(replacements.shift(), file);
    }
    return result;
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => activity.readSubagentActivitySnapshot(), { code: "EAGAIN" });
    assert.equal(replacements.length, 0);
    const snapshot = activity.readSubagentActivitySnapshot();
    assert.deepEqual(activity.getSessionBackgroundRunIds(parent, snapshot), ["race-run"]);
  } finally {
    fs.readFileSync = read;
    syncBuiltinESMExports();
    await rm(file);
  }
});

test("notifies the parent when an external subagent starts and settles", async () => {
  const parent = session("parent-activity-watch");
  const changes = [];
  const unsubscribe = activity.subscribeSubagentActivityChanges((change) => changes.push(change));
  try {
    await writeStatus("run-activity-watch", {
      runId: "run-activity-watch",
      sessionId: "/tmp/2026-12-12_01_parent-activity-watch.jsonl",
      state: "running",
    });
    await waitFor(() => changes.some(change => change.sessionId === parent.id));

    await writeStatus("run-activity-watch", {
      runId: "run-activity-watch",
      sessionId: parent.path,
      state: "complete",
      endedAt: Date.now(),
      processTerminal: { state: "observed" },
    });
    await waitFor(() => changes.filter(change => change.sessionId === parent.id).length >= 2);
  } finally {
    unsubscribe();
  }
  assert.ok(changes.every(change => change.sessionId === parent.id));
});
