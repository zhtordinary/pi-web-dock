"use client";

import { Zap } from "lucide-react";
import { useI18n } from "@/hooks/useI18n";
import type { FastModeSelection, FastModeStatus, ResponseSpeedCapabilities } from "@/lib/fast-mode";
import { ReaderFloatingSelect, type ReaderFloatingSelectProps } from "./ReaderFloatingSelect";

const labels = { standard: "chat.standardMode", fast: "chat.fastMode" } as const;
const standardSpeeds = ["standard", "fast"] as const;

type VisibleSpeed = (typeof standardSpeeds)[number];

function visibleSpeed(mode: FastModeSelection | undefined): FastModeSelection {
  return mode === "fast" ? "fast" : mode === "ultrafast" ? "fast" : mode ?? "default";
}

export function ResponseSpeedSelect({ value = "default", onChange, capabilities, defaultLabel, label, disabled, mixed, ...props }: {
  value?: FastModeSelection;
  mixed?: boolean;
  onChange: (value: FastModeSelection) => void;
  capabilities?: ResponseSpeedCapabilities;
  defaultLabel?: string;
  label?: string;
} & Pick<ReaderFloatingSelectProps, "disabled" | "containerStyle" | "triggerStyle">) {
  const { t } = useI18n();
  const selectedValue = visibleSpeed(value);
  const options = [
    ...(mixed ? [{ value: "mixed", label: t("pluginModels.mixed"), disabled: true }] : []),
    { value: "default", label: defaultLabel ?? t("chat.fastModeUseModelDefault") },
    ...standardSpeeds.filter((mode) => mode === selectedValue || mode === "standard" || capabilities?.fastModeSupported)
      .map((mode) => ({
        value: mode,
        label: t(labels[mode]),
        disabled: mode === "fast" && capabilities?.fastModeSupported === false,
      })),
  ];
  return <ReaderFloatingSelect {...props} appearance="field" value={mixed ? "mixed" : selectedValue} options={options}
    ariaLabel={label ?? t("chat.responseSpeed")} disabled={disabled || (!mixed && !capabilities?.fastModeSupported && value === "default")}
    onChange={(next) => onChange(next as FastModeSelection)} />;
}

export function ChatResponseSpeed({ status, onChange, hideUnavailable = false }: {
  status: FastModeStatus;
  onChange: (mode: FastModeSelection) => void;
  hideUnavailable?: boolean;
}) {
  const { t } = useI18n();
  const effectiveMode = status.mode === "ultrafast"
    ? "fast"
    : status.mode === "default" ? status.defaultMode ?? "standard" : status.mode;
  const selectedMode: VisibleSpeed = effectiveMode === "fast" ? "fast" : "standard";
  const unavailable = selectedMode === "fast" && !status.supported;
  return (
    <>
      <div role="group" aria-label={t("chat.responseSpeed")}
        style={{ display: "flex", gap: 4, padding: 4, borderBottom: "1px solid var(--border)" }}>
        {standardSpeeds.filter((mode) => !hideUnavailable || mode !== "fast" || status.supported).map((mode) => {
          const active = selectedMode === mode;
          const disabled = mode === "fast" && !status.supported;
          const label = t(labels[mode]);
          return (
            <button key={mode} type="button" aria-pressed={active} disabled={disabled}
              title={label}
              onClick={() => { if (mode !== effectiveMode) onChange(mode); }}
              style={{
                display: "flex", alignItems: "center", justifyContent: "center", gap: 5,
                flex: "1 1 0", minWidth: 0, padding: "6px 8px", border: "none", borderRadius: 6,
                background: active ? "var(--bg-selected)" : "transparent",
                color: mode === "standard" ? (active ? "var(--text)" : "var(--text-muted)") : "var(--warning, #f59e0b)",
                cursor: disabled ? "not-allowed" : "pointer", opacity: disabled ? 0.5 : 1,
                fontSize: 12, fontWeight: active ? 600 : 500,
              }}>
              {mode === "fast" && <Zap size={12} strokeWidth={2} aria-hidden="true" />}
              <span>{label}</span>
            </button>
          );
        })}
      </div>
      {unavailable && <p role="status" style={{ margin: 0, padding: "5px 8px", fontSize: 11, color: "var(--text-muted)" }}>{t("chat.speedSelectionUnavailable")}</p>}
    </>
  );
}

export function ChatResponseSpeedMenu({ status, onChange }: {
  status: FastModeStatus;
  onChange: (mode: FastModeSelection) => void;
  model?: { provider: string; modelId: string } | null;
  sessionId?: string | null;
  remotePeer?: string | null;
}) {
  return <ChatResponseSpeed status={status} onChange={onChange} />;
}
