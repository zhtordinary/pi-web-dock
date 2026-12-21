import { createRequire } from "node:module";
import { join } from "node:path";
import { existsSync, readFileSync, watch, type FSWatcher } from "node:fs";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { waitReadiness, workerHealth } from "./session-wait-ui";
import { localDeviceIdentity, readActivityConfig } from "./activity-peers";
import { createWaitDrainScheduler } from "./session-wait-drain";
import { getRpcSession } from "./rpc-manager";
import { createRemoteUiObservers } from "./session-ui-remote";
import { trustedSessionPeer } from "./session-control-remote";
import { emitActivityEvent, subscribeActivityEvents } from "./activity-events";

const require = createRequire(import.meta.url);
function isRecord(value: unknown): value is Record<string, unknown> { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
const WAIT_STATUS_PRIVATE_KEYS = new Set(["metadata", "continuation", "capability", "specFingerprint"]);
type SafeWaitStatusValue = string | number | boolean | null | undefined | SafeWaitStatusValue[] | { [key: string]: SafeWaitStatusValue };
function redactWaitStatusValue(value: unknown): SafeWaitStatusValue {
  if (value === null || value === undefined || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map(redactWaitStatusValue);
  if (!isRecord(value)) return undefined;
  const result: { [key: string]: SafeWaitStatusValue } = {};
  for (const [key, nested] of Object.entries(value)) {
    if (WAIT_STATUS_PRIVATE_KEYS.has(key)) continue;
    result[key] = redactWaitStatusValue(nested);
  }
  return result;
}
export function redactWaitStatusRecord(value: Record<string, unknown>): Record<string, unknown> {
  return redactWaitStatusValue(value) as Record<string, unknown>;
}
const core = require("../bin/session-wait-core.cjs") as typeof import("../bin/session-wait-core.cjs");

export type SessionIdentity = {
  deviceId: string;
  sessionId: string;
  sessionFile?: string | null;
  title?: string | null;
};
export type WaitCondition = "turn_settled" | "task_completed" | "acceptance_passed" | "ui_request";
export type WaitStatus = "waiting" | "running" | "retrying" | "blocked" | "paused" | "completed" | "failed" | "cancelled";
export type SessionWaitLifecycleEvent = {
  type: "turn_settled" | "task_failed";
  sessionId: string;
  runId?: string | null;
  sessionFile?: string | null;
  errorMessage?: string;
};
const sessionWaitLifecycleListeners = ((globalThis as Record<symbol, unknown>)[Symbol.for("pi-web.sessionWaitLifecycleListeners")] ??= new Set()) as Set<(event: SessionWaitLifecycleEvent) => void>;
export function subscribeSessionWaitLifecycleEvents(listener: (event: SessionWaitLifecycleEvent) => void): () => void {
  sessionWaitLifecycleListeners.add(listener);
  return () => { sessionWaitLifecycleListeners.delete(listener); };
}
function emitSessionWaitLifecycleEvent(event: SessionWaitLifecycleEvent): void {
  for (const listener of [...sessionWaitLifecycleListeners]) {
    try { listener(event); } catch { /* one lifecycle consumer cannot block wait persistence */ }
  }
}

export function getSessionWaitStateRoot(): string {
  return process.env.PI_WEB_SESSION_WAIT_STATE_ROOT?.trim()
    || join(getAgentDir(), "session-control-waits");
}
export function getSessionWaitChannel(): string {
  return process.env.PI_WEB_SESSION_WAIT_CHANNEL?.trim() || "reader";
}
export function localWaitIdentity(sessionId: string, sessionFile?: string | null): SessionIdentity {
  return {
    deviceId: localDeviceIdentity(readActivityConfig(), new Date().toISOString()).id,
    sessionId,
    ...(sessionFile ? { sessionFile } : {}),
  };
}

type UiRequestSnapshot = {
  runtimeStatus: string;
  runtimeGeneration: string;
  sessionFile?: string;
  requests: Array<{ id: string; method: string; expiresAt?: number }>;
};
type RemoteRuntime = { observers: ReturnType<typeof createRemoteUiObservers>; close: () => void };
const remoteRuntimeKey = Symbol.for("pi-web.remote-ui-waits");
const remoteRuntimes = ((globalThis as Record<symbol, unknown>)[remoteRuntimeKey] ??= new Map()) as Map<string, RemoteRuntime>;
const remoteRuntimeId = () => JSON.stringify([getSessionWaitStateRoot(), getSessionWaitChannel()]);
const remotePeerRevocations = new Set<string>();
function remotePeerRevocationKey(deviceId: string) { return `${getSessionWaitStateRoot()}\u0000${getSessionWaitChannel()}\u0000${deviceId}`; }
function remotePeerRevoked(root: string, channel: string, deviceId: string): boolean {
  return core.isPeerRevoked(root, channel, deviceId) || remotePeerRevocations.has(remotePeerRevocationKey(deviceId));
}
function remoteUiSnapshot(target: SessionIdentity) { return remoteRuntimes.get(remoteRuntimeId())?.observers.snapshot(target) ?? null; }

export function synchronizeRemoteUiWaits(): void {
  const root = getSessionWaitStateRoot(); const channel = getSessionWaitChannel();
  if (!existsSync(core.stateFile(root, channel))) return;
  const key = remoteRuntimeId();
  let runtime = remoteRuntimes.get(key);
  if (!runtime) {
    const observers = createRemoteUiObservers(channel, (target, snapshot) => {
      if (snapshot.peerRevoked || remotePeerRevoked(root, channel, target.deviceId)) {
        remotePeerRevocations.add(remotePeerRevocationKey(target.deviceId));
        emitActivityEvent({ kind: "wait" });
        return;
      }
      const state = core.readState(root, channel);
      for (const value of Object.values(state.waits)) {
        const wait = value as { id: string; condition: string; status: string; target: SessionIdentity; runtimeGeneration: string };
        if (wait.condition !== "ui_request" || wait.target.deviceId !== target.deviceId || wait.target.sessionId !== target.sessionId) continue;
        if (snapshot.runtimeStatus !== "live" || snapshot.runtimeGeneration !== wait.runtimeGeneration || snapshot.sessionFile !== wait.target.sessionFile) {
          core.invalidateUiRequestWaits(root, channel, { identity: wait.target, runtimeGeneration: snapshot.runtimeGeneration, reason: snapshot.runtimeGeneration === wait.runtimeGeneration ? "runtime_closed" : "runtime_replaced", waitIds: [wait.id] });
          continue;
        }
        if (!["waiting", "running", "retrying"].includes(wait.status)) continue;
        for (const request of snapshot.requests) {
          if (!["select", "confirm", "input", "editor"].includes(request.method) || (typeof request.expiresAt === "number" && request.expiresAt <= Date.now())) continue;
          core.runtimeEvent(root, channel, { id: core.sha256({ waitId: wait.id, runtimeGeneration: snapshot.runtimeGeneration, requestId: request.id }), type: "ui_request", identity: wait.target, runtimeGeneration: snapshot.runtimeGeneration, requestId: request.id, method: request.method, source: "rpc-manager", waitId: wait.id, summary: "Pending " + request.method + " popup; use targetDeviceId=" + target.deviceId + " with pending_ui before answering." });
          break;
        }
      }
    }, () => { emitActivityEvent({ kind: "wait" }); scheduleLocalOwnerOutboxDrain(); });
    let releaseWatch: (() => void) | undefined;
    const stop = subscribeActivityEvents(event => { if (event.kind === "wait") synchronizeRemoteUiWaits(); });
    const closers = ((globalThis as Record<symbol, unknown>)[Symbol.for("pi-web.agentEventStreamClosers")] ??= new Set()) as Set<() => void>;
    const close = () => { observers.close(); stop(); releaseWatch?.(); remoteRuntimes.delete(key); closers.delete(close); };
    runtime = { observers, close }; remoteRuntimes.set(key, runtime); closers.add(close);
    void import("./session-wait-events").then(({ subscribeSessionWaitChanges }) => { if (remoteRuntimes.get(key) === runtime) releaseWatch = subscribeSessionWaitChanges(root, channel); });
  }
  try {
    const status = core.getStatus(root, channel) as { waits: Array<{ id: string; condition: string; status: string; target: SessionIdentity }>; outbox: Array<{ waitId?: string; status: string }> };
    const localId = localDeviceIdentity(readActivityConfig(), new Date().toISOString()).id;
    const targets = new Map<string, SessionIdentity>();
    for (const wait of status.waits) {
      if (wait.condition !== "ui_request" || wait.target.deviceId === localId) continue;
      if (!["waiting", "running", "retrying"].includes(wait.status)
        && !(wait.status === "completed" && status.outbox.some(item => item.waitId === wait.id && ["pending", "retrying", "queued", "in_flight"].includes(item.status)))) continue;
      targets.set(JSON.stringify([wait.target.deviceId, wait.target.sessionId]), wait.target);
    }
    runtime.observers.sync([...targets.values()].filter(target => !remotePeerRevoked(root, channel, target.deviceId)));
  } catch (error) { runtime.observers.sync([]); console.error("[session-wait] remote UI state unavailable:", error instanceof Error ? error.message : String(error)); }
}
export function closeRemoteUiWaits(): void { remoteRuntimes.get(remoteRuntimeId())?.close(); }
export function closeRemoteUiWaitsForPeer(deviceId: string): void { remoteRuntimes.get(remoteRuntimeId())?.observers.revoke(deviceId); }
export function clearRemotePeerRevocation(deviceId: string): void { remotePeerRevocations.delete(remotePeerRevocationKey(deviceId)); }

function observeWaitCapabilityForPeer(deviceId: string, sessionId: string, findPeer: () => Record<string, unknown> | undefined): { allowed: boolean; reason?: string } {
  try {
    const peer = findPeer();
    if (!peer || !peer.publicKey || peer.revokedAt) return { allowed: false, reason: "observe_wait_peer_not_paired" };
    const sessions = Array.isArray(peer.sessions) ? peer.sessions : []; if (!sessions.includes(sessionId)) return { allowed: false, reason: "observe_wait_session_not_paired" };
    const operations = Array.isArray(peer.operations) ? peer.operations : []; const scopes = Array.isArray(peer.scopes) ? peer.scopes : [];
    if (!operations.includes("observe_wait") || !scopes.includes("observe_wait")) return { allowed: false, reason: "observe_wait_capability_not_paired" };
    if (typeof peer.peerUrl !== "string" || !core.resolveConfiguredPeerUrl(deviceId) || !core.sameOrigin(peer.peerUrl, core.resolveConfiguredPeerUrl(deviceId) as string)) return { allowed: false, reason: "observe_wait_peer_url_not_configured" };
    return { allowed: true };
  } catch (error) { return { allowed: false, reason: error instanceof Error ? error.message : String(error) }; }
}

export function observeWaitCapability(deviceId: string, sessionId: string): { allowed: boolean; reason?: string } {
  const root = getSessionWaitStateRoot(); const channel = getSessionWaitChannel();
  return observeWaitCapabilityForPeer(deviceId, sessionId, () => core.listPeerPins(root, channel).find((candidate) => candidate.deviceId === deviceId));
}

export function createPersistentWait(input: Record<string, unknown>) {
  const wait = core.createWait(getSessionWaitStateRoot(), getSessionWaitChannel(), input);
  if (wait.condition === "ui_request") synchronizeRemoteUiWaits();
  return projectRegisteredWait(wait);
}
const ownerDrain = createWaitDrainScheduler(drainLocalOwnerOutbox);
let uiDrainRequested = false;
function scheduleLocalOwnerOutboxDrain(): void { uiDrainRequested = true; ownerDrain.request(); }

const MAX_NODE_TIMEOUT_MS = 2_147_483_647;
type ScheduleDriver = { root: string; channel: string; timer: ReturnType<typeof setTimeout> | null; watcher: FSWatcher | null; closed: boolean };
const scheduleDriverKey = Symbol.for("pi-web.session-schedule-driver");
const scheduleDrivers = ((globalThis as Record<symbol, unknown>)[scheduleDriverKey] ??= new Map()) as Map<string, ScheduleDriver>;
function scheduleDriverId(root: string, channel: string): string { return `${root}\u0000${channel}`; }
function scheduleDriverFor(root: string, channel: string): ScheduleDriver {
  const key = scheduleDriverId(root, channel);
  const existing = scheduleDrivers.get(key);
  if (existing) return existing;
  const driver: ScheduleDriver = { root, channel, timer: null, watcher: null, closed: false };
  scheduleDrivers.set(key, driver);
  return driver;
}
function ownerBusy(owner: SessionIdentity): boolean {
  const session = getRpcSession(owner.sessionId);
  if (!session?.isAlive()) return false;
  return Boolean(session.isRunning() || session.inner.isStreaming || session.inner.isBashRunning || session.inner.isCompacting || session.hasPendingUserInteraction());
}
function ownerStopped(owner: SessionIdentity): boolean { return Boolean(getRpcSession(owner.sessionId)?.isStopRequested?.()); }
function clearScheduleDriverTimer(driver: ScheduleDriver): void { if (driver.timer) clearTimeout(driver.timer); driver.timer = null; }
function armScheduleDriver(driver: ScheduleDriver): void {
  if (driver.closed) return;
  clearScheduleDriverTimer(driver);
  let schedules: Array<Record<string, unknown>> = [];
  try { schedules = core.listSchedules(driver.root, driver.channel, { status: "active" }) as Array<Record<string, unknown>>; }
  catch { return; }
  const active = schedules.filter(schedule => schedule.status === "active" && typeof schedule.nextRunAt === "string");
  if (!active.length) return;
  const next = Math.min(...active.map(schedule => Date.parse(String(schedule.nextRunAt))).filter(Number.isFinite));
  if (!Number.isFinite(next)) return;
  const delay = Math.max(0, next - Date.now());
  const chunk = delay === 0 ? 1_000 : Math.min(delay, MAX_NODE_TIMEOUT_MS);
  driver.timer = setTimeout(() => {
    driver.timer = null;
    if (driver.closed) return;
    try {
      const result = core.tickSchedules(driver.root, driver.channel, {
        now: Date.now(),
        isOwnerBusy: (owner: SessionIdentity) => ownerBusy(owner),
        isStopRequested: (owner: SessionIdentity) => ownerStopped(owner),
      }) as Record<string, unknown>;
      if (Array.isArray(result.results) && result.results.some((item: unknown) => isRecord(item) && ["fired", "reused"].includes(String(item.status)))) scheduleLocalOwnerOutboxDrain();
    } catch (error) { console.error("[session-wait] schedule driver tick failed:", error instanceof Error ? error.message : String(error)); }
    armScheduleDriver(driver);
  }, chunk);
  driver.timer.unref?.();
}
function alignScheduleDriver(): void {
  const root = getSessionWaitStateRoot(); const channel = getSessionWaitChannel();
  if (!existsSync(core.stateFile(root, channel))) return;
  const driver = scheduleDriverFor(root, channel);
  driver.closed = false;
  if (!driver.watcher) {
    try {
      driver.watcher = watch(root, { persistent: false }, (_event, filename) => {
        if (!filename || String(filename) === `${channel}.json` || String(filename).startsWith(`${channel}.json.`)) armScheduleDriver(driver);
      });
      driver.watcher.on("error", () => { driver.watcher = null; });
    } catch { /* the timer remains authoritative when a filesystem watcher is unavailable */ }
  }
  armScheduleDriver(driver);
}
export function closeSessionWaitRuntime(): void {
  const key = scheduleDriverId(getSessionWaitStateRoot(), getSessionWaitChannel());
  const driver = scheduleDrivers.get(key); if (!driver) return;
  driver.closed = true; clearScheduleDriverTimer(driver); driver.watcher?.close(); driver.watcher = null; scheduleDrivers.delete(key);
}
function projectSchedule(schedule: Record<string, unknown>): Record<string, unknown> {
  const safeSchedule = redactWaitStatusRecord(schedule);
  const status = String(safeSchedule.status);
  return {
    ...safeSchedule,
    registered: true,
    readiness: {
      driver: "reader",
      status: ["completed", "cancelled"].includes(status) ? "inactive" : status === "blocked" ? "blocked" : "ready",
      reason: status === "active" ? "reader_lifecycle_driven" : status === "paused" ? "schedule_paused" : status === "blocked" ? safeSchedule.blockedReason || "schedule_blocked" : "none",
      nextAction: status === "active" ? "wait_for_trigger" : status === "paused" ? "resume_or_cancel" : "none",
    },
  };
}
export function createPersistentSchedule(input: Record<string, unknown>) {
  const result = core.createSchedule(getSessionWaitStateRoot(), getSessionWaitChannel(), input) as Record<string, unknown>;
  alignScheduleDriver(); scheduleLocalOwnerOutboxDrain(); return projectSchedule(result);
}
export function readPersistentScheduleStatus(scheduleId?: string, owner?: SessionIdentity) {
  const root = getSessionWaitStateRoot(); const channel = getSessionWaitChannel();
  if (scheduleId) {
    const result = core.getSchedule(root, channel, scheduleId) as Record<string, unknown> | null;
    if (result && owner && !core.sameIdentity(result.owner, owner)) throw new Error("schedule owner mismatch");
    return result ? projectSchedule(result) : result;
  }
  return (core.listSchedules(root, channel, owner ? { owner } : {}) as Array<Record<string, unknown>>).map(projectSchedule);
}
export function transitionPersistentSchedule(scheduleId: string, action: "pause" | "resume" | "cancel", reason?: string, actor?: SessionIdentity) {
  const result = core.transitionSchedule(getSessionWaitStateRoot(), getSessionWaitChannel(), scheduleId, action, reason, actor) as Record<string, unknown>;
  alignScheduleDriver(); if (action === "resume") scheduleLocalOwnerOutboxDrain(); return projectSchedule(result);
}
export function createHandoffPlan(input: Record<string, unknown>) {
  const result = core.createPlan(getSessionWaitStateRoot(), getSessionWaitChannel(), input) as Record<string, unknown>;
  scheduleLocalOwnerOutboxDrain();
  return { ...result, ...(isRecord(result.plan) ? { plan: redactWaitStatusRecord(result.plan) } : {}), wait: projectRegisteredWait(result.wait as Record<string, unknown>) };
}
export function savePersistentCheckpoint(input: Record<string, unknown>, owner: SessionIdentity) {
  const writer = localWaitIdentity(owner.sessionId, owner.sessionFile);
  const result = core.saveCheckpoint(getSessionWaitStateRoot(), getSessionWaitChannel(), { ...input, owner, writer });
  scheduleLocalOwnerOutboxDrain();
  return result;
}
export function readPersistentCheckpoint(taskId: string, owner: SessionIdentity) {
  return core.getCheckpoint(getSessionWaitStateRoot(), getSessionWaitChannel(), { taskId, owner });
}
export function resumePersistentCheckpoint(input: Record<string, unknown>, owner: SessionIdentity) {
  const result = core.resumeCheckpoint(getSessionWaitStateRoot(), getSessionWaitChannel(), { ...input, owner }) as Record<string, unknown>;
  if (!input.dryRun && result.resumed === true) {
    alignScheduleDriver(); synchronizeRemoteUiWaits(); scheduleLocalOwnerOutboxDrain();
  }
  return result;
}
const localOutboxDrains = new Set<string>();
export function drainLocalOwnerOutboxes(): Promise<void> { uiDrainRequested = true; return ownerDrain.flush(); }

async function drainLocalOwnerOutbox(): Promise<boolean> {
  const root = getSessionWaitStateRoot(); const channel = getSessionWaitChannel();
  if (!existsSync(core.stateFile(root, channel))) return false;
  // Drain durably accepted lifecycle input before projecting pending owner work.
  // A live lock throws to the scheduler, which retains one bounded retry timer.
  core.drainRuntimeEvents(root, channel);
  // A retry timer for unrelated ordinary work is not a UI notification event.
  const includeQueuedUi = uiDrainRequested; uiDrainRequested = false;
  let status: Record<string, unknown>;
  try { status = core.getStatus(root, channel) as Record<string, unknown>; } catch { return false; }
  const localDeviceId = localDeviceIdentity(readActivityConfig(), new Date().toISOString()).id;
  const outbox = Array.isArray(status.outbox) ? status.outbox as Array<Record<string, unknown>> : [];
  let retry = false;
  for (const item of outbox) {
    const recipient = item.recipient && typeof item.recipient === "object" ? item.recipient as Record<string, unknown> : null;
    if (!recipient || recipient.deviceId !== localDeviceId || !["pending", "retrying", ...(item.condition === "ui_request" && includeQueuedUi ? ["queued"] : [])].includes(String(item.status))) continue;
    const observedUi = item.uiRequest as { identity?: SessionIdentity } | undefined;
    if (observedUi?.identity && observedUi.identity.deviceId !== localDeviceId) {
      if (remotePeerRevoked(root, channel, observedUi.identity.deviceId)) {
        try { core.claimOutbox(root, channel, String(item.id), "cancelled"); } catch {}
        continue;
      }
      if (!remoteUiSnapshot(observedUi.identity)) continue;
    }
    if (item.nextAttemptAt && Date.parse(String(item.nextAttemptAt)) > Date.now()) { retry = true; continue; }
    const id = String(item.id); if (localOutboxDrains.has(id)) continue; localOutboxDrains.add(id);
    let claim: { claimed?: boolean; claimId?: string; capability?: Record<string, unknown>; reason?: string; terminal?: boolean } | undefined;
    try {
      claim = core.claimOutboxForDelivery(root, channel, id, { localUiRequestDelivery: true, driver: "reader" }) as NonNullable<typeof claim>;
      if (!claim.claimed || !claim.claimId || !claim.capability) { if (claim.terminal) { try { core.claimOutbox(root, channel, id, "cancelled"); } catch (error) { console.error("[session-wait] terminal outbox cleanup failed:", error); } } continue; }
      const claimId = claim.claimId;
      const payload = claim.capability;
      if (payload.operation === "report_result" && payload.resultEvent && typeof payload.resultEvent === "object") {
        const applied = core.applyEvent(root, channel, payload.resultEvent as Record<string, unknown>) as Record<string, unknown>;
        core.completeOutboxDelivery(root, channel, id, applied.accepted === true ? "processed" : "blocked", claimId, { resultOutcome: applied.outcome ?? applied.reason });
      } else {
        const { queueAuthorizedSessionWake } = await import("./session-control-wake");
        const target = payload.target && typeof payload.target === "object" ? payload.target as Record<string, unknown> : recipient;
        let continuation = payload.continuation && typeof payload.continuation === "object" ? payload.continuation as Record<string, unknown> : null;
        const uiRequest = payload.uiRequest && typeof payload.uiRequest === "object" ? payload.uiRequest as Record<string, unknown> : null;
        let observedRemoteSnapshot: UiRequestSnapshot | null = null;
        const admission: { value?: ReturnType<typeof core.claimedOutboxDeliveryDecision> } = {};
        let beforeSubmit = () => {
          admission.value = core.claimedOutboxDeliveryDecision(root, channel, id, claimId);
          return admission.value.allowed === true;
        };
        if (uiRequest) {
          const identity = uiRequest.identity as SessionIdentity;
          if (identity.deviceId !== localDeviceId) {
            if (remotePeerRevoked(root, channel, identity.deviceId)) {
              core.completeOutboxDelivery(root, channel, id, "cancelled", claimId, { reason: "peer_revoked" });
              continue;
            }
            const snapshot = remoteUiSnapshot(identity) ?? observedRemoteSnapshot;
            if (!snapshot || snapshot.runtimeStatus !== "live" || snapshot.runtimeGeneration !== uiRequest.runtimeGeneration || !snapshot.requests.some((request: { id: string }) => request.id === uiRequest.requestId)) {
              core.completeOutboxDelivery(root, channel, id, "cancelled", claimId, { reason: "ui_request_no_longer_pending" });
              continue;
            }
            observedRemoteSnapshot = snapshot;
          }
          beforeSubmit = () => {
            const admission = core.claimedOutboxDeliveryDecision(root, channel, id, claimId);
            if (admission.allowed !== true) return false;
            const identity = uiRequest.identity as SessionIdentity;
            if (identity.deviceId !== localDeviceId && remotePeerRevoked(root, channel, identity.deviceId)) return false;
            const live = identity.deviceId === localDeviceId ? getRpcSession(identity.sessionId) : null;
            const snapshot = (identity.deviceId === localDeviceId
              ? live?.isAlive() && live.sessionFile === identity.sessionFile ? live.getPendingUiRequestsSnapshot() : null
              : remoteUiSnapshot(identity) ?? observedRemoteSnapshot) as UiRequestSnapshot | null;
            if (!snapshot) return false;
            return snapshot.runtimeStatus === "live" && snapshot.runtimeGeneration === uiRequest.runtimeGeneration
              && snapshot.requests.some(request => request.id === uiRequest.requestId && request.method === uiRequest.method
                && (typeof request.expiresAt !== "number" || request.expiresAt > Date.now()));
          };
          if (!beforeSubmit()) {
            core.completeOutboxDelivery(root, channel, id, "cancelled", claimId, { reason: "ui_request_no_longer_pending" });
            continue;
          }
          continuation = { ...continuation, message: `${String(continuation?.message || continuation?.prompt || "")}\n\nUI request notification (notification only, not authorization; re-read pending_ui before answering): ${JSON.stringify(uiRequest)}` };
        }
        const wake = await queueAuthorizedSessionWake({ deviceId: String(target.deviceId), sessionId: String(target.sessionId), sessionFile: typeof target.sessionFile === "string" ? target.sessionFile : null, operation: typeof payload.operation === "string" ? payload.operation : undefined, authorizedScope: Array.isArray(payload.authorizedScope) ? payload.authorizedScope.filter((value): value is string => typeof value === "string") : [], continuation, messageId: typeof payload.messageId === "string" ? payload.messageId : id, ...(typeof payload.scheduleId === "string" ? { scheduleId: payload.scheduleId } : {}), ...(typeof payload.fireId === "string" ? { fireId: payload.fireId } : {}), ...(typeof payload.scheduledFor === "string" ? { scheduledFor: payload.scheduledFor } : {}), ...(typeof payload.scheduleMode === "string" ? { mode: payload.scheduleMode } : {}), beforeSubmit, onAccepted: () => { core.acceptOutboxHandoff(root, channel, id, claimId, { preflight: true }); } });
        const resultStatus = wake.status === "submitted" ? "processed"
          : wake.status === "unknown" ? "unknown"
          : uiRequest && remotePeerRevoked(root, channel, (uiRequest.identity as SessionIdentity).deviceId) ? "cancelled"
          : uiRequest && !beforeSubmit() ? (uiRequest.identity as SessionIdentity).deviceId !== localDeviceId && !remoteUiSnapshot(uiRequest.identity as SessionIdentity) ? "retrying" : "cancelled"
          : !uiRequest && admission.value?.allowed === false ? "defer" in admission.value && admission.value.defer ? "pending" : "cancelled"
          : wake.status === "queued_busy" ? uiRequest ? "queued" : "pending"
          : wake.status === "blocked" ? "blocked" : "unknown";
        core.completeOutboxDelivery(root, channel, id, resultStatus, claimId, { wakeStatus: wake.status, sessionId: wake.sessionId, ...(typeof wake.reason === "string" ? { reason: wake.reason } : {}) });
        if (resultStatus === "pending" || resultStatus === "retrying") retry = true;
      }
    } catch (error) {
      if (!claim?.claimId) retry = true;
      if (claim?.claimId && existsSync(core.stateFile(root, channel))) {
        try { core.completeOutboxDelivery(root, channel, id, "unknown", claim.claimId, { reason: error instanceof Error ? error.message : String(error) }); } catch { /* preserve the original claim when the state is unavailable */ }
        console.error("[session-wait] local owner continuation delivery failed:", error instanceof Error ? error.message : String(error));
      }
    } finally { localOutboxDrains.delete(id); }
  }
  synchronizeRemoteUiWaits();
  return retry;
}

export function initializeSessionWaitRuntime(): void {
  const root = getSessionWaitStateRoot(); const channel = getSessionWaitChannel();
  if (!existsSync(core.stateFile(root, channel))) return;
  try { core.recoverState(root, channel); } catch (error) { console.error("[session-wait] startup recovery failed:", error instanceof Error ? error.message : String(error)); return; }
  alignScheduleDriver();
  synchronizeRemoteUiWaits();
  void drainLocalOwnerOutboxes().catch((error) => console.error("[session-wait] startup owner continuation drain failed:", error instanceof Error ? error.message : String(error)));
}
const REPORTABLE_EVENT_TYPES = new Set(["progress", "task_completed", "acceptance_passed", "task_failed"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function normalizeReportedEvent(input: unknown, expectedIdentity?: SessionIdentity, params: { waitId?: unknown; taskId?: unknown } = {}): Record<string, unknown> {
  if (!isPlainRecord(input)) throw new Error("event must be a plain object");
  const event = { ...input };
  if (typeof event.type !== "string" || !REPORTABLE_EVENT_TYPES.has(event.type)) {
    throw new Error(`unsupported report_result event type: ${String(event.type ?? "undefined")}`);
  }
  if (event.identity !== undefined && !isPlainRecord(event.identity)) throw new Error("event.identity must be a plain object");
  const identity = isPlainRecord(event.identity) ? event.identity : undefined;
  if (expectedIdentity) {
    const fields: Array<[string, unknown]> = [
      ["deviceId", expectedIdentity.deviceId],
      ["sessionId", expectedIdentity.sessionId],
      ["sessionFile", expectedIdentity.sessionFile ?? null],
    ];
    for (const [key, expected] of fields) {
      if (event[key] !== undefined && event[key] !== expected) throw new Error(`event.${key} conflicts with the caller identity`);
      if (identity && (key === "deviceId" || key === "sessionId") && identity[key] !== expected) throw new Error(`event.identity.${key} conflicts with the caller identity`);
      if (identity?.[key] !== undefined && key === "sessionFile" && identity[key] !== expected) throw new Error(`event.identity.${key} conflicts with the caller identity`);
    }
    event.identity = { ...expectedIdentity };
  } else if (identity) {
    event.identity = { ...identity };
  }
  for (const key of ["waitId", "taskId"]) {
    const supplied = params[key as "waitId" | "taskId"];
    if (supplied !== undefined && event[key] !== undefined && event[key] !== supplied) throw new Error(`event.${key} conflicts with params.${key}`);
    if (supplied !== undefined) event[key] = supplied;
  }
  delete event.deviceId;
  delete event.sessionId;
  delete event.sessionFile;
  delete event.source;
  delete event.externalTask;
  return event;
}

function compactResultEvent(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const result: Record<string, unknown> = {};
  for (const key of ["id", "type", "waitId", "planId", "taskId", "generation", "round", "success", "resultLocation", "acceptance", "progress", "reason", "summary", "evidenceSource", "outcome"]) {
    if (value[key] !== undefined) result[key] = value[key];
  }
  return result;
}

export function projectEventReceipt(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return { rejected: true, reason: "invalid event receipt" };
  const result: Record<string, unknown> = {};
  for (const key of ["accepted", "duplicate", "ignored", "pending", "rejected", "reason", "outcome", "persisted", "queued"]) {
    if (value[key] !== undefined) result[key] = value[key];
  }
  const event = compactResultEvent(value.event);
  if (event) result.event = event;
  const outbox = isRecord(value.outbox) ? value.outbox : isRecord(value.outboxReceipt) ? value.outboxReceipt : undefined;
  if (outbox) {
    const receipt: Record<string, unknown> = {};
    for (const key of ["id", "status", "messageId", "waitId", "planId", "taskId", "operation", "createdAt", "nextAttemptAt"]) {
      if (outbox[key] !== undefined) receipt[key] = outbox[key];
    }
    result.outboxReceipt = receipt;
  }
  return result;
}

export function applyPersistentEvent(input: Record<string, unknown>) {
  if (input.type === "ui_request") throw new Error("ui_request is produced only by the live runtime; external reports cannot synthesize popup notifications");
  const result = core.applyEvent(getSessionWaitStateRoot(), getSessionWaitChannel(), input);
  scheduleLocalOwnerOutboxDrain();
  return result;
}
export function applyPersistedEvent(input: Record<string, unknown>) { return applyPersistentEvent(input); }
export function transitionPersistentWait(waitId: string, action: "pause" | "cancel" | "resume", reason?: string, actor?: SessionIdentity) {
  const result = core.transitionWait(getSessionWaitStateRoot(), getSessionWaitChannel(), waitId, action, reason, actor); synchronizeRemoteUiWaits(); if (action === "resume") scheduleLocalOwnerOutboxDrain(); return { ...projectRegisteredWait(result), controlEffect: "future_continuations_only", targetStopped: false };
}
export function readPersistentWaitStatus(filter: Record<string, unknown> = {}, owner?: SessionIdentity) {
  const root = getSessionWaitStateRoot(); const channel = getSessionWaitChannel();
  const checkpointState = core.readState(root, channel);
  const status = core.getStatusFromState(root, checkpointState, filter) as Record<string, unknown>;
  const pins = Object.values(checkpointState.peers as Record<string, Record<string, unknown>>);
  const healthFile = process.env.PI_WEB_SESSION_WAIT_HEALTH_FILE?.trim() || join(root, `worker-${channel}.health.json`);
  let health: Record<string, unknown>;
  try { health = JSON.parse(readFileSync(healthFile, "utf8")) as Record<string, unknown>; }
  catch { health = { status: "blocked", reason: "health file missing" }; }
  const baseWorker = status.worker as Record<string, unknown>;
  status.worker = { channel, readiness: baseWorker.readiness, health: { status: health.status, ...(typeof health.reason === "string" ? { reason: health.reason } : {}) } };
  status.waits = (status.waits as Array<Record<string, unknown>>).map(redactWaitStatusRecord);
  status.terminalWaits = (status.terminalWaits as Array<Record<string, unknown>>).map(redactWaitStatusRecord);
  status.plans = (status.plans as Array<Record<string, unknown>>).map(redactWaitStatusRecord);
  status.schedules = (status.schedules as Array<Record<string, unknown>>).map(redactWaitStatusRecord);
  status.terminalSchedules = (status.terminalSchedules as Array<Record<string, unknown>>).map(redactWaitStatusRecord);
  status.deviceId = typeof status.deviceId === "string" ? status.deviceId : localDeviceIdentity(readActivityConfig(), new Date().toISOString()).id;
  status.channel = channel;
  const localDeviceId = localDeviceIdentity(readActivityConfig(), new Date().toISOString()).id;
  const healthy = workerHealth(health).status === "healthy";
  const tasks = Object.values(checkpointState.externalTasks as Record<string, Record<string, unknown>>);
  const outbox = Array.isArray(status.outbox) ? status.outbox as Array<Record<string, unknown>> : [];
  const checkpointHistories = isRecord(checkpointState.checkpoints) ? checkpointState.checkpoints as Record<string, Record<string, unknown>[]> : {};
  let checkpointEvents: Map<string, { taskId: unknown; checkpointId: unknown }> | undefined;
  const checkpointEventKey = (link: "waitId" | "scheduleId", id: string) => JSON.stringify([link, id]);
  const latestCheckpointEvent = (link: "waitId" | "scheduleId", id: string) => {
    if (!checkpointEvents) {
      checkpointEvents = new Map();
      const events = checkpointState.events as Record<string, unknown>;
      for (const eventId of checkpointState.eventOrder as string[]) {
        const event = events[eventId];
        if (!isRecord(event) || event.type !== "checkpoint_saved") continue;
        for (const field of ["waitId", "scheduleId"] as const) {
          if (typeof event[field] === "string" && event[field]) checkpointEvents.set(checkpointEventKey(field, event[field]), { taskId: event.taskId, checkpointId: event.checkpointId });
        }
      }
    }
    return checkpointEvents.get(checkpointEventKey(link, id));
  };
  const compactCheckpoint = (checkpoint: Record<string, unknown>, recoveryState: string) => ({ checkpointId: checkpoint.id, phase: checkpoint.phase, step: checkpoint.step, status: checkpoint.status, summary: typeof checkpoint.summary === "string" ? checkpoint.summary : "", updatedAt: checkpoint.updatedAt || checkpoint.createdAt, recoveryState });
  const checkpointFor = (record: Record<string, unknown>, ownerIdentity: unknown, link: "waitId" | "scheduleId", terminal = false) => {
    if (!ownerIdentity || typeof record.id !== "string" || !record.id) return undefined;
    const lookup = (taskId: string) => {
      try {
        const result = core.getCheckpointFromState(checkpointState, { taskId, owner: ownerIdentity }) as Record<string, unknown>;
        return isRecord(result.latest) && typeof result.recoveryState === "string" ? compactCheckpoint(result.latest, result.recoveryState) : undefined;
      } catch { return undefined; }
    };
    if (typeof record.taskId === "string") return lookup(record.taskId);
    if (terminal) {
      const event = latestCheckpointEvent(link, record.id);
      if (event) {
        if (typeof event.taskId !== "string" || typeof event.checkpointId !== "string" || !Object.hasOwn(checkpointHistories, event.taskId)) return undefined;
        const candidate = checkpointHistories[event.taskId].at(-1);
        return candidate && candidate.id === event.checkpointId && candidate[link] === record.id ? lookup(event.taskId) : undefined;
      }
    }
    if (record.lastCheckpointId != null && typeof record.lastCheckpointId !== "string") return undefined;
    const matches = Object.entries(checkpointHistories).filter(([, history]) => {
      const candidate = history.at(-1);
      if (!candidate) return false;
      return candidate[link] === record.id && (record.lastCheckpointId == null || candidate.id === record.lastCheckpointId);
    });
    return matches.length === 1 ? lookup(matches[0][0]) : undefined;
  };
  const peerRevocations = new Map<string, boolean>();
  const remoteTrustFailures = new Map<string, string | null>();
  const peerIsRevoked = (deviceId: string) => {
    let revoked = peerRevocations.get(deviceId);
    if (revoked === undefined) {
      revoked = core.isPeerRevoked(root, channel, deviceId) || remotePeerRevocations.has(remotePeerRevocationKey(deviceId));
      peerRevocations.set(deviceId, revoked);
    }
    return revoked;
  };
  const remoteTrustFailure = (deviceId: string) => {
    let failure = remoteTrustFailures.get(deviceId);
    if (failure === undefined) {
      try { trustedSessionPeer(deviceId, channel); failure = null; }
      catch (error) { failure = /revoked/i.test(error instanceof Error ? error.message : String(error)) ? "peer_revoked" : "remote_ui_unavailable"; }
      remoteTrustFailures.set(deviceId, failure);
    }
    return failure;
  };
  const decorateWait = (wait: Record<string, unknown>, terminal = false) => {
    const target = isRecord(wait.target) ? wait.target as SessionIdentity : undefined;
    const remote = Boolean(target && target.deviceId !== localDeviceId);
    const pin = target ? pins.find(candidate => candidate.deviceId === target.deviceId) : undefined;
    const peerRevoked = Boolean(target && remote && peerIsRevoked(target.deviceId));
    const plan = wait.planId ? (status.plans as Array<Record<string, unknown>>).find(candidate => candidate.id === wait.planId) : undefined;
    const nodes = Array.isArray(plan?.nodes) ? plan.nodes as Array<Record<string, unknown>> : [];
    const node = nodes.find(candidate => candidate.id === plan?.currentNodeId);
    const planSummary = plan ? { currentNodeId: plan.currentNodeId || null, round: plan.round || 1, maxRounds: isRecord(plan.budget) ? plan.budget.maxRounds : plan.maxRounds || null, handoffStatus: plan.handoffStatus || null } : undefined;
    const checkpointSummary = checkpointFor(wait, wait.owner, "waitId", terminal);
    const scopes = Array.isArray(node?.scope) ? node.scope : ["resume_prior_work"];
    const peer = !target || !remote || wait.condition === "ui_request" ? undefined : !wait.planId ? observeWaitCapabilityForPeer(target.deviceId, target.sessionId, () => pin)
      : { allowed: Boolean(pin && pin.publicKey && !pin.revokedAt && !peerRevoked && Array.isArray(pin.sessions) && pin.sessions.includes(target.sessionId) && Array.isArray(pin.operations) && pin.operations.includes("wake") && Array.isArray(pin.scopes) && scopes.every(scope => (pin.scopes as unknown[]).includes(scope)) && typeof pin.peerUrl === "string" && core.sameOrigin(pin.peerUrl, core.resolveConfiguredPeerUrl(target.deviceId) ?? "")), reason: "handoff_peer_not_authorized_or_configured" };
    const readiness = waitReadiness(wait as { status?: unknown; condition?: unknown; target?: { deviceId?: unknown }; lastResult?: unknown }, { localDeviceId, workerHealthy: healthy, externalTask: tasks.some(task => task.waitId === wait.id && !["completed", "failed"].includes(String(task.status))), peerReason: peerRevoked ? "peer_revoked" : peer?.allowed === false ? peer.reason : undefined, unknownDelivery: outbox.some(item => item.waitId === wait.id && item.status === "unknown") });
    if (wait.condition === "ui_request" && !["completed", "failed", "cancelled"].includes(String(wait.status)) && target) {
      const live = !remote ? getRpcSession(target.sessionId) : null;
      const snapshot = (remote ? remoteUiSnapshot(target) : live?.isAlive() ? live.getPendingUiRequestsSnapshot() : null) as UiRequestSnapshot | null;
      let reason = peerRevoked ? "peer_revoked" : !snapshot || snapshot.runtimeStatus !== "live" ? remote ? "remote_ui_unavailable" : "runtime_not_live"
        : (remote ? (snapshot as { sessionFile?: string }).sessionFile : live?.sessionFile) !== target.sessionFile ? "runtime_session_file_mismatch"
        : snapshot.runtimeGeneration !== wait.runtimeGeneration ? "runtime_replaced" : null;
      if (remote) reason = remoteTrustFailure(target.deviceId) ?? reason;
      if (reason) Object.assign(readiness, { status: "blocked", reason, nextAction: "renew_ui_wait" });
    }
    return { ...wait, registered: true, ...(planSummary ? { planSummary } : {}), ...(checkpointSummary ? { checkpointSummary } : {}), readiness, continuationStatus: outbox.find(item => item.waitId === wait.id && !["cancelled", "processed"].includes(String(item.status)))?.status ?? null, evidenceSource: (wait.evidenceSource as string | undefined) ?? (wait.lastResult as Record<string, unknown> | undefined)?.evidenceSource ?? "unspecified" };
  };
  status.waits = (status.waits as Array<Record<string, unknown>>).map(wait => decorateWait(wait));
  status.terminalWaits = (Array.isArray(status.terminalWaits) ? status.terminalWaits as Array<Record<string, unknown>> : []).map(wait => decorateWait(wait, true));
  const scheduleRecords = [
    ...(Array.isArray(status.schedules) ? (status.schedules as Array<Record<string, unknown>>).filter(schedule => !["completed", "cancelled"].includes(String(schedule.status))) : []),
    ...(Array.isArray(status.terminalSchedules) ? status.terminalSchedules as Array<Record<string, unknown>> : []),
  ];
  status.schedules = scheduleRecords.map(schedule => {
    const scheduleOutbox = outbox.filter(item => item.scheduleId === schedule.id);
    const statusName = String(schedule.status);
    const blocked = statusName === "blocked" || scheduleOutbox.some(item => item.status === "unknown");
    const checkpointSummary = checkpointFor(schedule, schedule.owner, "scheduleId", ["completed", "cancelled"].includes(statusName));
    return {
      ...schedule,
      ...(checkpointSummary ? { checkpointSummary } : {}),
      registered: true,
      readiness: {
        driver: "reader",
        status: ["completed", "cancelled"].includes(statusName) ? "inactive" : blocked ? "blocked" : "ready",
        reason: blocked ? (schedule.blockedReason || "delivery_outcome_unknown") : statusName === "paused" ? "schedule_paused" : "reader_lifecycle_driven",
        nextAction: statusName === "active" ? "wait_for_trigger" : statusName === "paused" ? "resume_or_cancel" : "none",
      },
      continuationStatus: scheduleOutbox.find(item => !["cancelled", "processed"].includes(String(item.status)))?.status ?? null,
    };
  });
  delete status.peers;
  delete status.outbox;
  if (owner) {
    const waits = status.waits as Array<Record<string, unknown>>;
    const terminalWaits = status.terminalWaits as Array<Record<string, unknown>>;
    const allMatching = [...waits, ...terminalWaits].filter(wait => wait.id === filter.waitId);
    if (filter.waitId && allMatching.length > 0 && allMatching.some(wait => !isRecord(wait.owner) || !core.sameIdentity(wait.owner, owner))) throw new Error("wait owner mismatch");
    const ownWaits = waits.filter(wait => isRecord(wait.owner) && core.sameIdentity(wait.owner, owner));
    const ownTerminalWaits = terminalWaits.filter(wait => isRecord(wait.owner) && core.sameIdentity(wait.owner, owner));
    const ownPlans = (status.plans as Array<Record<string, unknown>>).filter(plan => isRecord(plan.owner) && core.sameIdentity(plan.owner, owner));
    return { deviceId: status.deviceId, channel: status.channel, revision: status.revision, updatedAt: status.updatedAt, waits: ownWaits, terminalWaits: ownTerminalWaits, plans: ownPlans, worker: status.worker };
  }
  return status;
}
function projectRegisteredWait(wait: Record<string, unknown>): Record<string, unknown> {
  const status = readPersistentWaitStatus({ waitId: wait.id });
  return (status.waits as Array<Record<string, unknown>>)[0]
  ?? (status.terminalWaits as Array<Record<string, unknown>>).find(candidate => candidate.id === wait.id)
  ?? redactWaitStatusRecord(wait);
}
export function claimPersistentOutbox(id: string, status: "in_flight" | "accepted" | "queued" | "unknown" | "processed" | "blocked" | "retrying" | "cancelled" = "accepted") {
  return core.claimOutbox(getSessionWaitStateRoot(), getSessionWaitChannel(), id, status);
}
export function recoverPersistentWaitState() {
  return core.recoverState(getSessionWaitStateRoot(), getSessionWaitChannel());
}
export function enqueueStructuredExternalTask(input: Record<string, unknown>) {
  return core.enqueueExternalTask(getSessionWaitStateRoot(), getSessionWaitChannel(), input);
}
export function listStructuredExternalTasks() {
  return core.listExternalTasks(getSessionWaitStateRoot(), getSessionWaitChannel());
}
export function recordStructuredExternalTaskResult(taskId: string, patch: Record<string, unknown>) {
  return core.updateExternalTask(getSessionWaitStateRoot(), getSessionWaitChannel(), taskId, patch);
}

/**
 * Persist wait semantics, not token/tool deltas. Safe lifecycle boundaries also
 * wake the coalesced owner drain; busy recipients have a bounded timer retry.
 * Only explicit result producers can assert task or acceptance success.
 */
export function persistSessionWaitEvent(event: {
  type: string;
  sessionId: string;
  runId?: string | null;
  sessionFile?: string | null;
  errorMessage?: string;
  toolCallId?: string;
  toolName?: string;
}): void {
  const mapped = event.type === "agent_settled"
    ? "turn_settled"
    : event.type === "prompt_error"
      ? "task_failed"
      : null;
  const drainBoundary = ["agent_end", "prompt_done", "compaction_end", "auto_compaction_end"].includes(event.type);
  if (!mapped && !drainBoundary) return;
  const notifyLifecycle = () => {
    if (!mapped) return;
    emitSessionWaitLifecycleEvent({
      type: mapped,
      sessionId: event.sessionId,
      ...(event.runId !== undefined ? { runId: event.runId } : {}),
      ...(event.sessionFile !== undefined ? { sessionFile: event.sessionFile } : {}),
      ...(event.errorMessage !== undefined ? { errorMessage: event.errorMessage } : {}),
    });
  };
  if (!existsSync(core.stateFile(getSessionWaitStateRoot(), getSessionWaitChannel()))) {
    notifyLifecycle();
    return;
  }
  if (!mapped) { scheduleLocalOwnerOutboxDrain(); return; }
  try {
    core.runtimeEvent(getSessionWaitStateRoot(), getSessionWaitChannel(), {
      id: event.runId ? core.sha256({ sessionId: event.sessionId, runId: event.runId, type: mapped }) : core.randomId("rpc-wait-"),
      type: mapped,
      identity: localWaitIdentity(event.sessionId, event.sessionFile),
      ...(event.runId ? { taskId: event.runId } : {}),
      ...(mapped === "task_failed" ? { reason: event.errorMessage || "Reader prompt error" } : {}),
      summary: event.toolName ? `${event.type}:${event.toolName}` : event.type,
      source: "rpc-manager",
    });
    scheduleLocalOwnerOutboxDrain();
  } catch (error) {
    console.error("[session-wait] lifecycle event persistence failed:", error instanceof Error ? error.message : String(error));
  } finally {
    // This is the in-process turn_settled boundary used by archive recovery;
    // persistence remains best-effort and cannot strand a safe busy retry.
    notifyLifecycle();
  }
}

export type SessionUiRequestEvent = {
  sessionId: string;
  sessionFile: string;
  runtimeGeneration: string;
  requestId: string;
  method: string;
  summary: string;
  waitId?: string;
};

/** Publish a native question, or replay the current snapshot to one new wait.
 * Targeted replay has its own durable ID so a previously observed request does
 * not disappear behind global event deduplication. Never use report_result.
 */
export function persistSessionUiRequestEvent(input: SessionUiRequestEvent) {
  const { sessionId, sessionFile, runtimeGeneration, requestId, method, summary, waitId } = input;
  const root = getSessionWaitStateRoot(); const channel = getSessionWaitChannel();
  if (!existsSync(core.stateFile(root, channel))) return { skipped: true, reason: "state_not_initialized" };
  const identity = localWaitIdentity(sessionId, sessionFile);
  const current = core.readState(root, channel);
  const subscriptions = Object.values(current.waits).filter(value => {
    const wait = value as Record<string, unknown>; const target = wait.target as SessionIdentity;
    return (!waitId || wait.id === waitId) && wait.condition === "ui_request" && ["waiting", "running", "retrying"].includes(String(wait.status))
      && target.deviceId === identity.deviceId && target.sessionId === sessionId;
  });
  if (!subscriptions.length) return { skipped: true, reason: "no_matching_ui_wait" };
  if (!sessionFile) throw new Error("ui_request identity.sessionFile is required for an active subscription");
  if (!subscriptions.some(value => (value as { target: SessionIdentity }).target.sessionFile === sessionFile)) return { skipped: true, reason: "ui_request_session_file_mismatch" };
  // Capture exact obsolete IDs now: a delayed old publication must never
  // invalidate a subscription registered later for a newer runtime.
  const supersededWaitIds = subscriptions.filter(value => {
    const wait = value as { id: string; target: SessionIdentity; runtimeGeneration: string };
    return wait.target.sessionFile === sessionFile && wait.runtimeGeneration !== runtimeGeneration;
  }).map(value => (value as { id: string }).id);
  const result = core.runtimeEvent(root, channel, {
    id: core.sha256({ type: "ui_request", sessionId, runtimeGeneration, requestId, ...(waitId ? { waitId } : {}) }),
    type: "ui_request", identity: localWaitIdentity(sessionId, sessionFile), runtimeGeneration, requestId, method, summary,
    source: "rpc-manager", ...(waitId ? { waitId } : {}), ...(supersededWaitIds.length ? { supersededWaitIds } : {}),
  });
  scheduleLocalOwnerOutboxDrain();
  return result;
}

/** A closed wrapper cannot carry a subscription into a restored runtime. */
export function invalidateSessionUiRequestWaits(input: {
  sessionId: string; sessionFile: string; runtimeGeneration: string; reason: "runtime_closed" | "runtime_replaced";
}) {
  const root = getSessionWaitStateRoot(); const channel = getSessionWaitChannel();
  if (!existsSync(core.stateFile(root, channel))) return { skipped: true, reason: "state_not_initialized" };
  const state = core.readState(root, channel);
  const matching = Object.values(state.waits).some(value => {
    const wait = value as { condition: string; target: SessionIdentity; runtimeGeneration: string };
    return wait.condition === "ui_request" && wait.target.sessionId === input.sessionId
      && (input.reason === "runtime_closed" ? wait.runtimeGeneration === input.runtimeGeneration : wait.runtimeGeneration !== input.runtimeGeneration);
  });
  if (!matching) return { skipped: true, reason: "no_matching_ui_wait" };
  return core.invalidateUiRequestWaits(root, channel, { identity: localWaitIdentity(input.sessionId, input.sessionFile), runtimeGeneration: input.runtimeGeneration, reason: input.reason });
}

export function projectWaitStatus(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  return value;
}
