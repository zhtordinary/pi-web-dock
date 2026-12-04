"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { sessionDisplayTitle } from "@/lib/session-display";
import { isSessionArchiveIntentView, type SessionArchiveIntentView } from "@/lib/session-activity-types";

export function useLocalArchiveIntents() {
  const [intents, setIntents] = useState<SessionArchiveIntentView[]>([]);
  const [unavailable, setUnavailable] = useState(false);
  const sequence = useRef(0);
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
        return row;
      });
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
      const body = await response.json().catch(() => null) as { error?: string } | null;
      if (!response.ok) {
        setMessage(response.status >= 500 ? t("archivePending.changeUnknown") : `${t(action === "cancel" ? "archivePending.cancelBlocked" : action === "retry" ? "archivePending.retryBlocked" : "archivePending.reviewBlocked")}: ${body?.error ?? response.status}`);
      }
      onChanged();
    } catch { setMessage(t("archivePending.changeUnknown")); onChanged(); }
    finally { setBusy(null); }
  };
  return <section aria-label={t("archivePending.title")} style={{ padding: "8px 14px", borderBottom: "1px solid var(--border)" }}>
    <div style={{ fontSize: 11, fontWeight: 650, color: "var(--text-muted)", marginBottom: 6 }}>{t("archivePending.title")} · {intents.length}</div>
    {intents.map((intent) => {
      const unknown = intent.phase === "blocked" && /unknown|unconfirmed|interrupted|requires_confirmation/.test(intent.reason ?? "");
      const status = intent.stale ? t("archivePending.offline") : intent.phase === "blocked" ? t(unknown ? "archivePending.unknown" : "archivePending.blocked") : t("archivePending.waiting");
      const detail = intent.reason === "archive_sibling_upgrade_required" ? t("archivePending.siblingUpgrade") : intent.reason;
      return <div key={`${intent.deviceId}:${intent.operationId}`} style={{ display: "flex", alignItems: "center", gap: 8, padding: "4px 0", fontSize: 12 }}>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{intent.session ? sessionDisplayTitle(intent.session) : intent.displayTitle ?? intent.sessionId}</div>
          <div style={{ color: intent.phase === "blocked" ? "var(--warning, #d97706)" : "var(--text-muted)", fontSize: 11 }} title={intent.reason}>{status}{intent.device.name ? ` · ${intent.device.name}` : ""}{detail ? ` · ${detail}` : ""}</div>
        </div>
        {intent.phase === "blocked" && !unknown && <button type="button" disabled={busy !== null || intent.stale} onClick={() => void change(intent, "retry")}>{busy?.operationId === intent.operationId && busy.action === "retry" ? t("archivePending.retrying") : t("archivePending.retry")}</button>}
        {unknown && <button type="button" disabled={busy !== null || intent.stale} onClick={() => void change(intent, "review")}>{busy?.operationId === intent.operationId && busy.action === "review" ? t("archivePending.reviewing") : t("archivePending.review")}</button>}
        <button type="button" disabled={busy !== null || intent.stale || intent.phase === "moving" || intent.phase === "verifying"} onClick={() => void change(intent, "cancel")}>{busy?.operationId === intent.operationId && busy.action === "cancel" ? t("archivePending.cancelling") : t("archivePending.cancel")}</button>
      </div>;
    })}
    {message && <div role="status" style={{ color: "var(--warning, #d97706)", fontSize: 11 }}>{message}</div>}
  </section>;
}
