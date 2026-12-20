import { isArchiveStatusTransportUnavailable, isSessionArchiveIntentView, type SessionActivityResponse, type SessionArchiveIntentView } from "./session-activity-types.ts";
import { sessionDisplayTitle } from "./session-display.ts";

function resolvedArchiveDisplayTitle(item: Pick<SessionArchiveIntentView, "session" | "sessionId" | "displayTitle">): string | undefined {
  if (item.session) {
    const candidate = sessionDisplayTitle(item.session).trim();
    if (candidate && candidate !== "(no messages)" && candidate !== item.sessionId) return candidate;
  }
  const existing = item.displayTitle?.trim();
  return existing && existing !== "(no messages)" && existing !== item.sessionId ? existing : undefined;
}

/** Preserve last-known work only for devices whose current archive state is unavailable. */
export function mergeArchiveIntentSnapshots(current: SessionActivityResponse, previous: unknown): SessionArchiveIntentView[] {
  const unavailable = new Map((current.archiveStatusUnavailable ?? []).map(({ deviceId, reason }) => [deviceId, reason]));
  const saved = Array.isArray(previous) ? previous.slice(0, 500).filter((item): item is SessionArchiveIntentView =>
    Boolean(item && typeof item.deviceId === "string" && isSessionArchiveIntentView(item, item.deviceId))) : [];
  const key = (item: SessionArchiveIntentView) => `${item.deviceId}\0${item.operationId}`;
  const savedByKey = new Map(saved.map((item) => [key(item), item]));
  const live = (current.archiveIntents ?? []).map((item) => {
    const currentTitle = resolvedArchiveDisplayTitle(item);
    if (currentTitle) return item.displayTitle === currentTitle ? item : { ...item, displayTitle: currentTitle };
    const label = savedByKey.get(key(item))?.displayTitle?.trim();
    return !label || label === "(no messages)" || label === item.sessionId ? item : { ...item, displayTitle: label };
  });
  const keys = new Set(live.map(key));
  const stale = saved.filter((item) => isArchiveStatusTransportUnavailable(unavailable.get(item.deviceId)) && !keys.has(key(item))).map((item) => ({ ...item, stale: true }));
  return [...live, ...stale];
}

/** Browser recovery keeps only a bounded label and operation identity, not session contents. */
export function archiveIntentSnapshot(intents: readonly SessionArchiveIntentView[]): SessionArchiveIntentView[] {
  return intents.slice(0, 500).map((item) => ({ operationId: item.operationId, sessionId: item.sessionId, deviceId: item.deviceId,
    phase: item.phase, revision: item.revision, createdAt: item.createdAt, updatedAt: item.updatedAt,
    ...(item.reason ? { reason: item.reason } : {}), ...(item.allowedActions ? { allowedActions: item.allowedActions } : {}), session: null,
    displayTitle: (resolvedArchiveDisplayTitle(item) ?? item.displayTitle ?? (item.session ? sessionDisplayTitle(item.session) : item.sessionId)).slice(0, 100),
    device: { id: item.deviceId, name: item.device.name }, ...(item.stale ? { stale: true } : {}) }));
}
