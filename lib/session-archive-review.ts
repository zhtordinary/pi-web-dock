import { acquireSessionLifecycleLease } from "../bin/session-lifecycle-lease.cjs";
import { emitActivityEvent } from "./activity-events";
import { getPiSessionRoots } from "./session-archive";
import { adoptArchiveIntentAfterRestart, archiveIntentOwnerStatus, readArchiveIntent, reopenBlockedArchiveIntent, type ArchiveIntent } from "./session-archive-intent";

/** Compatibility path for legacy review requests; reopens blocked intents without resubmitting paid work. */
export async function reviewUnknownArchiveIntent(deviceId: string, operationId: string, expectedRevision: number): Promise<{ intent?: ArchiveIntent; reason?: string }> {
  let release: () => void;
  try { release = acquireSessionLifecycleLease(getPiSessionRoots().agentDir, `archive-intent:${operationId}`, "exclusive"); }
  catch (error) {
    if ((error as { code?: string }).code === "ELOCKED") return { reason: "archive_retry_busy" };
    throw error;
  }
  try {
    const intent = readArchiveIntent(operationId, deviceId);
    if (!intent || intent.revision !== expectedRevision) return { reason: "archive_revision_changed" };
    if (intent.phase !== "blocked") return { reason: "archive_review_unavailable" };
    const next = await reopenBlockedArchiveIntent({ deviceId, operationId, expectedRevision, reason: "archive_manual_review_confirmed" });
    if (!next) return { reason: "archive_revision_changed" };
    emitActivityEvent({ kind: "session", sessionId: next.sessionId });
    return { intent: next };
  } finally { release(); }
}

/** Adopt any unowned waiting archive after its previous Reader process exited. */
export async function recoverUnownedWaitingArchive(deviceId: string, operationId: string, expectedRevision: number): Promise<{ intent?: ArchiveIntent; reason?: string }> {
  const roots = getPiSessionRoots();
  let release: () => void;
  try { release = acquireSessionLifecycleLease(roots.agentDir, `archive-intent:${operationId}`, "exclusive"); }
  catch (error) {
    if ((error as { code?: string }).code === "ELOCKED") return { reason: "archive_retry_busy" };
    throw error;
  }
  try {
    const intent = readArchiveIntent(operationId, deviceId);
    if (!intent || intent.revision !== expectedRevision) return { reason: "archive_revision_changed" };
    if (intent.manifest || intent.phase !== "waiting") return { reason: "archive_review_unavailable" };
    if (archiveIntentOwnerStatus(intent) !== "gone") return { reason: "archive_owner_still_alive" };
    const next = await adoptArchiveIntentAfterRestart({ deviceId, operationId, expectedRevision });
    if (!next) return { reason: "archive_revision_changed" };
    emitActivityEvent({ kind: "session", sessionId: next.sessionId });
    return { intent: next };
  } finally { release(); }
}
