import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
const require = createRequire(import.meta.url);
const core = require("../bin/session-wait-core.cjs");
const identity = (deviceId, sessionId) => ({ deviceId, sessionId, sessionFile: `/synthetic/${deviceId}/${sessionId}.jsonl` });
function fixture(t) { const root = mkdtempSync(join(tmpdir(), "reader-session-wait-core-")); t.after(() => rmSync(root, { recursive: true, force: true })); return { root, channel: "test" }; }

test("persistent wait keeps completion conditions separate and restores from disk", (t) => {
  const { root, channel } = fixture(t); const owner = identity("dev", "owner"); const target = identity("dev", "worker");
  const wait = core.createWait(root, channel, { id: "wait-condition", owner, target, condition: "task_completed", taskId: "task-1" });
  const wrong = core.applyEvent(root, channel, { id: "turn", type: "turn_settled", identity: target, waitId: wait.id, taskId: "task-1" });
  assert.equal(wrong.ignored, true); assert.equal(core.getStatus(root, channel).waits[0].status, "waiting");
  const done = core.applyEvent(root, channel, { id: "task", type: "task_completed", identity: target, waitId: wait.id, taskId: "task-1", success: true, resultLocation: "/synthetic/result.json" });
  assert.equal(done.accepted, true); assert.equal(core.getStatus(root, channel).waits.length, 0);
  const duplicate = core.applyEvent(root, channel, { id: "task", type: "task_completed", identity: target, waitId: wait.id, taskId: "task-1", success: true, resultLocation: "/synthetic/result.json" });
  assert.equal(duplicate.duplicate, true);
  const restored = core.readState(root, channel); assert.equal(restored.waits["wait-condition"], undefined); assert.equal(restored.terminalWaits["wait-condition"].status, "completed"); assert.ok(restored.revision >= 3);
});

test("turn_settled observes the target lifecycle even with a logical task correlation", (t) => {
  const { root, channel } = fixture(t); const owner = identity("dev", "owner"); const target = identity("dev", "worker");
  const observed = core.createWait(root, channel, { id: "turn-observed", owner, target, condition: "turn_settled", taskId: "parent-task" });
  const settled = core.applyEvent(root, channel, { id: "target-run-settled", type: "turn_settled", identity: target, taskId: "target-run" });
  assert.equal(settled.accepted, true); assert.equal(core.readState(root, channel).terminalWaits[observed.id].status, "completed");

  const resultWait = core.createWait(root, channel, { id: "result-bound", owner, target, condition: "task_completed", taskId: "parent-task" });
  const wrongResult = core.applyEvent(root, channel, { id: "wrong-result-task", type: "task_completed", identity: target, waitId: resultWait.id, taskId: "other-task", success: true, resultLocation: "/synthetic/result.json" });
  assert.equal(wrongResult.ignored, true); assert.equal(core.readState(root, channel).waits[resultWait.id].status, "waiting");
});

test("continuation registration only accepts the resume_prior_work scope", (t) => {
  const { root, channel } = fixture(t); const owner = identity("dev", "owner"); const target = identity("dev", "worker");
  assert.throws(() => core.createWait(root, channel, {
    id: "invalid-continuation-scope", owner, target, condition: "turn_settled",
    continuation: { target: owner, message: "Continue approved work", authorizedScope: ["resume_prior_work", "read child history"] },
  }), /continuation authorizedScope must be exactly \["resume_prior_work"\]/);
});

test("exact wait progress updates only its ordinary wait and records generated event ids", (t) => {
  const { root, channel } = fixture(t); const target = identity("dev", "worker");
  const first = core.createWait(root, channel, { id: "progress-first", owner: identity("dev", "owner-1"), target, condition: "task_completed", taskId: "task-1" });
  const second = core.createWait(root, channel, { id: "progress-second", owner: identity("dev", "owner-2"), target, condition: "task_completed", taskId: "task-2" });
  const initial = core.applyEvent(root, channel, { type: "progress", waitId: first.id, identity: target, taskId: "task-1", progress: "25%" });
  assert.equal(initial.accepted, true);
  const stateAfterInitial = core.readState(root, channel);
  assert.equal(stateAfterInitial.waits[first.id].progress, "25%");
  assert.equal(stateAfterInitial.waits[first.id].lastEventId, initial.event.id);
  assert.equal(stateAfterInitial.waits[first.id].eventCursor, 1);
  assert.equal(stateAfterInitial.waits[second.id].progress, "");
  const next = core.applyEvent(root, channel, { id: "progress-second-event", type: "progress", waitId: first.id, identity: target, taskId: "task-1", summary: "halfway" });
  const state = core.readState(root, channel);
  assert.equal(state.waits[first.id].progress, "halfway");
  assert.equal(state.waits[first.id].lastEventId, "progress-second-event");
  assert.equal(state.waits[first.id].eventCursor, 2);
  assert.equal(state.waits[first.id].status, "waiting");
  assert.equal(state.waits[second.id].eventCursor, 0);
  assert.equal(Object.keys(state.outbox).length, 0);
  assert.equal(next.event.outcome, "progress_recorded");
});

test("two-round A to B to C loop invalidates old generation events and stops at acceptance", (t) => {
  const { root, channel } = fixture(t); const owner = identity("dev", "owner"); const A = identity("dev", "A"); const B = identity("dev", "B"); const C = identity("dev", "C");
  const created = core.createPlan(root, channel, { id: "loop", owner, maxRounds: 2, maxWakeups: 20, nodes: [
    { id: "A", role: "development", session: A, condition: "task_completed", taskId: "A-task", continuation: { message: "Continue authorized A development", target: A } },
    { id: "B", role: "testing", session: B, condition: "acceptance_passed", taskId: "B-task", continuation: { message: "Run authorized B tests", target: B } },
    { id: "C", role: "review", session: C, condition: "acceptance_passed", taskId: "C-task", continuation: { message: "Run authorized C review", target: C } },
  ] });
  let plan = created.plan; let wait = created.wait; const completed = [];
  for (const [node, actor, condition, resultLocation] of [["A", A, "task_completed", "/r1/a"], ["B", B, "acceptance_passed", "/r1/b"], ["C", C, "acceptance_passed", "/r1/c"], ["A", A, "task_completed", "/r2/a"], ["B", B, "acceptance_passed", "/r2/b"], ["C", C, "acceptance_passed", "/r2/c"]]) {
    if (plan.handoffStatus !== "accepted") { const pending = core.getStatus(root, channel).outbox.find((item) => item.planId === "loop" && item.status === "pending"); assert.ok(pending); core.claimOutbox(root, channel, pending.id, "processed"); plan = core.getStatus(root, channel).plans[0]; }
    const result = core.applyEvent(root, channel, { id: `${node}-${resultLocation}`, type: condition, identity: actor, planId: "loop", waitId: wait.id, taskId: `${node}-task`, generation: plan.generation, round: plan.round, success: true, resultLocation, ...(condition === "acceptance_passed" ? { acceptance: { criterion: "fixture", digest: "fixture-digest" } } : {}), result: { success: true, resultLocation } });
    assert.equal(result.accepted, true); completed.push(node); const status = core.getStatus(root, channel); plan = status.plans[0]; wait = status.waits.find((candidate) => candidate.id === plan.waitId); if (!wait && plan.status === "completed") break;
  }
  assert.deepEqual(completed, ["A", "B", "C", "A", "B", "C"]);
  assert.equal(plan.status, "completed"); assert.equal(plan.round, 2); assert.ok(plan.history.some((entry) => entry.type === "advanced" && entry.round === 2));
  const stale = core.applyEvent(root, channel, { id: "old-round", type: "acceptance_passed", acceptance: { criterion: "fixture", digest: "fixture-digest" }, identity: C, planId: "loop", waitId: created.wait.id, generation: 1, round: 1, success: true, resultLocation: "/old" });
  assert.equal(stale.ignored, true);
});

test("pause, cancel and late results never revive a wait", (t) => {
  const { root, channel } = fixture(t); const owner = identity("dev", "owner"); const target = identity("dev", "worker");
  const wait = core.createWait(root, channel, { id: "controlled", owner, target, condition: "acceptance_passed" });
  assert.equal(core.transitionWait(root, channel, wait.id, "pause").status, "paused");
  assert.equal(core.transitionWait(root, channel, wait.id, "resume").status, "waiting");
  assert.equal(core.transitionWait(root, channel, wait.id, "cancel").status, "cancelled");
  const late = core.applyEvent(root, channel, { id: "late", type: "acceptance_passed", acceptance: { criterion: "fixture", digest: "fixture-digest" }, identity: target, waitId: wait.id, success: true, resultLocation: "/late" });
  assert.equal(late.ignored, true); assert.equal(late.reason, "wait_cancelled"); assert.equal(core.getStatus(root, channel).waits.length, 0); assert.equal(core.readState(root, channel).terminalWaits[wait.id].status, "cancelled");
});

test("session-wait direct writer rejects a physical legacy lock through a root alias", (t) => {
  const { root, channel } = fixture(t);
  const physical = join(root, "physical");
  const alias = join(root, "alias");
  mkdirSync(physical);
  symlinkSync(physical, alias);
  const lock = join(physical, `${channel}.json.lock`);
  mkdirSync(lock);
  writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: process.pid }));

  assert.throws(() => core.withTransaction(alias, channel, () => {}), /state lock conflict/);
  assert.equal(readFileSync(join(lock, "owner.json"), "utf8"), JSON.stringify({ pid: process.pid }));
});

test("no-progress budget pauses and corrupt state/lock conflicts fail closed", (t) => {
  const { root, channel } = fixture(t); const owner = identity("dev", "owner"); const target = identity("dev", "worker");
  const plan = core.createPlan(root, channel, { id: "budget", owner, maxRounds: 1, maxNoProgress: 1, nodes: [{ id: "A", session: target, condition: "acceptance_passed", continuation: { message: "Run authorized budget step", target } }] });
  const first = core.applyEvent(root, channel, { id: "p1", type: "progress", identity: target, planId: plan.plan.id, waitId: plan.wait.id, generation: 1, round: 1, progress: "same" });
  assert.equal(first.accepted, true);
  assert.equal(core.readState(root, channel).waits[plan.wait.id].lastEventId, "p1");
  const paused = core.applyEvent(root, channel, { id: "p2", type: "progress", identity: target, planId: plan.plan.id, waitId: plan.wait.id, generation: 1, round: 1, progress: "same" });
  assert.equal(paused.accepted, true); assert.equal(core.getStatus(root, channel).plans[0].status, "paused");
  assert.equal(core.readState(root, channel).waits[plan.wait.id].progress, "same");
  const statePath = core.stateFile(root, channel); writeFileSync(statePath, "{\"schema\":999,\"channel\":\"test\"}"); assert.throws(() => core.readState(root, channel), /unknown/);
  writeFileSync(statePath, JSON.stringify({ ...core.initialState?.(channel) }));
});

test("schema:1 legacy ledgers initialize missing maps but reject corrupt terminal maps without rewriting", (t) => {
  const { root, channel } = fixture(t);
  const statePath = core.stateFile(root, channel);
  core.createWait(root, channel, { id: "keep-wait", owner: identity("dev", "owner"), target: identity("dev", "worker"), condition: "task_completed" });
  const baseline = core.readState(root, channel);
  baseline.plans.keepPlan = { id: "keepPlan" };
  baseline.outbox.keepOutbox = { id: "keepOutbox" };
  baseline.terminalWaits.keepTerminalWait = { id: "keepTerminalWait" };
  baseline.schedules.keepSchedule = { id: "keepSchedule" };
  baseline.terminalSchedules.keepTerminalSchedule = { id: "keepTerminalSchedule" };

  const legacy = structuredClone(baseline);
  delete legacy.terminalWaits;
  delete legacy.schedules;
  delete legacy.terminalSchedules;
  core.atomicWriteJson(statePath, legacy);
  const legacyBytes = readFileSync(statePath, "utf8");
  const restoredLegacy = core.readState(root, channel);
  assert.deepEqual(restoredLegacy.terminalWaits, {});
  assert.deepEqual(restoredLegacy.schedules, {});
  assert.deepEqual(restoredLegacy.terminalSchedules, {});
  assert.equal(readFileSync(statePath, "utf8"), legacyBytes);

  for (const [field, corruptValue] of [["terminalWaits", "CORRUPT"], ["schedules", []], ["terminalSchedules", null]]) {
    const corrupt = structuredClone(baseline);
    corrupt[field] = corruptValue;
    core.atomicWriteJson(statePath, corrupt);
    const corruptBytes = readFileSync(statePath, "utf8");
    assert.throws(() => core.readState(root, channel), new RegExp(`state is corrupt and was not reset: state\\.${field} is corrupt`));
    assert.equal(readFileSync(statePath, "utf8"), corruptBytes);
    const persisted = JSON.parse(corruptBytes);
    assert.deepEqual(persisted.waits, corrupt.waits);
    assert.deepEqual(persisted.plans, corrupt.plans);
    assert.deepEqual(persisted.outbox, corrupt.outbox);
  }
});
