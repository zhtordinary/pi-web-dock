"use client";

import { useI18n } from "@/hooks/useI18n";
import type { QuestionnaireReceipt as Receipt } from "@/lib/inline-questionnaire";

export function QuestionnaireReceipt({ receipt }: { receipt: Receipt }) {
  const { t } = useI18n();
  if (receipt.cancelled) return <div role="status" style={{ margin: "8px auto", padding: "8px 12px", maxWidth: "var(--chat-content-max-width, 90%)", color: "var(--text-muted)", fontSize: 12 }}>{t("chat.inlineQuestionnaire.receiptCancelled")}</div>;
  return <details style={{ margin: "8px auto", padding: "8px 12px", maxWidth: "var(--chat-content-max-width, 90%)", border: "1px solid var(--border)", borderRadius: 8, background: "var(--bg-panel)", fontSize: 12 }}>
    <summary style={{ cursor: "pointer", color: "var(--text-muted)" }}>{t("chat.inlineQuestionnaire.receiptSubmitted", { count: receipt.answers.length })}</summary>
    <ol style={{ margin: "8px 0 0", paddingLeft: 20 }}>
      {receipt.answers.map((answer, index) => <li key={index} style={{ marginTop: 6 }}><strong style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{answer.question}</strong><div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{answer.answer || t("chat.inlineQuestionnaire.noSelection")}</div>{answer.notes && <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", color: "var(--text-muted)" }}>{t("chat.inlineQuestionnaire.note")}: {answer.notes}</div>}</li>)}
    </ol>
    {receipt.globalNote && <div style={{ marginTop: 8, whiteSpace: "pre-wrap", overflowWrap: "anywhere", color: "var(--text-muted)" }}>{t("chat.inlineQuestionnaire.note")}: {receipt.globalNote}</div>}
  </details>;
}
