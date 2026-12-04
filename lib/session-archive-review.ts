import { acquireSessionLifecycleLease } from "../bin/session-lifecycle-lease.cjs";
import { emitActivityEvent } from "./activity-events";
import { getRpcSession, getRpcSessionTree } from "./rpc-manager";
import { getPiSessionRoots, readSessionArchiveMembers } from "./session-archive";
import { adoptArchiveIntentAfterRestart, adoptArchiveIntentAfterReview, archiveIntentOwnerStatus, readArchiveIntent, type ArchiveIntent } from "./session-archive-intent";
import { readSiblingExecution } from "./session-channel-control";
import { resolveSessionPath } from "./session-reader";
import { getSessionBackgroundRunIds } from "./subagent-activity";
import { acquireStateWriteLock } from "./state-file-transaction";

async function adoptQuiescentIntent(deviceId: string, operationId: string, expectedRevision: number, mode: "review" | "restart"): Promise<{ intent?: ArchiveIntent; reason?: string }> {
  const roots = getPiSessionRoots();
  const releases: Array<() => void> = [];
  try {
    releases.push(acquireSessionLifecycleLease(roots.agentDir, `archive-intent:${operationId}`, "exclusive"));
    const intent = readArchiveIntent(operationId, deviceId);
    if (!intent || intent.revision !== expectedRevision) return { reason: "archive_revision_changed" };
    const owner = archiveIntentOwnerStatus(intent);
    if (intent.manifest || (mode === "review" ? intent.phase !== "blocked" : intent.phase !== "waiting")) return { reason: "archive_review_unavailable" };
    if (mode === "review" && owner === "alive") return { reason: "archive_owner_still_alive" };
    if (mode === "restart" && (owner !== "gone" || intent.backgroundWork || intent.initialRuntimes.length
      || (intent.reason !== undefined && intent.reason !== "archive_recovered_after_restart"))) return { reason: "archive_background_result_unknown" };
    releases.push(acquireSessionLifecycleLease(roots.agentDir, intent.sessionId, "exclusive"));
    const parent = await resolveSessionPath(intent.sessionId, { archived: false });
    if (!parent) return { reason: "archive_source_unavailable" };
    const members = readSessionArchiveMembers(parent, intent.sessionId);
    if (members.get(parent) !== intent.sessionId || new Set(members.values()).size !== members.size) return { reason: "archive_bundle_identity_changed" };
    const ids = [...members.values()].sort();
    for (const id of ids) if (id !== intent.sessionId) releases.push(acquireSessionLifecycleLease(roots.agentDir, id, "exclusive"));
    for (const path of [...members.keys()].sort()) releases.push(acquireStateWriteLock(path));
    if (getRpcSessionTree(parent).length || [...members].some(([path, id]) => getRpcSession(id)?.isAlive() || getSessionBackgroundRunIds({ id, path }).length)) {
      return { reason: "archive_writer_still_active" };
    }
    const sibling = await readSiblingExecution();
    if (!sibling.complete || ids.some((id) => Object.hasOwn(sibling.execution, id))) return { reason: "archive_writer_unconfirmed" };
    const latest = readSessionArchiveMembers(parent, intent.sessionId);
    if (latest.size !== members.size || [...members].some(([path, id]) => latest.get(path) !== id)) return { reason: "archive_bundle_identity_changed" };
    const next = await (mode === "review" ? adoptArchiveIntentAfterReview : adoptArchiveIntentAfterRestart)({ deviceId, operationId, expectedRevision });
    if (!next) return { reason: "archive_revision_changed" };
    emitActivityEvent({ kind: "session", sessionId: next.sessionId });
    return { intent: next };
  } catch (error) {
    if ((error as { code?: string }).code === "ELOCKED") return { reason: "archive_writer_still_active" };
    return { reason: "archive_review_unavailable" };
  } finally { for (const release of releases.reverse()) release(); }
}

/** Explicit review never resubmits the unknown paid request. */
export function reviewUnknownArchiveIntent(deviceId: string, operationId: string, expectedRevision: number) {
  return adoptQuiescentIntent(deviceId, operationId, expectedRevision, "review");
}

/** Only a known-empty admission can resume automatically after its owner exits. */
export function recoverUnownedWaitingArchive(deviceId: string, operationId: string, expectedRevision: number) {
  return adoptQuiescentIntent(deviceId, operationId, expectedRevision, "restart");
}
