import type { ContinueUiState } from "@/hooks/useContinueController";
import type { TranslationParams } from "@/lib/i18n/types";

type Translate = (key: string, params?: TranslationParams) => string;

type RetryInfo = {
  attempt: number;
  maxAttempts: number;
  errorMessage?: string;
};

export function ChatInputRecoveryStatus({
  retryInfo,
  continueUi,
  t,
}: {
  retryInfo?: RetryInfo | null;
  continueUi?: ContinueUiState | null;
  t: Translate;
}) {
  return (
    <>
      {retryInfo && (
        <div
          role="status"
          aria-live="polite"
          style={{
            marginBottom: 8, padding: "6px 10px",
            background: "rgba(234,179,8,0.08)", border: "1px solid rgba(234,179,8,0.25)",
            borderRadius: 6, fontSize: 12, color: "rgba(180,130,0,0.9)",
            display: "flex", alignItems: "flex-start", gap: 6, lineHeight: 1.4,
            overflowWrap: "anywhere",
          }}
        >
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, marginTop: 2 }}>
            <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
            <path d="M3 3v5h5" />
          </svg>
          <span>
            {t("chat.retrying", { attempt: retryInfo.attempt, max: retryInfo.maxAttempts })}
            {retryInfo.errorMessage && <span style={{ display: "block", opacity: 0.7 }}>{retryInfo.errorMessage}</span>}
          </span>
        </div>
      )}
      {continueUi && continueUi.kind !== "idle" && continueUi.kind !== "running" && !retryInfo && continueUi.errorText && (
        <div
          role="alert"
          aria-live="polite"
          style={{
            marginBottom: 8, padding: "6px 10px",
            background: "rgba(239,68,68,0.07)",
            border: "1px solid rgba(239,68,68,0.25)",
            borderRadius: 6, fontSize: 12,
            color: "#b91c1c",
            lineHeight: 1.4,
            overflowWrap: "anywhere",
          }}
        >
          {continueUi.errorText}
        </div>
      )}
    </>
  );
}
