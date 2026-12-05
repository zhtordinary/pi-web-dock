import { localDeviceId } from "./activity-peers";
import { archiveIntentOwnerStatus, listArchiveIntents } from "./session-archive-intent";
import { recoverArchiveIntent } from "./session-archive-recovery";
import { advanceArchiveIntent } from "./session-archive-coordinator";
import { recoverUnownedWaitingArchive } from "./session-archive-review";
import { subscribeSessionWaitLifecycleEvents } from "./session-waits";

interface ArchiveRecoveryRuntime {
  closed: boolean;
  rerun: boolean;
  pending?: Promise<void>;
  unsubscribe: () => void;
}

declare global { var __piArchiveRecoveryRuntime: ArchiveRecoveryRuntime | undefined }

/** Block uncertain pre-move work and reconcile only persisted move manifests. */
export async function recoverPendingArchives(deviceId: string): Promise<void> {
  for (const intent of listArchiveIntents(deviceId)) {
    if (intent.phase === "waiting" && archiveIntentOwnerStatus(intent) === "current") {
      await advanceArchiveIntent(deviceId, intent.operationId);
    } else if (intent.phase === "waiting" && archiveIntentOwnerStatus(intent) === "gone") {
      const resumed = await recoverUnownedWaitingArchive(deviceId, intent.operationId, intent.revision);
      if (resumed.intent) await advanceArchiveIntent(deviceId, intent.operationId);
      else await recoverArchiveIntent(deviceId, intent.operationId);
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
    if (runtime.rerun && !runtime.closed) scheduleArchiveRecovery(runtime);
  });
}

export function initializeArchiveRecoveryRuntime(): void {
  if (globalThis.__piArchiveRecoveryRuntime) return;
  const runtime = { closed: false, rerun: false, unsubscribe: () => {} } as ArchiveRecoveryRuntime;
  runtime.unsubscribe = subscribeSessionWaitLifecycleEvents(event => {
    if (event.type === "turn_settled" || event.type === "task_failed") scheduleArchiveRecovery(runtime);
  });
  globalThis.__piArchiveRecoveryRuntime = runtime;
  // Startup recovery handles intents created before this process was ready;
  // subsequent busy retries use the native agent_settled → turn_settled event.
  scheduleArchiveRecovery(runtime);
}

export function closeArchiveRecoveryRuntime(): void {
  const runtime = globalThis.__piArchiveRecoveryRuntime;
  if (!runtime) return;
  runtime.closed = true;
  runtime.unsubscribe();
  globalThis.__piArchiveRecoveryRuntime = undefined;
}
