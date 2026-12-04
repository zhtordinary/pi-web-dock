import { acquireSessionLifecycleLease } from "../bin/session-lifecycle-lease.cjs";
import { emitActivityEvent } from "./activity-events";
import { getPiSessionRoots } from "./session-archive";
import { archiveIntentOwnerStatus, readArchiveIntent, transitionArchiveIntent, type ArchiveIntent } from "./session-archive-intent";

/** Recheck saved evidence without resubmitting an unknown paid request. */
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
    if (!intent.manifest && (intent.backgroundWork || /unknown|unconfirmed|interrupted|requires_confirmation/.test(intent.reason ?? "")
      || archiveIntentOwnerStatus(intent) !== "current")) return { reason: "archive_background_result_unknown" };
    const next = await transitionArchiveIntent({ deviceId, operationId, expectedRevision, phase: intent.manifest ? "verifying" : "waiting", reason: null });
    if (!next) return { reason: "archive_revision_changed" };
    emitActivityEvent({ kind: "session", sessionId: next.sessionId });
    return { intent: next };
  } finally { release(); }
}
