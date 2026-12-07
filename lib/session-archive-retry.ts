import { acquireSessionLifecycleLease } from "../bin/session-lifecycle-lease.cjs";
import { emitActivityEvent } from "./activity-events";
import { getPiSessionRoots } from "./session-archive";
import { readArchiveIntent, reopenBlockedArchiveIntent, type ArchiveIntent } from "./session-archive-intent";

/** Reopen a blocked archive intent under the current process without resubmitting paid work. */
export async function retryArchiveIntent(deviceId: string, operationId: string, expectedRevision: number): Promise<{ intent?: ArchiveIntent; reason?: string }> {
  let release: () => void;
  try { release = acquireSessionLifecycleLease(getPiSessionRoots().agentDir, `archive-intent:${operationId}`, "exclusive"); }
  catch (error) {
    if ((error as { code?: string }).code === "ELOCKED") return { reason: "archive_retry_busy" };
    throw error;
  }
  try {
    const intent = readArchiveIntent(operationId, deviceId);
    if (!intent || intent.revision !== expectedRevision) return { reason: "archive_revision_changed" };
    if (intent.phase !== "blocked") return { reason: "archive_not_blocked" };
    const next = await reopenBlockedArchiveIntent({ deviceId, operationId, expectedRevision, reason: null });
    if (!next) return { reason: "archive_revision_changed" };
    emitActivityEvent({ kind: "session", sessionId: next.sessionId });
    return { intent: next };
  } finally { release(); }
}
