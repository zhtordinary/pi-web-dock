import { localDeviceId } from "./activity-peers";
import { archiveIntentOwnerStatus, isStructuralBlockedReason, listSessionMoveIntents, subscribeArchiveIntents, type ArchiveIntent } from "./session-archive-intent";
import { archiveRecoveryRetryDelayMs, recoverArchiveIntent } from "./session-archive-recovery";
import { advanceArchiveIntent } from "./session-archive-coordinator";
import { retryArchiveIntent } from "./session-archive-retry";
import { recoverUnownedWaitingArchive } from "./session-archive-review";
import { registerSessionLivenessProvider } from "./session-liveness";
import { subscribeRpcSessionLifecycle } from "./rpc-manager";
import { subscribeSessionWaitLifecycleEvents } from "./session-waits";

const ARCHIVE_WAITING_RECHECK_MS = 5_000;

interface ArchiveRecoveryRuntime {
  closed: boolean;
  rerun: boolean;
  pending?: Promise<void>;
  recheckTimer?: ReturnType<typeof setTimeout>;
  liveness: Map<string, () => void>;
  unsubscribe: () => void;
  unsubscribeRpcLifecycle: () => void;
  unsubscribeIntents: () => void;
}

declare global { var __piArchiveRecoveryRuntime: ArchiveRecoveryRuntime | undefined }

function releaseAllLiveness(runtime: ArchiveRecoveryRuntime): void {
  for (const release of runtime.liveness.values()) release();
  runtime.liveness.clear();
}

function clearRecheckTimer(runtime: ArchiveRecoveryRuntime): void {
  if (!runtime.recheckTimer) return;
  clearTimeout(runtime.recheckTimer);
  runtime.recheckTimer = undefined;
}

function syncArchiveLiveness(runtime: ArchiveRecoveryRuntime, intents: readonly ArchiveIntent[]): void {
  if (runtime.closed) { releaseAllLiveness(runtime); return; }
  const needed = new Set<string>();
  for (const intent of intents) {
    if (intent.phase !== "waiting" || archiveIntentOwnerStatus(intent) !== "current") continue;
    if (intent.backgroundWork?.location === "local") needed.add(intent.backgroundWork.sessionId);
    for (const initial of intent.initialRuntimes ?? []) {
      if (initial.location === "local") needed.add(initial.sessionId);
    }
  }
  for (const [sessionId, release] of runtime.liveness) {
    if (needed.has(sessionId)) continue;
    release();
    runtime.liveness.delete(sessionId);
  }
  for (const sessionId of needed) {
    if (runtime.liveness.has(sessionId)) continue;
    runtime.liveness.set(sessionId, registerSessionLivenessProvider({
      name: "pi-web-session-move-pending",
      sessionId,
      isActive: () => true,
    }));
  }
}

function scheduleRecheckTimer(runtime: ArchiveRecoveryRuntime, delayMs: number): void {
  const timer = setTimeout(() => {
    if (runtime.recheckTimer === timer) runtime.recheckTimer = undefined;
    if (!runtime.closed) scheduleArchiveRecovery(runtime);
  }, delayMs);
  timer.unref?.();
  runtime.recheckTimer = timer;
}

function syncArchiveRecheck(runtime: ArchiveRecoveryRuntime, intents: readonly ArchiveIntent[]): void {
  clearRecheckTimer(runtime);
  if (runtime.closed) return;
  let delayMs: number | null = null;
  for (const intent of intents) {
    let candidate: number | null = null;
    if (intent.phase === "moving" || intent.phase === "verifying") {
      candidate = archiveRecoveryRetryDelayMs(intent);
    } else if (intent.phase === "waiting") {
      candidate = ARCHIVE_WAITING_RECHECK_MS;
    }
    if (candidate !== null && (delayMs === null || candidate < delayMs)) delayMs = candidate;
  }
  if (delayMs === null) return;
  scheduleRecheckTimer(runtime, delayMs);
}

function syncArchiveRuntimeState(runtime: ArchiveRecoveryRuntime, deviceId = localDeviceId()): void {
  if (runtime.closed) {
    clearRecheckTimer(runtime);
    releaseAllLiveness(runtime);
    return;
  }
  let intents: ArchiveIntent[];
  try { intents = listSessionMoveIntents(deviceId); }
  catch {
    // Preserve active liveness and arm a bounded fallback retry when the store is temporarily unavailable.
    if (!runtime.recheckTimer) scheduleRecheckTimer(runtime, ARCHIVE_WAITING_RECHECK_MS);
    return;
  }
  syncArchiveLiveness(runtime, intents);
  syncArchiveRecheck(runtime, intents);
}

/** Reconcile persisted archive intents across waiting, moving, verifying, and recoverable blocks. */
export async function recoverPendingArchives(deviceId: string): Promise<void> {
  for (const intent of listSessionMoveIntents(deviceId)) {
    if (intent.phase === "waiting" && archiveIntentOwnerStatus(intent) === "current") {
      await advanceArchiveIntent(deviceId, intent.operationId);
    } else if (intent.phase === "waiting" && archiveIntentOwnerStatus(intent) === "gone") {
      const resumed = await recoverUnownedWaitingArchive(deviceId, intent.operationId, intent.revision);
      if (resumed.intent) await advanceArchiveIntent(deviceId, intent.operationId);
    } else if (intent.phase === "blocked" && !intent.manifest && !isStructuralBlockedReason(intent.reason)) {
      const resumed = await retryArchiveIntent(deviceId, intent.operationId, intent.revision);
      if (resumed.intent) await advanceArchiveIntent(deviceId, intent.operationId);
    } else if (intent.phase === "moving" || intent.phase === "verifying") {
      await recoverArchiveIntent(deviceId, intent.operationId);
    }
  }
}

function scheduleArchiveRecovery(runtime: ArchiveRecoveryRuntime): void {
  if (runtime.closed) return;
  if (runtime.pending) { runtime.rerun = true; return; }
  runtime.pending = (async () => {
    do {
      runtime.rerun = false;
      try { await recoverPendingArchives(localDeviceId()); }
      catch (error) { console.error("[archive] recovery failed:", error instanceof Error ? error.message : String(error)); }
    } while (runtime.rerun && !runtime.closed);
  })().finally(() => {
    runtime.pending = undefined;
    syncArchiveRuntimeState(runtime);
    if (runtime.rerun && !runtime.closed) scheduleArchiveRecovery(runtime);
  });
}

export function initializeArchiveRecoveryRuntime(): void {
  if (globalThis.__piArchiveRecoveryRuntime) return;
  const runtime = {
    closed: false,
    rerun: false,
    liveness: new Map(),
    unsubscribe: () => {},
    unsubscribeRpcLifecycle: () => {},
    unsubscribeIntents: () => {},
  } as ArchiveRecoveryRuntime;
  runtime.unsubscribe = subscribeSessionWaitLifecycleEvents(event => {
    if (event.type === "turn_settled" || event.type === "task_failed") scheduleArchiveRecovery(runtime);
  });
  // Wake immediately on runtime destruction, extension barrier completion, or non-turn execution idle.
  runtime.unsubscribeRpcLifecycle = subscribeRpcSessionLifecycle(event => {
    if (event.type === "destroyed" || event.type === "archive_barrier_updated" || event.type === "execution_settled") {
      scheduleArchiveRecovery(runtime);
    }
  });
  runtime.unsubscribeIntents = subscribeArchiveIntents(() => syncArchiveRuntimeState(runtime));
  globalThis.__piArchiveRecoveryRuntime = runtime;
  // Startup recovery handles intents created before this process was ready;
  // subsequent retries wake on barrier/runtime events and bounded guard rechecks.
  scheduleArchiveRecovery(runtime);
}

export function closeArchiveRecoveryRuntime(): void {
  const runtime = globalThis.__piArchiveRecoveryRuntime;
  if (!runtime) return;
  runtime.closed = true;
  clearRecheckTimer(runtime);
  releaseAllLiveness(runtime);
  runtime.unsubscribe();
  runtime.unsubscribeRpcLifecycle();
  runtime.unsubscribeIntents();
  globalThis.__piArchiveRecoveryRuntime = undefined;
}
