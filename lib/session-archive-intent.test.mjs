import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const store = await jiti.import("./session-archive-intent.ts");
const recovery = await jiti.import("./session-archive-recovery.ts");
const modulePath = fileURLToPath(new URL("./session-archive-intent.ts", import.meta.url));
const identity = (overrides = {}) => ({ operationId: "archive-operation-1", deviceId: "device-a", sessionId: "session-a", initialRuntimes: [], ...overrides });
const manifest = {
  sourcePath: "/active/session-a.jsonl", targetPath: "/archive/session-a.jsonl",
  members: [{ id: "session-a", sourcePath: "/active/session-a.jsonl", targetPath: "/archive/session-a.jsonl", sourceSha256: "a".repeat(64), targetSha256: "b".repeat(64) }],
  trees: [],
};

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "reader-archive-intent-"));
  const previous = process.env.PI_WEB_CONTROL_RECEIPT_ROOT;
  process.env.PI_WEB_CONTROL_RECEIPT_ROOT = join(root, "receipts");
  t.after(() => {
    if (previous === undefined) delete process.env.PI_WEB_CONTROL_RECEIPT_ROOT;
    else process.env.PI_WEB_CONTROL_RECEIPT_ROOT = previous;
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test("read-only lookup never creates a receipt store", (t) => {
  const root = fixture(t);
  assert.deepEqual(store.listSessionMoveIntents("device-a"), []);
  assert.equal(store.readArchiveIntent("archive-operation-1", "device-a"), null);
  assert.equal(existsSync(join(root, "receipts")), false);
});

test("admission is durable, device bound and deduplicated by operation and session", async (t) => {
  fixture(t);
  const first = await store.reserveArchiveIntent(identity());
  assert.equal(first.created, true);
  assert.equal(first.intent.phase, "waiting");
  assert.equal(first.intent.revision, 1);
  assert.equal(store.archiveIntentOwnerStatus(first.intent), "current");
  assert.equal(store.archiveIntentOwnerStatus({ ...first.intent, owner: { ...first.intent.owner, instanceId: "another-instance" } }), "alive");
  assert.deepEqual(await store.reserveArchiveIntent(identity()), { intent: first.intent, created: false });
  assert.deepEqual(await store.reserveArchiveIntent(identity({ operationId: "archive-operation-2" })), { intent: first.intent, created: false });
  await assert.rejects(store.reserveArchiveIntent(identity({ sessionId: "other-session" })), /belongs to another session/);
  assert.equal(store.readArchiveIntent(first.intent.operationId, "other-device"), null);
  assert.deepEqual(store.listSessionMoveIntents("device-a"), [first.intent]);
});

test("the move catalogue includes archive and delete intents", async (t) => {
  fixture(t);
  const archived = await store.reserveArchiveIntent(identity());
  const deleted = await store.reserveArchiveIntent(identity({ operationId: "delete-operation-1", sessionId: "session-b", destination: "delete" }));
  const entries = store.listSessionMoveIntents("device-a");
  assert.deepEqual(entries.map((intent) => store.projectSessionMoveIntent(intent).operation).sort(), ["archive", "delete"]);
  assert.deepEqual(new Set(entries.map((intent) => intent.operationId)), new Set([archived.intent.operationId, deleted.intent.operationId]));
});

test("cancellation is compare-and-swap and does not permit a moving bundle to be forgotten", async (t) => {
  fixture(t);
  const { intent } = await store.reserveArchiveIntent(identity());
  const cancelled = await store.transitionArchiveIntent({ deviceId: intent.deviceId, operationId: intent.operationId, expectedRevision: 1, phase: "cancelled" });
  assert.equal(cancelled.phase, "cancelled");
  assert.equal(await store.transitionArchiveIntent({ deviceId: intent.deviceId, operationId: intent.operationId, expectedRevision: 1, phase: "moving", manifest }), null);
  assert.deepEqual(store.listSessionMoveIntents("device-a"), []);
  assert.equal(store.readArchiveIntent(intent.operationId, intent.deviceId).phase, "cancelled");
  const next = await store.reserveArchiveIntent(identity({ operationId: "archive-operation-2" }));
  assert.equal(next.created, true);
  const moving = await store.transitionArchiveIntent({ deviceId: next.intent.deviceId, operationId: next.intent.operationId, expectedRevision: 1, phase: "moving", manifest });
  await assert.rejects(store.transitionArchiveIntent({ deviceId: moving.deviceId, operationId: moving.operationId, expectedRevision: moving.revision, phase: "cancelled" }), /Invalid archive phase transition/);
});

test("the immutable bundle manifest and verification phase precede a completed receipt", async (t) => {
  fixture(t);
  const { intent } = await store.reserveArchiveIntent(identity());
  const transition = (current, phase, extra = {}) => store.transitionArchiveIntent({ deviceId: current.deviceId, operationId: current.operationId, expectedRevision: current.revision, phase, ...extra });
  await assert.rejects(transition(intent, "completed"), /Invalid archive phase transition/);
  await assert.rejects(transition(intent, "moving"), /manifest is required/);
  await assert.rejects(transition(intent, "moving", { manifest: { ...manifest, members: [] } }), /Invalid archive bundle manifest/);
  const moving = await transition(intent, "moving", { manifest });
  await assert.rejects(transition(moving, "verifying", { manifest: { ...manifest, targetPath: "/archive/other.jsonl" } }), /manifest/);
  const verifying = await transition(moving, "verifying");
  const completed = await transition(verifying, "completed");
  assert.equal(completed.phase, "completed");
  assert.deepEqual(store.listSessionMoveIntents("device-a"), []);
  assert.deepEqual(store.readArchiveIntent(intent.operationId, intent.deviceId).manifest, manifest);
});

test("delete manifests accept direct-child transcripts larger than 4 MiB", async (t) => {
  fixture(t);
  const { intent } = await store.reserveArchiveIntent(identity({ destination: "delete" }));
  const largeContent = "x".repeat(4 * 1024 * 1024 + 1);
  const moving = await store.transitionArchiveIntent({
    deviceId: intent.deviceId,
    operationId: intent.operationId,
    expectedRevision: intent.revision,
    phase: "moving",
    manifest: {
      ...manifest,
      targetPath: "/deleted/session-a.jsonl",
      members: [{ ...manifest.members[0], targetPath: "/deleted/session-a.jsonl" }],
      destination: "delete",
      reparentedChildren: [{ path: "/active/child.jsonl", originalContent: largeContent, nextContent: largeContent }],
    },
  });
  assert.equal(moving.phase, "moving");
});

test("admission persists preexisting runtime generations before a move can begin", async (t) => {
  fixture(t);
  const initialRuntimes = [{ sessionId: "session-a", location: "sibling", runtimeGeneration: "boot-1" }];
  const { intent } = await store.reserveArchiveIntent(identity({ initialRuntimes }));
  assert.deepEqual(store.readArchiveIntent(intent.operationId, intent.deviceId).initialRuntimes, initialRuntimes);
  await assert.rejects(store.transitionArchiveIntent({ deviceId: intent.deviceId, operationId: intent.operationId, expectedRevision: intent.revision, phase: "moving", manifest }), /background work must be resolved/);
  const moving = await store.transitionArchiveIntent({ deviceId: intent.deviceId, operationId: intent.operationId, expectedRevision: intent.revision, phase: "moving", manifest, initialRuntimes: [] });
  assert.equal(moving.phase, "moving");
});

test("unresolved background work survives rereads and prevents moving or cancelling", async (t) => {
  fixture(t);
  const { intent } = await store.reserveArchiveIntent(identity());
  const work = { sessionId: "session-a", location: "sibling", runtimeGeneration: "boot-1", workId: "work-1", kind: "recap" };
  const waiting = await store.transitionArchiveIntent({ deviceId: intent.deviceId, operationId: intent.operationId, expectedRevision: intent.revision, phase: "waiting", reason: "archive_background_writing", backgroundWork: work });
  assert.deepEqual(store.readArchiveIntent(intent.operationId, intent.deviceId).backgroundWork, work);
  await assert.rejects(store.transitionArchiveIntent({ deviceId: intent.deviceId, operationId: intent.operationId, expectedRevision: waiting.revision, phase: "moving", manifest }), /background work must be resolved/);
  await assert.rejects(store.transitionArchiveIntent({ deviceId: intent.deviceId, operationId: intent.operationId, expectedRevision: waiting.revision, phase: "cancelled" }), /background work must be resolved/);
  const ready = await store.transitionArchiveIntent({ deviceId: intent.deviceId, operationId: intent.operationId, expectedRevision: waiting.revision, phase: "waiting", backgroundWork: null });
  const moving = await store.transitionArchiveIntent({ deviceId: intent.deviceId, operationId: intent.operationId, expectedRevision: ready.revision, phase: "moving", manifest });
  assert.equal(moving.phase, "moving");
});

test("reopening a blocked intent updates ownership and clears stale pre-move evidence", async (t) => {
  fixture(t);
  const initialRuntimes = [{ sessionId: "session-a", location: "local", runtimeGeneration: "boot-1" }];
  const { intent } = await store.reserveArchiveIntent(identity({ initialRuntimes }));
  const work = { sessionId: "session-a", location: "local", runtimeGeneration: "boot-1", workId: "work-1", kind: "recap" };
  const blocked = await store.transitionArchiveIntent({ deviceId: intent.deviceId, operationId: intent.operationId, expectedRevision: intent.revision,
    phase: "blocked", reason: "archive_bundle_conflict", backgroundWork: work });
  assert.equal(await store.reopenBlockedArchiveIntent({ deviceId: intent.deviceId, operationId: intent.operationId, expectedRevision: 1 }), null);
  const reopened = await store.reopenBlockedArchiveIntent({ deviceId: intent.deviceId, operationId: intent.operationId, expectedRevision: blocked.revision, reason: null });
  assert.equal(reopened.phase, "waiting");
  assert.deepEqual(reopened.initialRuntimes, []);
  assert.equal(reopened.backgroundWork, undefined);
  assert.equal(reopened.reason, undefined);
  assert.equal(store.archiveIntentOwnerStatus(reopened), "current");
});

test("an admitted intent stays waiting and is adoptable after its writer is killed", async (t) => {
  const root = fixture(t);
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { createJiti } from "jiti";
    const jiti = createJiti(${JSON.stringify(import.meta.url)});
    const store = await jiti.import(${JSON.stringify(modulePath)});
    await store.reserveArchiveIntent(${JSON.stringify(identity({ initialRuntimes: [{ sessionId: "session-a", location: "local", runtimeGeneration: "dead-gen" }, { sessionId: "session-a", location: "sibling", runtimeGeneration: "sib-gen" }] }))});
    process.kill(process.pid, "SIGKILL");
  `], { cwd: process.cwd(), env: { PATH: process.env.PATH, HOME: root, PI_WEB_CONTROL_RECEIPT_ROOT: join(root, "receipts") }, encoding: "utf8", timeout: 30_000 });
  assert.equal(process.platform === "win32" ? child.status !== 0 : child.signal === "SIGKILL", true, child.stderr);
  const waiting = store.readArchiveIntent("archive-operation-1", "device-a");
  assert.equal(waiting?.phase, "waiting");
  assert.equal(store.archiveIntentOwnerStatus(waiting), "gone");
  const recovered = await recovery.recoverArchiveIntent("device-a", "archive-operation-1");
  assert.equal(recovered.action, "deferred");
  assert.equal(recovered.intent.phase, "waiting");
  const adopted = await store.adoptArchiveIntentAfterRestart({ deviceId: "device-a", operationId: "archive-operation-1", expectedRevision: waiting.revision });
  assert.equal(adopted.phase, "waiting");
  assert.equal(store.archiveIntentOwnerStatus(adopted), "current");
  assert.deepEqual(adopted.initialRuntimes, [{ sessionId: "session-a", location: "sibling", runtimeGeneration: "sib-gen" }]);
});

test("every reachable active state combination exposes an automatic or UI-visible exit", async (t) => {
  const root = fixture(t);
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  t.after(() => {
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgent;
  });
  const React = await import("react");
  const jsxRuntime = await import("react/jsx-runtime");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { readFileSync } = await import("node:fs");
  const ts = (await import("typescript")).default;
  const { archiveIntentAllowedActions } = await jiti.import("./session-activity-types.ts");
  const cancelSource = readFileSync(new URL("./session-archive-cancel.ts", import.meta.url), "utf8");
  const retrySource = readFileSync(new URL("./session-archive-retry.ts", import.meta.url), "utf8");
  const groupSource = readFileSync(new URL("../components/ArchivePendingGroup.tsx", import.meta.url), "utf8");
  const compile = (code, deps) => {
    const out = ts.transpileModule(code, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
    const mod = { exports: {} };
    new Function("require", "module", "exports", out)((name) => deps[name], mod, mod.exports);
    return mod.exports;
  };
  let mockIntent;
  const mockStore = {
    readArchiveIntent: () => mockIntent,
    transitionArchiveIntent: async (input) => {
      if (mockIntent.revision !== input.expectedRevision) return null;
      mockIntent = { ...mockIntent, phase: input.phase, revision: mockIntent.revision + 1 };
      return mockIntent;
    },
    reopenBlockedArchiveIntent: async (input) => {
      if (mockIntent.revision !== input.expectedRevision || mockIntent.phase !== "blocked") return null;
      mockIntent = { ...mockIntent, phase: mockIntent.manifest ? "verifying" : "waiting", revision: mockIntent.revision + 1 };
      return mockIntent;
    },
  };
  const { cancelArchiveIntent } = compile(cancelSource, {
    "../bin/session-lifecycle-lease.cjs": { acquireSessionLifecycleLease: () => () => {} },
    "./session-channel-control": { controlSiblingArchiveBarrier: async () => ({ hadRuntime: false }) },
    "./rpc-manager": { getRpcSession: () => undefined },
    "./session-archive": { getPiSessionRoots: () => ({ agentDir: root }), readSessionArchiveMembers: () => new Map() },
    "./session-reader": { resolveSessionPath: async () => null },
    "./activity-events": { emitActivityEvent: () => {} },
    "./session-archive-intent": mockStore,
  });
  const { retryArchiveIntent } = compile(retrySource, {
    "../bin/session-lifecycle-lease.cjs": { acquireSessionLifecycleLease: () => () => {} },
    "./activity-events": { emitActivityEvent: () => {} },
    "./session-archive": { getPiSessionRoots: () => ({ agentDir: root }) },
    "./session-archive-intent": mockStore,
  });
  const { ArchivePendingGroup } = compile(groupSource, {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "lucide-react": { Archive: () => null, AlertTriangle: () => null },
    "@/hooks/useI18n": { useI18n: () => ({ t: (k) => k }) },
    "@/lib/session-display": { sessionDisplayTitle: (s) => s.id },
    "@/lib/session-activity-types": { archiveIntentAllowedActions },
  });

  const cases = [
    { phase: "waiting", hasManifest: false, reasons: [undefined, "archive_session_busy", "archive_background_writing", "archive_coordination_unavailable"] },
    { phase: "moving", hasManifest: true, reasons: [undefined] },
    { phase: "verifying", hasManifest: true, reasons: [undefined] },
    { phase: "blocked", hasManifest: false, reasons: ["recap_extension_failed_to_load", "archive_background_result_unknown", "archive_source_unavailable", "archive_bundle_conflict", "archive_sibling_upgrade_required"] },
    { phase: "blocked", hasManifest: true, reasons: ["archive_bundle_partially_moved_or_changed", "archive_recovery_failed: io"] },
  ];
  for (const { phase, hasManifest, reasons } of cases) {
    for (const reason of reasons) {
      for (const ownerStatus of ["current", "gone", "alive"]) {
        for (const runtimeExists of [false, true]) {
          mockIntent = {
            version: 1, operationId: "op-1", deviceId: "device-a", sessionId: "session-a", phase, revision: 1,
            owner: { pid: 1, startToken: ownerStatus, instanceId: ownerStatus },
            initialRuntimes: runtimeExists ? [{ sessionId: "session-a", location: "local", runtimeGeneration: "g1" }] : [],
            createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
            ...(reason ? { reason } : {}), ...(hasManifest ? { manifest } : {}),
          };
          const view = store.projectSessionMoveIntent(mockIntent);
          const autoProgressed = phase === "waiting" || phase === "moving" || phase === "verifying"
            || (phase === "blocked" && !hasManifest && !store.isStructuralBlockedReason(reason));
          let workingActionCount = 0;
          const html = renderToStaticMarkup(React.createElement(ArchivePendingGroup, {
            localDeviceId: "device-a", onChanged() {}, intents: [{ ...view, session: null, device: { id: "device-a", name: "Local" } }],
          }));
          if (view.allowedActions.includes("cancel")) {
            assert.match(html, /archivePending\.cancel/);
            const saved = { ...mockIntent };
            const res = await cancelArchiveIntent("device-a", "op-1", 1);
            assert.equal(res.intent?.phase, "cancelled", `cancel failed for ${phase}/${reason}/${ownerStatus}/${runtimeExists}`);
            mockIntent = saved;
            workingActionCount += 1;
          }
          if (view.allowedActions.includes("retry")) {
            assert.match(html, /archivePending\.retry/);
            const saved = { ...mockIntent };
            const res = await retryArchiveIntent("device-a", "op-1", 1);
            assert.ok(res.intent && res.intent.phase !== "blocked", `retry failed for ${phase}/${reason}/${ownerStatus}/${runtimeExists}`);
            mockIntent = saved;
            workingActionCount += 1;
          }
          assert.ok(autoProgressed || workingActionCount > 0, `dead-end state: ${phase}/${hasManifest}/${reason}/${ownerStatus}/${runtimeExists}`);
          if (phase === "blocked") {
            assert.ok(workingActionCount > 0, `blocked state must expose working UI exit: ${reason}`);
          }
        }
      }
    }
  }
});

test("archive intent observers fire only when state is created or transitioned", async (t) => {
  fixture(t);
  let notifications = 0;
  const unsubscribe = store.subscribeArchiveIntents(() => { notifications += 1; });
  t.after(unsubscribe);
  const first = await store.reserveArchiveIntent(identity());
  assert.equal(first.created, true);
  assert.equal(notifications, 1);
  const dup = await store.reserveArchiveIntent(identity());
  assert.equal(dup.created, false);
  assert.equal(notifications, 1);
  assert.equal(await store.transitionArchiveIntent({ deviceId: "device-a", operationId: "archive-operation-1", expectedRevision: 99, phase: "cancelled" }), null);
  assert.equal(notifications, 1);
  await store.transitionArchiveIntent({ deviceId: "device-a", operationId: "archive-operation-1", expectedRevision: 1, phase: "cancelled" });
  assert.equal(notifications, 2);
});
