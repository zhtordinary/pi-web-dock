"use client";
import { createPortal } from "react-dom";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Network, X } from "lucide-react";
import { useI18n } from "@/hooks/useI18n";
import { formatRelativeTime } from "@/lib/i18n/format";
import { canCancel, canPause, canResume, evidenceSourceKey, readinessNextActionKey, readinessReasonKey, waitConditionKey, waitStatusKey } from "@/lib/session-wait-ui";
import { createWaitStatusRefresher, fetchAllSessionWaitStatus, postSessionWaitControl } from "@/lib/session-wait-client";
import { openReaderEventSource } from "@/lib/reader-events-client";
import { isActiveRelation, isActiveSchedule, mergeSessionRelationSnapshots, scheduleRelationGroups, sessionRelationGroups, type RelationIdentity, type SessionRelationSchedule, type SessionRelationSnapshot, type SessionRelationWait } from "@/lib/session-relations";

type Props = {
  sessionId?: string;
  peerId?: string;
  history?: boolean;
  onOpenSession?: (device: { id: string; name: string; url?: string }, sessionId: string) => void;
};
type PanelPosition = { top: number; left: number };
const controlStyle = { border: "1px solid var(--border)", borderRadius: 4, background: "var(--bg-panel)", color: "var(--text)", padding: "4px 8px", cursor: "pointer", fontSize: 12 };

export function SessionWaitPanel({ sessionId, peerId, history = false, onOpenSession }: Props) {
  const { t, locale } = useI18n();
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const suppressFocus = useRef(false);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshRef = useRef<ReturnType<typeof createWaitStatusRefresher<SessionRelationSnapshot>> | null>(null);
  const [snapshot, setSnapshot] = useState<SessionRelationSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [hovered, setHovered] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [operationError, setOperationError] = useState<string | null>(null);
  const [panelPosition, setPanelPosition] = useState<PanelPosition | null>(null);
  const open = history || hovered || pinned;
  const updatePanelPosition = useCallback(() => {
    const triggerElement = trigger.current;
    if (!triggerElement) return;
    const triggerRect = triggerElement.getBoundingClientRect();
    const panelRect = panelRef.current?.getBoundingClientRect();
    const width = panelRect?.width ?? 360;
    const height = panelRect?.height ?? 420;
    const viewportWidth = window.visualViewport?.width ?? window.innerWidth;
    const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
    const margin = 8;
    const left = Math.min(Math.max(margin, triggerRect.right - width), Math.max(margin, viewportWidth - width - margin));
    const below = triggerRect.bottom + 6;
    const top = below + height <= viewportHeight - margin || triggerRect.top - height - 6 < margin
      ? below
      : triggerRect.top - height - 6;
    setPanelPosition({ left, top: Math.min(Math.max(margin, top), Math.max(margin, viewportHeight - height - margin)) });
  }, []);

  useEffect(() => {
    const refresher = createWaitStatusRefresher(async signal => {
      const response = await fetchAllSessionWaitStatus(fetch, { signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json() as SessionRelationSnapshot;
    }, value => { setSnapshot(previous => mergeSessionRelationSnapshots(previous, value)); setError(null); }, reason => setError(reason instanceof Error ? reason.message : String(reason)));
    refreshRef.current = refresher;
    const source = openReaderEventSource(["waits_changed", "running", "peer_state"]);
    source.onopen = () => { void refresher.refresh(); };
    source.onmessage = ({ data }) => {
      try { if (JSON.parse(data).type !== "running") void refresher.refresh(); }
      catch (reason) { console.warn("[SessionWaitPanel] invalid notification:", reason); }
    };
    void refresher.refresh();
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void refresher.refresh(); }, 5000);
    return () => { source.close(); window.clearInterval(timer); refresher.dispose(); if (refreshRef.current === refresher) refreshRef.current = null; };
  }, []);

  const clearHoverTimer = () => { if (hoverTimer.current) clearTimeout(hoverTimer.current); hoverTimer.current = null; };
  const close = () => { clearHoverTimer(); setPinned(false); setHovered(false); };
  useEffect(() => () => { if (hoverTimer.current) clearTimeout(hoverTimer.current); }, []);
  useEffect(() => { setPinned(false); setHovered(false); setOperationError(null); }, [sessionId, peerId]);
  useEffect(() => {
    if (!open || history) return;
    const outside = (event: PointerEvent) => { const target = event.target as Node; if (!root.current?.contains(target) && !panelRef.current?.contains(target)) { setPinned(false); setHovered(false); } };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setPinned(false); setHovered(false); suppressFocus.current = document.activeElement !== trigger.current; trigger.current?.focus(); } };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
  }, [open, history]);
  useLayoutEffect(() => {
    if (!open || history) { setPanelPosition(null); return; }
    const frame = window.requestAnimationFrame(updatePanelPosition);
    const reposition = () => updatePanelPosition();
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => { window.cancelAnimationFrame(frame); window.removeEventListener("resize", reposition); window.removeEventListener("scroll", reposition, true); };
  }, [history, open, updatePanelPosition]);

  const deviceId = peerId ?? snapshot?.sources?.find(source => source.local)?.deviceId;
  const groups = sessionId && deviceId ? sessionRelationGroups(snapshot?.waits ?? [], { deviceId, sessionId }) : [];
  const scheduleGroups = sessionId && deviceId ? scheduleRelationGroups(snapshot?.schedules ?? [], { deviceId, sessionId }) : [];
  const count = new Set([...groups, ...scheduleGroups].map(group => JSON.stringify([group.peer.deviceId, group.peer.sessionId]))).size;
  const historicalWaitMap = new Map<string, SessionRelationWait>();
  for (const wait of snapshot?.terminalWaits ?? []) historicalWaitMap.set(`${wait.source?.deviceId}:${wait.id}`, wait);
  for (const wait of snapshot?.waits ?? []) if (!historicalWaitMap.has(`${wait.source?.deviceId}:${wait.id}`) && !isActiveRelation(wait)) historicalWaitMap.set(`${wait.source?.deviceId}:${wait.id}`, wait);
  const historical = [...historicalWaitMap.values()].sort((left, right) => Date.parse(right.updatedAt ?? right.createdAt ?? "") - Date.parse(left.updatedAt ?? left.createdAt ?? ""));
  const historicalSchedules = (snapshot?.schedules ?? []).filter(schedule => !isActiveSchedule(schedule)).sort((left, right) => Date.parse(right.createdAt ?? right.nextRunAt ?? "") - Date.parse(left.createdAt ?? left.nextRunAt ?? ""));
  const name = (identity?: RelationIdentity) => identity?.title || `${t("sessionRelation.unnamed")} #${identity?.sessionId.slice(0, 8) ?? "?"}`;
  const sourceFor = (identity: RelationIdentity) => snapshot?.sources?.find(source => source.deviceId === identity.deviceId);
  const openSession = (identity: RelationIdentity) => {
    const source = sourceFor(identity);
    if (!source || (!source.local && !source.url) || !onOpenSession) return;
    close(); onOpenSession({ id: source.deviceId, name: source.deviceName, url: source.url }, identity.sessionId);
  };
  const control = async (wait: SessionRelationWait, operation: "pause" | "resume" | "cancel") => {
    const refresher = refreshRef.current;
    setBusy(`${wait.source?.deviceId}:${wait.id}`); setOperationError(null);
    try {
      if (!wait.source?.deviceId || !snapshot?.channel) throw new Error("wait control identity is unavailable");
      const response = await postSessionWaitControl(wait.source.local ? null : wait.source.deviceId, { operation, waitId: wait.id, deviceId: wait.source.deviceId, channel: snapshot.channel });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      if (refreshRef.current === refresher) await refresher?.refresh();
    } catch (reason) { if (refreshRef.current === refresher) setOperationError(reason instanceof Error ? reason.message : String(reason)); }
    finally { if (refreshRef.current === refresher) setBusy(null); }
  };
  const controlSchedule = async (schedule: SessionRelationSchedule, operation: "pause_schedule" | "resume_schedule" | "cancel_schedule") => {
    const refresher = refreshRef.current;
    setBusy(`${schedule.source?.deviceId}:${schedule.id}`); setOperationError(null);
    try {
      if (!schedule.source?.deviceId || !snapshot?.channel) throw new Error("schedule control identity is unavailable");
      const response = await postSessionWaitControl(schedule.source.local ? null : schedule.source.deviceId, { operation, scheduleId: schedule.id, deviceId: schedule.source.deviceId, channel: snapshot.channel });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      if (refreshRef.current === refresher) await refresher?.refresh();
    } catch (reason) { if (refreshRef.current === refresher) setOperationError(reason instanceof Error ? reason.message : String(reason)); }
    finally { if (refreshRef.current === refresher) setBusy(null); }
  };
  const peerButton = (identity: RelationIdentity) => <button type="button" onClick={() => openSession(identity)} disabled={!onOpenSession || !sourceFor(identity)} title={`${identity.deviceId}:${identity.sessionId}`} className="text-left hover:underline focus-visible:outline active:translate-y-px" style={{ background: "none", border: 0, padding: 0, color: "var(--text)", font: "inherit", fontWeight: 600, overflowWrap: "anywhere", cursor: "pointer" }}>{name(identity)}</button>;
  const renderSchedule = (schedule: SessionRelationSchedule) => {
    const terminal = ["completed", "cancelled"].includes(schedule.status) && !schedule.continuationStatus;
    const operations = terminal ? [] : [
      ...(schedule.status === "active" ? ["pause_schedule" as const] : []),
      ...(["paused", "blocked"].includes(schedule.status) ? ["resume_schedule" as const] : []),
      ...(["active", "paused", "blocked"].includes(schedule.status) ? ["cancel_schedule" as const] : []),
    ];
    return <div key={`${schedule.source?.deviceId}:${schedule.id}`} data-session-schedule={schedule.id} style={{ marginTop: 8, fontSize: 12, lineHeight: 1.5 }}>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", color: "var(--text-muted)" }}>
        <span>{t(schedule.owner?.deviceId === schedule.target?.deviceId && schedule.owner?.sessionId === schedule.target?.sessionId ? "sessionSchedule.selfLoop" : "sessionSchedule.monitoring")}</span><span>·</span><span>{t(`sessionSchedule.mode.${schedule.mode}`)}</span><span>·</span><span>{schedule.stale || (error && !terminal) ? t("sessionRelation.unknown") : t(`sessionWait.status.${schedule.status}`)}</span>
      </div>
      <div style={{ color: "var(--text-dim)", marginTop: 3 }}>{schedule.nextRunAt ? `${t("sessionSchedule.nextRun")}: ${new Date(schedule.nextRunAt).toLocaleString(locale)}` : t("sessionSchedule.noNextRun")} · {schedule.runs ?? 0}/{schedule.maxRuns ?? 1}</div>
      <details style={{ marginTop: 4, color: "var(--text-dim)" }}>
        <summary style={{ cursor: "pointer", fontSize: 11 }}>{t("sessionRelation.details")}</summary>
        {operations.length > 0 && <div style={{ display: "flex", flexWrap: "wrap", gap: 6, paddingTop: 6 }}>
          {operations.map(operation => <button key={operation} type="button" style={controlStyle} disabled={Boolean(busy || error || schedule.stale || !schedule.source?.online || !schedule.source?.deviceId || !snapshot?.channel)} onClick={() => void controlSchedule(schedule, operation)}>{t(`sessionSchedule.${operation.replace("_schedule", "")}`)}</button>)}
        </div>}
        {!terminal && <div style={{ fontSize: 11, marginTop: 6 }}>{t("sessionWait.cancelScope")}</div>}
        {schedule.reason && <div style={{ marginTop: 4, overflowWrap: "anywhere" }}>{schedule.reason}</div>}
        {schedule.planSummary && <div data-session-plan-summary style={{ marginTop: 4 }}>{t("sessionWait.planSummary")}: {schedule.planSummary.currentNodeId ?? "?"} · {t("sessionWait.round")}: {schedule.planSummary.round ?? "?"}/{schedule.planSummary.maxRounds ?? "?"}</div>}
        {schedule.checkpointSummary && <div data-session-checkpoint-summary style={{ marginTop: 4 }}>{t("sessionWait.checkpointSummary")}: {schedule.checkpointSummary.phase} · {schedule.checkpointSummary.step} · {schedule.checkpointSummary.summary}</div>}
        <div style={{ marginTop: 4, overflowWrap: "anywhere", fontFamily: "var(--font-mono)" }}>{schedule.id}</div>
      </details>
    </div>;
  };
  const relationGroupsFor = (direction: "outgoing" | "incoming") => {
    const merged = new Map<string, { direction: "outgoing" | "incoming"; peer: RelationIdentity; waits: SessionRelationWait[]; schedules: SessionRelationSchedule[] }>();
    for (const group of [...groups, ...scheduleGroups].filter(candidate => candidate.direction === direction)) {
      const key = `${group.peer.deviceId}:${group.peer.sessionId}`;
      const current = merged.get(key) ?? { direction, peer: group.peer, waits: [], schedules: [] };
      current.waits.push(...group.waits); current.schedules.push(...(group.schedules ?? [])); merged.set(key, current);
    }
    return [...merged.values()];
  };
  const renderWait = (wait: SessionRelationWait, incoming = false) => {
    const terminal = ["completed", "cancelled"].includes(wait.status) && !wait.continuationStatus;
    const conditionKey = wait.condition && ["ui_request", "turn_settled", "task_completed", "acceptance_passed"].includes(wait.condition)
      ? waitConditionKey(wait.condition)
      : "sessionRelation.unknown";
    const readiness = wait.readiness;
    const readinessStatus = readiness && ["ready", "pending", "blocked", "inactive"].includes(readiness.status) ? readiness.status : "inactive";
    const readinessDriver = readiness?.driver && ["reader", "worker"].includes(readiness.driver) ? readiness.driver : undefined;
    const readinessReason = readiness ? t(readinessReasonKey(readiness.reason)) : "";
    const localizedReason = readinessReason === readinessReasonKey(readiness?.reason ?? "") ? t("sessionRelation.unknown") : readinessReason;
    const readinessNextAction = readiness?.nextAction && readiness.nextAction !== "none" ? t(readinessNextActionKey(readiness.nextAction)) : "";
    const localizedNextAction = readinessNextAction === readinessNextActionKey(readiness?.nextAction) ? t("sessionWait.next.unknown") : readinessNextAction;
    const operations = terminal ? [] : [
      ...(canPause(wait.status) ? ["pause" as const] : []),
      ...(canResume(wait.status) ? ["resume" as const] : []),
      ...((canCancel(wait.status) || (wait.status === "completed" && wait.continuationStatus)) ? ["cancel" as const] : []),
    ];
    return <div key={`${wait.source?.deviceId}:${wait.id}`} data-session-wait={wait.id} style={{ marginTop: 8, fontSize: 12, lineHeight: 1.5 }}>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", color: "var(--text-muted)" }}>
        <span>{wait.condition === "ui_request" ? incoming ? t("sessionRelation.monitorsMe") : t("sessionRelation.monitorPopup") : incoming && wait.condition && ["turn_settled", "task_completed", "acceptance_passed"].includes(wait.condition) ? t(`sessionRelation.incoming.${wait.condition}`) : t(conditionKey)}</span>
        <span>·</span>
        <span>{wait.stale || (error && !terminal) ? t("sessionRelation.unknown") : wait.status === "completed" && wait.continuationStatus ? t(`sessionRelation.delivery.${["unknown", "blocked"].includes(wait.continuationStatus) ? wait.continuationStatus : "pending"}`) : t(wait.condition === "ui_request" && wait.status === "waiting" ? "sessionRelation.listening" : waitStatusKey(wait.status))}</span>
        {wait.createdAt && <span>· {formatRelativeTime(wait.createdAt, locale)}</span>}
      </div>
      {readiness && !wait.stale && <div style={{ color: readinessStatus === "ready" ? "var(--text-dim)" : "var(--warning, #b45309)", marginTop: 3 }}>
        {t(`sessionWait.readiness.${readinessStatus}`)}{readiness.reason && readiness.reason !== "none" ? ` · ${localizedReason}` : ""}{readinessDriver ? ` · ${t(`sessionWait.driver.${readinessDriver}`)}` : ""}{readinessNextAction ? ` · ${t("sessionWait.actionLabel")}: ${localizedNextAction}` : ""}
      </div>}
      {wait.evidenceSource && <div style={{ color: "var(--text-dim)", marginTop: 3 }}>{t(evidenceSourceKey({ evidenceSource: wait.evidenceSource }))}</div>}
      {wait.planSummary && <div data-session-plan-summary style={{ color: "var(--text-dim)", marginTop: 3 }}>{t("sessionWait.planSummary")}: {wait.planSummary.currentNodeId ? `${t("sessionWait.currentNode")}: ${wait.planSummary.currentNodeId}` : ""} · {t("sessionWait.round")}: {wait.planSummary.round ?? "?"}/{wait.planSummary.maxRounds ?? "?"}</div>}
      {wait.checkpointSummary && <div data-session-checkpoint-summary style={{ color: "var(--text-dim)", marginTop: 3 }}>{t("sessionWait.checkpointSummary")}: {wait.checkpointSummary.phase} · {wait.checkpointSummary.step} · {wait.checkpointSummary.summary}</div>}
      <details style={{ marginTop: 4, color: "var(--text-dim)" }}>
        <summary style={{ cursor: "pointer", fontSize: 11 }}>{t("sessionRelation.details")}</summary>
        {operations.length > 0 && <div style={{ display: "flex", flexWrap: "wrap", gap: 6, paddingTop: 6 }}>
          {operations.map(operation => <button key={operation} type="button" style={controlStyle} disabled={Boolean(busy || error || wait.stale || !wait.source?.online || !wait.source?.deviceId || !snapshot?.channel)} onClick={() => void control(wait, operation)}>{t(`sessionWait.${operation}`)}</button>)}
        </div>}
        {!terminal && <div style={{ fontSize: 11, marginTop: 6 }}>{t("sessionWait.cancelScope")}</div>}
        {wait.reason && <div style={{ marginTop: 4, overflowWrap: "anywhere" }}>{wait.reason}</div>}
        <div style={{ marginTop: 4, overflowWrap: "anywhere", fontFamily: "var(--font-mono)" }}>{wait.id}</div>
      </details>
    </div>;
  };

  if (!history && count === 0) return null;
  const content = <>
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
      <strong style={{ fontSize: 13 }}>{t(history ? "sessionRelation.history" : "sessionRelation.title")}</strong>
      {!history && <button type="button" aria-label={t("i18n.close")} onClick={close} style={{ background: "none", border: 0, color: "var(--text-muted)", cursor: "pointer", padding: 4 }}><X size={14} /></button>}
    </div>
    {(error || operationError) && <div role="status" style={{ marginTop: 8, fontSize: 12, color: "var(--warning, #b45309)" }}>{t("sessionRelation.refreshFailed")}: {operationError ?? error}</div>}
    {history ? historical.length === 0 && historicalSchedules.length === 0 ? <p style={{ fontSize: 12, color: "var(--text-muted)" }}>{t("sessionRelation.noHistory")}</p> : <>{historical.map(wait => <div key={`${wait.source?.deviceId}:${wait.id}`} style={{ padding: "10px 0", borderTop: "1px solid var(--border)", marginTop: 8 }}>
      <div style={{ fontSize: 12, overflowWrap: "anywhere" }}>{wait.owner ? peerButton(wait.owner) : t("sessionRelation.unnamed")} → {wait.target ? peerButton(wait.target) : t("sessionRelation.unnamed")}</div>
      <div style={{ fontSize: 11, color: "var(--text-dim)" }}>{wait.owner?.deviceName ?? wait.owner?.deviceId} → {wait.target?.deviceName ?? wait.target?.deviceId}</div>
      {renderWait(wait)}
    </div>)}{historicalSchedules.map(schedule => <div key={`${schedule.source?.deviceId}:${schedule.id}`} style={{ padding: "10px 0", borderTop: "1px solid var(--border)", marginTop: 8 }}>
      <div style={{ fontSize: 12, overflowWrap: "anywhere" }}>{schedule.owner ? peerButton(schedule.owner) : t("sessionRelation.unnamed")} → {schedule.target ? peerButton(schedule.target) : t("sessionRelation.unnamed")}</div>
      {renderSchedule(schedule)}
    </div>)}</> : (["outgoing", "incoming"] as const).map(direction => {
      const rows = relationGroupsFor(direction);
      if (!rows.length) return null;
      return <section key={direction} aria-label={t(`sessionRelation.${direction}`)} style={{ marginTop: 14 }}>
        <div style={{ fontSize: 11, color: "var(--text-dim)", marginBottom: 8 }}>{t(`sessionRelation.${direction}`)} · {rows.length}</div>
        {rows.map(group => <div key={`${group.peer.deviceId}:${group.peer.sessionId}`} style={{ padding: "10px 0", borderTop: "1px solid var(--border)" }}>
          {peerButton(group.peer)}
          <div style={{ marginTop: 2, fontSize: 11, color: "var(--text-dim)" }}>{group.peer.deviceName ?? sourceFor(group.peer)?.deviceName ?? group.peer.deviceId} · #{group.peer.sessionId.slice(0, 8)}</div>
          {group.waits.map(wait => renderWait(wait, direction === "incoming"))}
          {group.schedules.map(schedule => renderSchedule(schedule))}
        </div>)}
      </section>;
    })}
  </>;
  if (history) return <div data-session-wait-history style={{ padding: 12 }}>{content}</div>;
  const relationPanel = open && typeof document !== "undefined" ? createPortal(
    <div
      ref={panelRef}
      id={id}
      role="dialog"
      aria-label={t("sessionRelation.title")}
      onMouseEnter={() => { clearHoverTimer(); setHovered(true); }}
      onMouseLeave={() => { clearHoverTimer(); hoverTimer.current = setTimeout(() => setHovered(false), 180); }}
      style={{
        position: "fixed",
        top: panelPosition?.top ?? 8,
        left: panelPosition?.left ?? 8,
        zIndex: 1200,
        width: 360,
        maxWidth: "min(360px, calc(100vw - 24px))",
        maxHeight: "min(420px, 65dvh)",
        overflowY: "auto",
        overscrollBehavior: "contain",
        background: "var(--bg-panel)",
        color: "var(--text)",
        border: "1px solid var(--border)",
        borderRadius: 8,
        boxShadow: "0 8px 24px color-mix(in srgb, var(--text) 10%, transparent)",
        padding: "12px 14px",
        pointerEvents: "auto",
        visibility: panelPosition ? "visible" : "hidden",
      }}
    >{content}</div>,
    document.body,
  ) : null;
  return <>
    <div ref={root} data-session-relations style={{ position: "relative", zIndex: 45, display: "flex", alignItems: "center", height: "100%", flexShrink: 0 }}
      onMouseEnter={() => { clearHoverTimer(); hoverTimer.current = setTimeout(() => setHovered(true), 250); }}
      onMouseLeave={() => { clearHoverTimer(); hoverTimer.current = setTimeout(() => setHovered(false), 180); }}
      onBlur={event => { const target = event.relatedTarget as Node | null; if (!root.current?.contains(target) && !panelRef.current?.contains(target)) setHovered(false); }}>
      <button ref={trigger} type="button" aria-haspopup="dialog" aria-expanded={open} aria-controls={id} onFocus={() => { if (suppressFocus.current) suppressFocus.current = false; else setHovered(true); }} onClick={() => { clearHoverTimer(); if (pinned) close(); else { setPinned(true); setHovered(true); } }} className="active:translate-y-px focus-visible:outline" style={{ ...controlStyle, pointerEvents: "auto", display: "inline-flex", alignItems: "center", gap: 6, color: "var(--text-muted)", minHeight: 32, padding: "5px 9px" }}>
        <Network size={14} aria-hidden="true" />{t("sessionRelation.title")} · {count}
      </button>
    </div>
    {relationPanel}
  </>;
}

export function SessionWaitHistory({ onOpenSession }: Pick<Props, "onOpenSession">) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return <details onToggle={event => setOpen(event.currentTarget.open)} style={{ borderTop: "1px solid var(--border)", color: "var(--text-muted)", fontSize: 12, flexShrink: 0, maxHeight: "45%", overflowY: "auto" }}>
    <summary style={{ padding: "8px 12px", cursor: "pointer" }}>{t("sessionRelation.history")}</summary>
    {open && <SessionWaitPanel history onOpenSession={onOpenSession} />}
  </details>;
}
