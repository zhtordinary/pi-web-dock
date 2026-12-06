"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Archive, AlertTriangle } from "lucide-react";
import { useI18n } from "@/hooks/useI18n";
import { sessionDisplayTitle } from "@/lib/session-display";
import { isSessionArchiveIntentView, type SessionArchiveIntentView } from "@/lib/session-activity-types";

function meaningfulArchiveTitle(intent: Pick<SessionArchiveIntentView, "session" | "sessionId" | "displayTitle">): string | undefined {
  if (intent.session) {
    const candidate = sessionDisplayTitle(intent.session).trim();
    if (candidate && candidate !== "(no messages)" && candidate !== intent.sessionId) return candidate;
  }
  const saved = intent.displayTitle?.trim();
  return saved && saved !== "(no messages)" && saved !== intent.sessionId ? saved : undefined;
}

export function useLocalArchiveIntents() {
  const [intents, setIntents] = useState<SessionArchiveIntentView[]>([]);
  const [unavailable, setUnavailable] = useState(false);
  const sequence = useRef(0);
  const savedTitles = useRef(new Map<string, string>());
  const refresh = useCallback(async () => {
    const current = ++sequence.current;
    try {
      const response = await fetch("/api/session-archive-intents?scope=normal", { cache: "no-store", signal: AbortSignal.timeout(12_000) });
      if (!response.ok) throw new Error("unavailable");
      const body = await response.json() as { intents?: unknown };
      if (!Array.isArray(body.intents)) throw new Error("invalid response");
      const rows = body.intents.map((value: unknown) => {
        if (!value || typeof value !== "object") throw new Error("invalid intent");
        const item = value as { deviceId?: unknown };
        if (typeof item.deviceId !== "string") throw new Error("invalid device");
        const row = { ...item, device: { id: item.deviceId, name: "" } };
        if (!isSessionArchiveIntentView(row, item.deviceId)) throw new Error("invalid intent");
        const label = meaningfulArchiveTitle(row) ?? savedTitles.current.get(row.operationId);
        if (label) savedTitles.current.set(row.operationId, label);
        return label && !row.displayTitle ? { ...row, displayTitle: label } : row;
      });
      const activeIds = new Set(rows.map((row) => row.operationId));
      for (const id of savedTitles.current.keys()) if (!activeIds.has(id)) savedTitles.current.delete(id);
      if (sequence.current === current) { setIntents(rows); setUnavailable(false); }
    } catch { if (sequence.current === current) setUnavailable(true); }
  }, []);
  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void refresh(); }, 15_000);
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    window.addEventListener("pi-archive-intents-changed", onFocus);
    return () => { sequence.current++; window.clearInterval(timer); window.removeEventListener("focus", onFocus); window.removeEventListener("pi-archive-intents-changed", onFocus); };
  }, [refresh]);
  return { intents, unavailable, refresh };
}

export function ArchivePendingGroup({ intents, localDeviceId, onChanged }: {
  intents: SessionArchiveIntentView[];
  localDeviceId?: string;
  onChanged: () => void;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState<{ operationId: string; action: "cancel" | "retry" | "review" } | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  if (!intents.length) return null;

  const change = async (intent: SessionArchiveIntentView, action: "cancel" | "retry" | "review") => {
    if (action === "review" && !window.confirm(t("archivePending.reviewConfirm"))) return;
    setBusy({ operationId: intent.operationId, action });
    setMessage(null);
    const remote = localDeviceId && intent.deviceId !== localDeviceId;
    const url = remote ? `/api/remote/session-archive-intents?peer=${encodeURIComponent(intent.deviceId)}` : "/api/session-archive-intents";
    try {
      const response = await fetch(url, { method: action === "cancel" ? "DELETE" : action === "retry" ? "PATCH" : "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ operationId: intent.operationId, revision: intent.revision,
          ...(action === "review" ? { confirmation: "unknown-paid-result-reviewed-v1" } : {}) }), signal: AbortSignal.timeout(15_000) });
      await response.json().catch(() => null);
      if (!response.ok) {
        setMessage(response.status >= 500 ? t("archivePending.changeUnknown") : t(action === "cancel" ? "archivePending.cancelBlocked" : action === "retry" ? "archivePending.retryBlocked" : "archivePending.reviewBlocked"));
      }
      onChanged();
      window.dispatchEvent(new Event("pi-archive-intents-changed"));
    } catch { setMessage(t("archivePending.changeUnknown")); onChanged(); window.dispatchEvent(new Event("pi-archive-intents-changed")); }
    finally { setBusy(null); }
  };

  return <section aria-label={t("archivePending.title")} style={{ margin: "8px 10px", padding: "10px 12px", border: "1px solid var(--border)", borderRadius: 10, background: "var(--bg-panel, var(--bg))", boxShadow: "0 1px 2px rgba(0,0,0,0.06)" }}>
    <header style={{ display: "flex", alignItems: "center", gap: 9 }}>
      <span aria-hidden="true" style={{ display: "grid", placeItems: "center", width: 28, height: 28, flexShrink: 0, borderRadius: 8, background: "var(--bg-hover)", color: "var(--accent)" }}>
        <Archive size={14} strokeWidth={1.9} />
      </span>
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0, fontSize: 13, fontWeight: 650, lineHeight: 1.2 }}>
          <span>{t("archivePending.title")}</span>
          <span style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", minWidth: 20, height: 20, padding: "0 6px", borderRadius: 10, background: "var(--bg-hover)", color: "var(--text-muted)", fontSize: 11, fontVariantNumeric: "tabular-nums" }}>{intents.length}</span>
        </div>
        <div style={{ marginTop: 3, color: "var(--text-muted)", fontSize: 11, lineHeight: 1.45 }}>{t("archivePending.subtitle")}</div>
      </div>
    </header>

    <div style={{ marginTop: 8 }}>
      {intents.map((intent, index) => {
        const unknown = intent.phase === "blocked" && /unknown|unconfirmed|interrupted|requires_confirmation/.test(intent.reason ?? "");
        const status = intent.stale ? t("archivePending.offline") : intent.phase === "blocked" ? t(unknown ? "archivePending.unknown" : "archivePending.blocked") : t("archivePending.waiting");
        const detail = intent.reason === "archive_sibling_upgrade_required" ? t("archivePending.siblingUpgrade") : null;
        const title = meaningfulArchiveTitle(intent) ?? (intent.session ? sessionDisplayTitle(intent.session) : intent.sessionId);
        const displayTitle = title === "(no messages)" ? t("archivePending.untitled") : title;
        const statusColor = intent.stale ? "var(--text-dim)" : intent.phase === "blocked" ? "var(--warning, #d97706)" : "var(--accent)";
        const disabledCancel = busy !== null || Boolean(intent.stale) || intent.phase === "moving" || intent.phase === "verifying";
        const disabledPrimary = busy !== null || Boolean(intent.stale);
        const buttonStyle = (primary = false, disabled = false): React.CSSProperties => ({
          minHeight: 28, padding: "0 9px", border: primary ? "1px solid var(--accent)" : "1px solid var(--border)", borderRadius: 7,
          background: primary ? "var(--accent)" : "var(--bg)", color: primary ? "#fff" : "var(--text-muted)", fontSize: 11, fontWeight: 600,
          lineHeight: 1.2, whiteSpace: "nowrap", cursor: disabled ? "default" : "pointer", opacity: disabled ? 0.55 : 1,
        });
        return <article key={`${intent.deviceId}:${intent.operationId}`} style={{ display: "flex", alignItems: "flex-start", flexWrap: "wrap", gap: 10, padding: "10px 0", borderTop: index === 0 ? "1px solid var(--border)" : "1px solid var(--border-subtle, var(--border))" }}>
          <div style={{ minWidth: 170, flex: "1 1 170px" }}>
            <div style={{ display: "flex", alignItems: "flex-start", gap: 8, minWidth: 0 }}>
              <span aria-hidden="true" style={{ width: 8, height: 8, marginTop: 4, flexShrink: 0, borderRadius: "50%", background: statusColor, boxShadow: `0 0 0 3px ${intent.phase === "blocked" ? "rgba(217,119,6,0.12)" : "rgba(59,130,246,0.12)"}` }} />
              <div style={{ minWidth: 0, flex: 1 }}>
                <div title={status} style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 12.5, fontWeight: 600, lineHeight: 1.3 }}>{displayTitle}</div>
                <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 6, marginTop: 5, color: statusColor, fontSize: 11, lineHeight: 1.35 }}>
                  <span>{status}</span>
                  {intent.device.name && <span style={{ color: "var(--text-dim)" }}>· {intent.device.name}</span>}
                </div>
              </div>
            </div>
            {detail && <div style={{ display: "flex", alignItems: "flex-start", gap: 6, margin: "7px 0 0 16px", padding: "6px 8px", borderRadius: 6, background: "var(--bg-hover)", color: "var(--text-muted)", fontSize: 11, lineHeight: 1.45 }}>
              <AlertTriangle size={13} strokeWidth={1.9} aria-hidden="true" style={{ flexShrink: 0, marginTop: 1, color: "var(--warning, #d97706)" }} />
              <span>{detail}</span>
            </div>}
          </div>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", flexWrap: "wrap", gap: 6, flex: "0 0 auto", marginLeft: "auto" }}>
            {intent.phase === "blocked" && !unknown && <button type="button" disabled={disabledPrimary} onClick={() => void change(intent, "retry")} style={buttonStyle(false, disabledPrimary)}>{busy?.operationId === intent.operationId && busy.action === "retry" ? t("archivePending.retrying") : t("archivePending.retry")}</button>}
            {unknown && <button type="button" disabled={disabledPrimary} onClick={() => void change(intent, "review")} style={buttonStyle(true, disabledPrimary)}>{busy?.operationId === intent.operationId && busy.action === "review" ? t("archivePending.reviewing") : t("archivePending.review")}</button>}
            {!unknown && <button type="button" disabled={disabledCancel} onClick={() => void change(intent, "cancel")} style={buttonStyle(false, disabledCancel)}>{busy?.operationId === intent.operationId && busy.action === "cancel" ? t("archivePending.cancelling") : t("archivePending.cancel")}</button>}
          </div>
        </article>;
      })}
    </div>
    {message && <div role="status" style={{ marginTop: 8, paddingTop: 8, borderTop: "1px solid var(--border)", color: "var(--warning, #d97706)", fontSize: 11, lineHeight: 1.45 }}>{message}</div>}
  </section>;
}
