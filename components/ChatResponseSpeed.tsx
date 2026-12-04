"use client";

import { Zap } from "lucide-react";
import { useId } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { FastModeSelection, FastModeStatus, ResponseSpeed, ResponseSpeedCapabilities } from "@/lib/fast-mode";
import { ReaderFloatingSelect, type ReaderFloatingSelectProps } from "./ReaderFloatingSelect";

const labels = { standard: "chat.standardMode", fast: "chat.fastMode", ultrafast: "chat.ultrafastMode" } as const;
const standardSpeeds = ["standard", "fast"] as const;
const allSpeeds: readonly ResponseSpeed[] = [...standardSpeeds, "ultrafast"];

export function ResponseSpeedSelect({ value = "default", onChange, capabilities, defaultLabel, label, disabled, mixed, ...props }: {
  value?: FastModeSelection;
  mixed?: boolean;
  onChange: (value: FastModeSelection) => void;
  capabilities?: ResponseSpeedCapabilities;
  defaultLabel?: string;
  label?: string;
} & Pick<ReaderFloatingSelectProps, "disabled" | "containerStyle" | "triggerStyle">) {
  const { t } = useI18n();
  const options = [
    ...(mixed ? [{ value: "mixed", label: t("pluginModels.mixed"), disabled: true }] : []),
    { value: "default", label: defaultLabel ?? t("chat.fastModeUseModelDefault") },
    ...allSpeeds.filter((mode) => mode === value || (mode === "ultrafast" ? capabilities?.ultrafastSupported : capabilities?.fastModeSupported))
      .map((mode) => ({
        value: mode,
        label: t(labels[mode]),
        menuLabel: mode === "ultrafast" && capabilities?.ultrafastSupported
          ? <span>{t(labels[mode])}<small style={{ display: "block", color: "var(--text-muted)", whiteSpace: "normal" }}>{t("chat.ultrafastCostWarning")}</small></span>
          : t(labels[mode]),
        disabled: mode === "ultrafast" ? !capabilities?.ultrafastSupported : !capabilities?.fastModeSupported,
      })),
  ];
  return <ReaderFloatingSelect {...props} appearance="field" value={mixed ? "mixed" : value} options={options}
    ariaLabel={label ?? t("chat.responseSpeed")} disabled={disabled || (!mixed && !capabilities?.fastModeSupported && value === "default")}
    onChange={(next) => onChange(next as FastModeSelection)} />;
}

export function ChatResponseSpeed({ status, onChange }: {
  status: FastModeStatus;
  onChange: (mode: FastModeSelection) => void;
}) {
  const { t } = useI18n();
  const warningId = useId();
  const defaultMode = status.defaultMode ?? (status.mode === "default" && status.enabled ? "fast" : "standard");
  const selectedMode = status.mode === "default" || (status.mode === "ultrafast" && !status.ultrafastSupported)
    ? defaultMode : status.mode;
  return (
    <>
      <div role="group" aria-label={t("chat.responseSpeed")} aria-describedby={status.ultrafastSupported ? warningId : undefined}
        style={{ display: "flex", gap: 4, padding: 4, borderBottom: "1px solid var(--border)" }}>
        {(status.ultrafastSupported ? allSpeeds : standardSpeeds).map((mode) => {
          const active = selectedMode === mode;
          const disabled = mode === "fast" && !status.supported;
          const label = t(labels[mode]);
          return (
            <button key={mode} type="button" aria-pressed={active} disabled={disabled}
              title={active && status.mode === "default" ? t("chat.fastModeUseModelDefault") : label}
              onClick={() => { if (mode !== status.mode) onChange(mode); }}
              style={{
                display: "flex", alignItems: "center", justifyContent: "center", gap: 5,
                flex: "1 1 0", minWidth: 0, padding: "6px 8px", border: "none", borderRadius: 6,
                background: active ? "var(--bg-selected)" : "transparent",
                color: active ? "var(--text)" : mode === "standard" ? "var(--text-muted)" : "var(--warning, #f59e0b)",
                cursor: disabled ? "not-allowed" : "pointer", opacity: disabled ? 0.5 : 1,
                fontSize: 12, fontWeight: active ? 600 : 500,
              }}>
              {mode === "fast" && <Zap size={12} strokeWidth={2} aria-hidden="true" />}
              <span>{label}</span>
            </button>
          );
        })}
      </div>
      {status.mode !== "default" && (
        <button type="button" onClick={() => onChange("default")}
          style={{ width: "100%", padding: "5px 8px", border: "none", borderBottom: "1px solid var(--border)",
            background: "none", color: "var(--text-muted)", fontSize: 11, cursor: "pointer", textAlign: "left" }}>
          {t("chat.fastModeUseModelDefault")}
        </button>
      )}
      {status.ultrafastSupported && (
        <p id={warningId} style={{ margin: 0, padding: "5px 8px", borderBottom: "1px solid var(--border)", fontSize: 11, color: "var(--text-muted)" }}>
          {t("chat.ultrafastCostWarning")}
        </p>
      )}
    </>
  );
}
