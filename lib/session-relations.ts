export type RelationIdentity = { deviceId: string; sessionId: string; title?: string; deviceName?: string };
export type SessionPlanSummary = { currentNodeId?: string | null; round?: number | null; maxRounds?: number | null; handoffStatus?: string | null };
export type SessionCheckpointSummary = { checkpointId?: string; phase?: string; step?: string; status?: string; summary?: string; updatedAt?: string; recoveryState?: string };
export type WaitSource = { deviceId: string; deviceName: string; url?: string; local: boolean; online: boolean; error?: string };
export type SessionRelationWait = {
  id: string; status: string; condition?: string; createdAt?: string; updatedAt?: string; owner?: RelationIdentity; target?: RelationIdentity;
  readiness?: { driver?: string; status: string; reason: string; nextAction?: string }; continuationStatus?: string | null; evidenceSource?: string; reason?: string | null; lastEventId?: string | null; planSummary?: SessionPlanSummary; checkpointSummary?: SessionCheckpointSummary; source?: WaitSource; stale?: boolean;
};
export type SessionRelationSchedule = {
  id: string; status: string; mode: "interval" | "cron" | "at" | string; nextRunAt?: string | null;
  runs?: number; maxRuns?: number; createdAt?: string; owner?: RelationIdentity; target?: RelationIdentity;
  source?: WaitSource; reason?: string | null; skippedCount?: number; missedCount?: number; checkpointSummary?: SessionCheckpointSummary; planSummary?: SessionPlanSummary; stale?: boolean; continuationStatus?: string | null;
};
export type SessionRelationSnapshot = { waits: SessionRelationWait[]; terminalWaits?: SessionRelationWait[]; schedules?: SessionRelationSchedule[]; channel?: string; deviceId?: string; sources?: WaitSource[] };
export type SessionRelationGroup = { direction: "outgoing" | "incoming"; peer: RelationIdentity; waits: SessionRelationWait[]; schedules?: SessionRelationSchedule[] };

export function isActiveRelation(wait: SessionRelationWait): boolean {
  return wait.status !== "cancelled" && (wait.status !== "completed" || Boolean(wait.continuationStatus));
}
export function isActiveSchedule(schedule: SessionRelationSchedule): boolean {
  return schedule.status !== "cancelled" && (schedule.status !== "completed" || Boolean(schedule.continuationStatus));
}

export function scheduleRelationGroups(schedules: SessionRelationSchedule[], focus: RelationIdentity): SessionRelationGroup[] {
  const groups = new Map<string, SessionRelationGroup>();
  for (const schedule of schedules) {
    if (!isActiveSchedule(schedule)) continue;
    const ownerMatches = schedule.owner?.deviceId === focus.deviceId && schedule.owner.sessionId === focus.sessionId;
    const targetMatches = schedule.target?.deviceId === focus.deviceId && schedule.target.sessionId === focus.sessionId;
    if (!ownerMatches && !targetMatches) continue;
    const direction = ownerMatches ? "outgoing" : "incoming";
    const peer = ownerMatches ? schedule.target : schedule.owner;
    if (!peer) continue;
    const key = JSON.stringify([direction, peer.deviceId, peer.sessionId]);
    const group = groups.get(key) ?? { direction, peer, waits: [], schedules: [] };
    group.schedules?.push(schedule); groups.set(key, group);
  }
  return [...groups.values()];
}

export function sessionRelationGroups(waits: SessionRelationWait[], focus: RelationIdentity): SessionRelationGroup[] {
  const groups = new Map<string, SessionRelationGroup>();
  const seen = new Set<string>();
  for (const wait of waits) {
    const waitKey = JSON.stringify([wait.source?.deviceId, wait.id]);
    if (!isActiveRelation(wait) || seen.has(waitKey)) continue;
    seen.add(waitKey);
    const ownerMatches = wait.owner?.deviceId === focus.deviceId && wait.owner.sessionId === focus.sessionId;
    const targetMatches = wait.target?.deviceId === focus.deviceId && wait.target.sessionId === focus.sessionId;
    if (!ownerMatches && !targetMatches) continue;
    const direction = ownerMatches ? "outgoing" : "incoming";
    const peer = ownerMatches ? wait.target : wait.owner;
    if (!peer) continue;
    const key = JSON.stringify([direction, peer.deviceId, peer.sessionId]);
    const group = groups.get(key) ?? { direction, peer, waits: [] };
    group.waits.push(wait); groups.set(key, group);
  }
  return [...groups.values()];
}

/** Keep only last-known records from sources explicitly reported unavailable. */
export function mergeSessionRelationSnapshots(previous: SessionRelationSnapshot | null, next: SessionRelationSnapshot): SessionRelationSnapshot {
  const offline = new Map((next.sources ?? []).filter(source => !source.online).map(source => [source.deviceId, source]));
  const waitKeys = new Set(next.waits.map(wait => JSON.stringify([wait.source?.deviceId, wait.id])));
  const terminalWaits = next.terminalWaits ?? [];
  const terminalWaitKeys = new Set(terminalWaits.map(wait => JSON.stringify([wait.source?.deviceId, wait.id])));
  const scheduleKeys = new Set((next.schedules ?? []).map(schedule => JSON.stringify([schedule.source?.deviceId, schedule.id])));
  const staleWaits = (previous?.waits ?? []).filter(wait => wait.source && offline.has(wait.source.deviceId) && !waitKeys.has(JSON.stringify([wait.source.deviceId, wait.id]))).map(wait => ({ ...wait, stale: true, source: offline.get(wait.source!.deviceId) }));
  const staleTerminalWaits = (previous?.terminalWaits ?? []).filter(wait => wait.source && offline.has(wait.source.deviceId) && !terminalWaitKeys.has(JSON.stringify([wait.source.deviceId, wait.id]))).map(wait => ({ ...wait, stale: true, source: offline.get(wait.source!.deviceId) }));
  const staleSchedules = (previous?.schedules ?? []).filter(schedule => schedule.source && offline.has(schedule.source.deviceId) && !scheduleKeys.has(JSON.stringify([schedule.source.deviceId, schedule.id]))).map(schedule => ({ ...schedule, stale: true, source: offline.get(schedule.source!.deviceId) }));
  return {
    ...next,
    waits: [...next.waits, ...staleWaits],
    terminalWaits: [...terminalWaits, ...staleTerminalWaits],
    schedules: [...(next.schedules ?? []), ...staleSchedules],
  };
}
