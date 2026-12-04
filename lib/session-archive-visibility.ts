import type { ArchiveIntent } from "./session-archive-intent";
import type { SessionInfo } from "./types";

/** Keep the complete pending bundle out of both active and completed lists. */
export function pendingArchiveSessionIds(intents: readonly ArchiveIntent[], sessions: readonly SessionInfo[]): Set<string> {
  const ids = new Set(intents.flatMap((intent) => [intent.sessionId, ...(intent.manifest?.members.map((member) => member.id) ?? [])]));
  for (let changed = true; changed;) {
    changed = false;
    for (const session of sessions) {
      if ((session.relation?.kind === "side" || session.relation?.kind === "subagent")
        && ids.has(session.relation.parentSessionId) && !ids.has(session.id)) {
        ids.add(session.id);
        changed = true;
      }
    }
  }
  return ids;
}
