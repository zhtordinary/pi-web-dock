import { localDeviceId } from "./activity-peers";
import { archiveIntentOwnerStatus, listArchiveIntents } from "./session-archive-intent";
import { recoverArchiveIntent } from "./session-archive-recovery";
import { advanceArchiveIntent } from "./session-archive-coordinator";
import { recoverUnownedWaitingArchive } from "./session-archive-review";

interface ArchiveRecoveryRuntime {
  timer?: ReturnType<typeof setTimeout>;
  closed: boolean;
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

export function initializeArchiveRecoveryRuntime(): void {
  if (globalThis.__piArchiveRecoveryRuntime) return;
  const runtime: ArchiveRecoveryRuntime = { closed: false };
  globalThis.__piArchiveRecoveryRuntime = runtime;
  const run = async () => {
    try { await recoverPendingArchives(localDeviceId()); }
    catch (error) { console.error("[archive] recovery failed:", error instanceof Error ? error.message : String(error)); }
    finally {
      if (!runtime.closed) {
        runtime.timer = setTimeout(() => { void run(); }, 5_000);
        runtime.timer.unref?.();
      }
    }
  };
  void run();
}

export function closeArchiveRecoveryRuntime(): void {
  const runtime = globalThis.__piArchiveRecoveryRuntime;
  if (!runtime) return;
  runtime.closed = true;
  if (runtime.timer) clearTimeout(runtime.timer);
  globalThis.__piArchiveRecoveryRuntime = undefined;
}
