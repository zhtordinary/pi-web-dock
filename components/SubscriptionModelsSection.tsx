"use client";

import { useEffect, useId, useRef, useState, type PointerEvent } from "react";
import { GripVertical } from "lucide-react";
import { useI18n } from "@/hooks/useI18n";
import { getModelResponseSpeedSelection } from "@/lib/fast-mode";
import type { EnabledModelsProviderView, EnabledModelsView } from "@/lib/enabled-models";
import {
  moveSubscriptionModel,
  orderSubscriptionModels,
  seedSubscriptionModelPreference,
  type SubscriptionModelPreference,
  type SubscriptionModelPreferences,
} from "@/lib/subscription-model-preferences";
import { filterEnabledModels } from "./enabled-models-helpers";
import { ConfigButton, ConfigSwitch } from "./SettingsUi";
import { ResponseSpeedSelect } from "./ChatResponseSpeed";
import { ModelContextWindow, type ModelContextSettings } from "./ModelContextWindow";
import { ReaderFloatingSelect } from "./ReaderFloatingSelect";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export interface SubscriptionSettings {
  preferences: SubscriptionModelPreferences;
  disabled: boolean;
  onChange: (provider: string, preference: SubscriptionModelPreference) => void;
}

export function SubscriptionModelsSection({ provider, view, settings, contextSettings, catalog, onImportModels, importingModels, importError, importedModelsCount }: {
  provider: EnabledModelsProviderView;
  view: EnabledModelsView;
  settings: SubscriptionSettings;
  contextSettings?: ModelContextSettings;
  catalog: { refreshing: boolean; note: string | null; refresh: () => void };
  onImportModels?: () => void;
  importingModels?: boolean;
  importError?: string | null;
  importedModelsCount?: number | null;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [dragged, setDragged] = useState<{ id: string; target: string | null } | null>(null);
  const gesture = useRef<{ id: string; pointerId: number; x: number; y: number; currentX: number; currentY: number; active: boolean; frame: number | null } | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const noteId = useId();
  const importNoteId = `${noteId}-import`;
  const catalogNoteId = `${noteId}-catalog`;
  const showDefaultSettings = Boolean(contextSettings?.onDefaultsChange);
  useEffect(() => () => {
    if (gesture.current?.frame != null) cancelAnimationFrame(gesture.current.frame);
    gesture.current = null;
  }, []);
  const preference = settings.preferences[provider.id];
  const models = orderSubscriptionModels(provider.models.map((model) => ({
    ...model,
    enabled: preference ? !preference.disabled.includes(model.id) : model.enabled,
  })), preference);
  const shown = filterEnabledModels(models, query);
  const totalEnabled = view.providers.reduce((total, item) => {
    const saved = settings.preferences[item.id];
    return total + (saved ? item.models.filter((model) => !saved.disabled.includes(model.id)).length : item.enabledCount);
  }, 0);
  const enabledCount = models.filter((model) => model.enabled).length;
  const ensurePreference = () => preference ?? seedSubscriptionModelPreference(provider.id, provider.models, view.patterns ?? []);
  const setEnabled = (ids: readonly string[], enabled: boolean) => {
    const base = ensurePreference();
    const disabled = new Set(base.disabled);
    for (const id of ids) {
      if (enabled) disabled.delete(id);
      else disabled.add(id);
    }
    settings.onChange(provider.id, { ...base, disabled: [...disabled] });
  };
  const move = (id: string, target: string, after: boolean) => {
    const base = ensurePreference();
    const next = moveSubscriptionModel(models, base, id, target, after);
    if (next !== base) settings.onChange(provider.id, next);
  };
  const enabledModels = models.filter((model) => model.enabled);
  const enabledShown = shown.filter((model) => model.enabled);
  const disabledShown = shown.filter((model) => !model.enabled);
  const targetAt = (x: number, y: number) => {
    const list = listRef.current;
    if (!list) return null;
    const row = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-subscription-model-id]");
    if (row && list.contains(row)) return row.dataset.subscriptionModelId ?? null;
    for (const candidate of list.querySelectorAll<HTMLElement>("[data-subscription-model-id]")) {
      const rect = candidate.getBoundingClientRect();
      if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
        return candidate.dataset.subscriptionModelId ?? null;
      }
    }
    return null;
  };
  const updateDrag = () => {
    const current = gesture.current;
    const list = listRef.current;
    if (!current || !list || !current.active) return;
    current.frame = null;
    const rect = list.getBoundingClientRect();
    const inside = current.currentX >= rect.left && current.currentX <= rect.right
      && current.currentY >= rect.top && current.currentY <= rect.bottom;
    const step = !inside ? 0 : current.currentY < rect.top + 24 ? -8 : current.currentY > rect.bottom - 24 ? 8 : 0;
    const before = list.scrollTop;
    list.scrollTop += step;
    const target = targetAt(current.currentX, current.currentY);
    const nextTarget = target === current.id ? null : target;
    setDragged((previous) => previous?.id === current.id && previous.target === nextTarget
      ? previous : { id: current.id, target: nextTarget });
    if (step && list.scrollTop !== before) current.frame = requestAnimationFrame(updateDrag);
  };
  const pointerMove = (event: PointerEvent<HTMLButtonElement>) => {
    const current = gesture.current;
    if (!current || current.pointerId !== event.pointerId) return;
    if (!current.active && Math.hypot(event.clientX - current.x, event.clientY - current.y) < 5) return;
    current.active = true;
    current.currentX = event.clientX;
    current.currentY = event.clientY;
    event.preventDefault();
    if (current.frame == null) updateDrag();
  };
  const pointerFinish = (event: PointerEvent<HTMLButtonElement>, commit: boolean) => {
    const current = gesture.current;
    if (!current || current.pointerId !== event.pointerId) return;
    gesture.current = null;
    if (current.frame != null) cancelAnimationFrame(current.frame);
    setDragged(null);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    const target = commit && current.active ? targetAt(event.clientX, event.clientY) : null;
    if (target && target !== current.id) {
      move(current.id, target, enabledModels.findIndex((model) => model.id === current.id) < enabledModels.findIndex((model) => model.id === target));
    }
  };
  return (
    <div className="enabled-models-section">
      <div className="enabled-models-header">
        <span className="enabled-models-title">{t("models.enabledSection")}</span>
        <span className="enabled-models-count">{t("models.enabledCount", { enabled: enabledCount, total: models.length })}</span>
        <ConfigButton size="small" disabled={settings.disabled || disabledShown.length === 0} onClick={() => setEnabled(disabledShown.map((model) => model.id), true)}>
          {shown.length === models.length ? t("models.enableAll") : t("models.enableShown")}
        </ConfigButton>
        <ConfigButton size="small" disabled={settings.disabled || enabledShown.length === 0 || totalEnabled - enabledShown.length < 1} onClick={() => setEnabled(enabledShown.map((model) => model.id), false)}>
          {shown.length === models.length ? t("models.disableAll") : t("models.disableShown")}
        </ConfigButton>
        {onImportModels && <ConfigButton size="small" disabled={settings.disabled || importingModels || catalog.refreshing || provider.modelImportSupported === false}
          aria-describedby={provider.modelImportSupported === false ? importNoteId : undefined} title={t("models.managedRefreshHint")} onClick={onImportModels}>
          {importingModels ? t("models.managedRefreshing") : t("models.managedRefresh")}
        </ConfigButton>}
        <ConfigButton size="small" disabled={settings.disabled || catalog.refreshing || importingModels || provider.catalogRefreshSupported === false}
          aria-describedby={provider.catalogRefreshSupported === false ? catalogNoteId : undefined} title={t("models.refreshCatalogHint")} onClick={catalog.refresh}>
          {catalog.refreshing ? t("models.refreshingCatalog") : t("models.refreshCatalog")}
        </ConfigButton>
      </div>
      {onImportModels && <div className="enabled-models-note">{t("models.managedRefreshHint")}</div>}
      <div className="enabled-models-note">{t("models.refreshCatalogHint")}</div>
      {onImportModels && provider.modelImportSupported === false && <div id={importNoteId} className="enabled-models-note">{t("models.managedRefreshUnsupported")}</div>}
      {provider.catalogRefreshSupported === false && <div id={catalogNoteId} className="enabled-models-note">{t("models.catalogUnsupported")}</div>}
      {importError && <div className="enabled-models-error">{importError}</div>}
      {importedModelsCount !== undefined && importedModelsCount !== null && <div className="enabled-models-note">{t("models.managedImported", { count: importedModelsCount })}</div>}
      <div id={`${noteId}-drag`} className="enabled-models-note">{t("models.subscriptionSaveHint")}</div>
      {totalEnabled <= 1 && <div id={`${noteId}-last`} className="enabled-models-note">{t("models.enabledLastModel")}</div>}
      {catalog.note && (catalog.note !== "models.catalogUnsupported" || provider.catalogRefreshSupported !== false) && <div className="enabled-models-note">{t(catalog.note)}</div>}
      {models.length > 8 && (
        <input value={query} onChange={(event) => setQuery(event.target.value)}
          placeholder={t("models.enabledFilterPlaceholder", { count: models.length })}
          aria-label={t("models.enabledFilter")} className="enabled-models-filter" />
      )}
      {contextSettings && <div id={noteId} className="enabled-models-note">{t("models.contextOverrideHelp")}</div>}
      <div className="enabled-models-subscription-table">
        <div ref={listRef} className={`enabled-models-list enabled-models-subscription-list ${contextSettings ? "has-context" : "no-context"} ${showDefaultSettings ? "has-defaults" : "no-defaults"}`}>
          <div className={`enabled-models-subscription-head ${contextSettings ? "has-context" : "no-context"} ${showDefaultSettings ? "has-defaults" : "no-defaults"}`}>
            <span aria-hidden="true" />
            <span>{t("i18n.model")}</span>
            {contextSettings && <span>{t("models.contextWindowColumn")}</span>}
            {showDefaultSettings && <span>{t("models.defaultResponseSpeed")}</span>}
            {showDefaultSettings && <span>{t("models.defaultThinkingLevel")}</span>}
            <span>{t("models.enabledHeader")}</span>
          </div>
          {shown.length === 0 ? <div className="enabled-models-empty">{t("models.enabledNoMatches")}</div> : shown.map((model) => {
          const position = enabledModels.findIndex((item) => item.id === model.id);
          const sourcePosition = enabledModels.findIndex((item) => item.id === dragged?.id);
          const rawOverride = contextSettings?.overrides?.[model.id];
          const override = isRecord(rawOverride) ? rawOverride : undefined;
          const contextValue = override?.contextWindow;
          const speedModel = {
            id: model.id,
            provider: provider.id,
            api: model.api,
            samplingParams: isRecord(override?.samplingParams) ? override.samplingParams : undefined,
          };
          const responseSpeed = override?.samplingParams
            ? getModelResponseSpeedSelection(speedModel)
            : model.responseSpeedDefault ?? "default";
          const thinkingLevel = typeof override?.defaultThinkingLevel === "string"
            ? override.defaultThinkingLevel
            : model.defaultThinkingLevel ?? "";
          const thinkingOptions = [...new Set([...(model.thinkingLevels ?? []), ...(thinkingLevel ? [thinkingLevel] : [])])];
          const defaultsDisabled = settings.disabled || contextSettings?.disabled === true;
          return (
            <div key={model.ref} className="enabled-models-row enabled-models-subscription-row"
              data-subscription-model-id={model.enabled && !settings.disabled ? model.id : undefined}
              data-subscription-dragging={dragged?.id === model.id || undefined}
              data-subscription-drop={dragged?.target === model.id ? (sourcePosition < position ? "after" : "before") : undefined}>
              <button type="button" className="subscription-model-drag-handle"
                aria-label={t("models.subscriptionDragHandle", { model: model.name })}
                aria-describedby={`${noteId}-drag`} title={t("models.subscriptionDragHandle", { model: model.name })}
                disabled={settings.disabled || !model.enabled || enabledModels.length < 2}
                onPointerDown={(event) => {
                  if (!event.isPrimary || event.button !== 0) return;
                  gesture.current = { id: model.id, pointerId: event.pointerId, x: event.clientX, y: event.clientY, currentX: event.clientX, currentY: event.clientY, active: false, frame: null };
                  event.currentTarget.setPointerCapture(event.pointerId);
                }}
                onPointerMove={pointerMove}
                onPointerUp={(event) => pointerFinish(event, true)}
                onPointerCancel={(event) => pointerFinish(event, false)}
                onLostPointerCapture={(event) => pointerFinish(event, false)}
                onKeyDown={(event) => {
                  const step = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
                  if (!step) return;
                  event.preventDefault();
                  const target = enabledModels[position + step];
                  if (target) move(model.id, target.id, step > 0);
                }}>
                <GripVertical size={16} aria-hidden="true" />
              </button>
              <span className="enabled-models-row-text">
                <span className="enabled-models-row-name" title={model.name}>{model.name}</span>
                {model.name !== model.id && <code className="enabled-models-row-id" title={model.id}>{model.id}</code>}
                {model.thinkingPin && <span className="enabled-models-pin" title={t("models.enabledPinHint")}>{model.thinkingPin}</span>}
              </span>
              {contextSettings && <ModelContextWindow modelName={model.name} effective={model.contextWindow} value={contextValue}
                disabled={contextSettings.disabled} describedBy={noteId} onChange={(value) => contextSettings.onChange(model.id, value)} />}
              {showDefaultSettings && (
                model.fastModeSupported ? (
                  <div className="enabled-models-default-control">
                    <ResponseSpeedSelect
                      value={responseSpeed}
                      capabilities={{ fastModeSupported: model.fastModeSupported, ultrafastSupported: model.ultrafastSupported }}
                      label={`${t("models.defaultResponseSpeed")}: ${model.name}`}
                      defaultLabel={t("models.providerDefaults")}
                      disabled={defaultsDisabled}
                      containerStyle={{ width: "100%" }}
                      triggerStyle={{ minHeight: 32, padding: "0 8px", fontSize: 11 }}
                      onChange={(mode) => contextSettings?.onDefaultsChange?.(model.id, { responseSpeed: mode })}
                    />
                  </div>
                ) : <span className="enabled-models-default-empty">—</span>
              )}
              {showDefaultSettings && (
                thinkingOptions.length > 0 ? (
                  <div className="enabled-models-default-control">
                    <ReaderFloatingSelect
                      appearance="field"
                      value={thinkingLevel}
                      ariaLabel={`${t("models.defaultThinkingLevel")}: ${model.name}`}
                      disabled={defaultsDisabled}
                      containerStyle={{ width: "100%" }}
                      triggerStyle={{ minHeight: 32, padding: "0 8px", fontSize: 11 }}
                      options={[
                        { value: "", label: `— ${t("i18n.default")} / none —` },
                        ...thinkingOptions.map((level) => ({ value: level, label: level })),
                      ]}
                      onChange={(level) => contextSettings?.onDefaultsChange?.(model.id, { thinkingLevel: level || null })}
                    />
                  </div>
                ) : <span className="enabled-models-default-empty">—</span>
              )}
              <ConfigSwitch checked={model.enabled} disabled={settings.disabled || (model.enabled && totalEnabled <= 1)}
                describedBy={model.enabled && totalEnabled <= 1 ? `${noteId}-last` : undefined}
                label={t("models.enabledToggle", { model: model.name })} onChange={(checked) => setEnabled([model.id], checked)} />
            </div>
          );
        })}
        </div>
      </div>
    </div>
  );
}
