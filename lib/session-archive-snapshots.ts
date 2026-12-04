import { isSessionArchiveIntentView, type SessionActivityResponse, type SessionArchiveIntentView } from "./session-activity-types.ts";
import { sessionDisplayTitle } from "./session-display.ts";

/** Preserve last-known work only for devices whose current archive state is unavailable. */
export function mergeArchiveIntentSnapshots(current: SessionActivityResponse, previous: unknown): SessionArchiveIntentView[] {
  const unavailable = new Set(current.archiveStatusUnavailable ?? []);
  const saved = Array.isArray(previous) ? previous.slice(0, 500).filter((item): item is SessionArchiveIntentView =>
    Boolean(item && typeof item.deviceId === "string" && isSessionArchiveIntentView(item, item.deviceId))) : [];
  const key = (item: SessionArchiveIntentView) => `${item.deviceId}\0${item.operationId}`;
  const savedByKey = new Map(saved.map((item) => [key(item), item]));
  const live = (current.archiveIntents ?? []).map((item) => {
    const label = savedByKey.get(key(item))?.displayTitle;
    return item.session || item.displayTitle || !label ? item : { ...item, displayTitle: label };
  });
  const keys = new Set(live.map(key));
  const stale = saved.filter((item) => unavailable.has(item.deviceId) && !keys.has(key(item))).map((item) => ({ ...item, stale: true }));
  return [...live, ...stale];
}

/** Browser recovery keeps only a bounded label and operation identity, not session contents. */
export function archiveIntentSnapshot(intents: readonly SessionArchiveIntentView[]): SessionArchiveIntentView[] {
  return intents.slice(0, 500).map((item) => ({ operationId: item.operationId, sessionId: item.sessionId, deviceId: item.deviceId,
    phase: item.phase, revision: item.revision, createdAt: item.createdAt, updatedAt: item.updatedAt,
    ...(item.reason ? { reason: item.reason } : {}), session: null,
    displayTitle: (item.displayTitle ?? (item.session ? sessionDisplayTitle(item.session) : item.sessionId)).slice(0, 100),
    device: { id: item.deviceId, name: item.device.name }, ...(item.stale ? { stale: true } : {}) }));
}
