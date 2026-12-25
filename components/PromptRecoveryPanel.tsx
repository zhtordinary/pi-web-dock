"use client";

import { useI18n } from "@/hooks/useI18n";
import type { PromptRecoveryEntry } from "@/hooks/useAgentSession";
import { DismissButton } from "./DismissButton";

type Props = {
  entries: PromptRecoveryEntry[];
  error: string | null;
  onRetry: (id: string) => void;
  onRestore: (id: string) => void;
  onCheck: (id: string) => void;
  onDismiss: (id: string) => void;
  onDismissAll: () => void;
  onDismissError: () => void;
  compact?: boolean;
};

const promptRecoveryButtonStyle: React.CSSProperties = {
  minHeight: 30,
  padding: "4px 8px",
  border: "1px solid var(--border)",
  borderRadius: 5,
  background: "transparent",
  color: "var(--text-muted)",
  cursor: "pointer",
  fontSize: 11,
  whiteSpace: "nowrap",
};

export function PromptRecoveryPanel({ entries, error, onRetry, onRestore, onCheck, onDismiss, onDismissAll, onDismissError, compact = false }: Props) {
  const { t } = useI18n();
  const actionable = entries.filter((entry) => entry.error || entry.foreign || entry.needsAssignment || entry.phase === "rejected");
  if (!error && actionable.length === 0) return null;

  const visibleEntries = actionable.slice(0, 3);
  const hiddenCount = actionable.length - visibleEntries.length;
  const title = actionable.length === 1
    ? t("chat.promptRecoveryTitleOne")
    : t("chat.promptRecoveryTitleMany", { count: actionable.length });

  return (
    <div
      role={error ? "alert" : "status"}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 8,
        padding: compact ? "8px 10px" : "10px 12px",
        border: "1px solid var(--border)",
        borderRadius: 8,
        background: "var(--bg-panel)",
        color: "var(--text-muted)",
        fontSize: 12,
        lineHeight: 1.45,
      }}
    >
      <div style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
        <div style={{ minWidth: 0, flex: 1 }}>
          <strong style={{ display: "block", color: "var(--text)", fontSize: 12 }}>{actionable.length > 0 ? title : t("chat.promptRecoveryErrorTitle")}</strong>
          {actionable.length > 0 && <div>{t("chat.promptRecoveryBody")}</div>}
          {error && <div role="alert" style={{ marginTop: actionable.length > 0 ? 4 : 0, color: "var(--error)", overflowWrap: "anywhere" }}>{error}</div>}
        </div>
        <DismissButton onClick={onDismissAll} title={t("chat.promptRecoveryDismissAll")} />
      </div>

      {visibleEntries.length > 0 && (
        <div role="list" style={{ display: "grid", gap: 6 }}>
          {visibleEntries.map((entry) => {
            const status = entry.phase === "rejected"
              ? t("chat.promptRejectedSaved")
              : entry.needsAssignment
                ? t("chat.promptRecoveryAssignment")
                : entry.error
                  ? t("chat.promptRecoveryFailed")
                  : t("chat.promptRecoveryUnconfirmed");
            const action = entry.phase === "rejected"
              ? { label: t("chat.promptRestoreSaved"), onClick: () => onRestore(entry.id) }
              : entry.needsAssignment
                ? { label: t("chat.promptCheckAssignment"), onClick: () => onCheck(entry.id) }
                : entry.error
                  ? { label: t("chat.promptRetrySaved"), onClick: () => onRetry(entry.id) }
                  : entry.foreign && entry.phase === "saved"
                    ? { label: t("chat.promptSendSaved"), onClick: () => onRetry(entry.id) }
                    : null;
            return (
              <div key={entry.id} role="listitem" style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, padding: "5px 0", borderTop: "1px solid var(--border)" }}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ color: "var(--text)" }}>{status}</div>
                  {entry.preview && <div style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text-dim)" }}>{t("chat.promptRecoveryPreview", { preview: entry.preview })}</div>}
                </div>
                {action && <button type="button" onClick={action.onClick} style={promptRecoveryButtonStyle}>{action.label}</button>}
                <DismissButton onClick={() => onDismiss(entry.id)} title={t("chat.promptRecoveryDismiss")} />
              </div>
            );
          })}
        </div>
      )}

      {hiddenCount > 0 && <div style={{ color: "var(--text-dim)" }}>{t("chat.promptRecoveryMore", { count: hiddenCount })}</div>}
      {error && <button type="button" onClick={onDismissError} style={{ ...promptRecoveryButtonStyle, alignSelf: "flex-start" }}>{t("chat.close")}</button>}
    </div>
  );
}
