"use client";

import { ContextWindowError, normalizeContextWindowOverrides, withContextWindowOverride } from "@/lib/model-context";
import { ProviderEntryError, checkProviderEntries, type ProviderEntryProblem } from "@/lib/model-provider-check";
import { ModelImageLimitError, checkModelImageLimits, modelImageResizeLimit, withModelImageResizeLimit } from "@/lib/model-image-limits";
import type { ModelContextSettings } from "./ModelContextWindow";

const PROVIDER_ENTRY_MESSAGES: Record<ProviderEntryProblem, string> = {
  empty: "models.providerIncomplete",
  baseUrl: "models.providerNeedsBaseUrl",
};


function apiFor(peer: string | undefined, path: string): string {
  if (!peer) return `/api/${path}`;
  const [route, query] = path.split("?", 2);
  return `/api/remote/${route}?${query ? query + "&" : ""}peer=${peer}`;
}

function responseRevision(response: Response): string | null {
  const raw = response.headers.get("etag")?.trim() ?? "";
  const revision = raw.startsWith("\"") && raw.endsWith("\"") ? raw.slice(1, -1) : raw;
  return /^[a-f0-9]{64}$/.test(revision) ? revision : null;
}

function sanitizeExternalUrl(target: string | undefined): string | null {
  if (!target) return null;
  try {
    const parsed = new URL(target, window.location.origin);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}
import { useState, useEffect, useCallback, useId, useRef, type DragEvent, type HTMLAttributes } from "react";
import { Bot, Eye, EyeOff, GitFork, ImagePlus, Minimize2, X, ExternalLink } from "lucide-react";
import { ModelRoutingConfig } from "./ModelRoutingConfig";
import { PluginModelConfig } from "./PluginModelConfig";
import { ReaderFloatingSelect } from "./ReaderFloatingSelect";
import type { SettingsPanelController } from "./UnifiedSettingsModal";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useI18n } from "@/hooks/useI18n";
import { ImageGenSections } from "./ImageGenConfig";
import { EnabledModelsProviderSwitch, EnabledModelsProviderSwitchNote, EnabledModelsSection, useEnabledModels, type EnabledModelsController } from "./EnabledModelsSection";
import { OAuthPastePanel } from "./OAuthPastePanel";
import { activateConfigRowOnKeyDown, ConfigButton, ConfigDetailHeader, ConfigDetailHeaderInfo, ConfigDetailActions, useSettingsDetailNavigation } from "./SettingsUi";
import { ProviderIcon } from "./ProviderIcon";
import { ProviderUsageSummary } from "./ProviderUsageSummary";
import { notifyEmbeddedModalState } from "@/lib/embedded-modal";
import { listenForStackedDialogEscape } from "@/lib/stacked-dialog";
import type { ModelCatalogPreset, ModelCatalogRecommendation } from "@/lib/model-catalog";
import {
  COLLAPSED_PROVIDERS_CHANGED_EVENT,
  COLLAPSED_PROVIDERS_REQUEST_EVENT,
  COLLAPSED_PROVIDERS_SYNC_EVENT,
  isCollapsedProvidersLoaded,
  normalizeCollapsedProviderNames,
  readCollapsedProviderNames,
  setCollapsedProvidersRevision,
  writeCollapsedProviderNames,
} from "@/lib/model-visibility-preference";

import { isFastModeDefault, isFastModeSupported, setFastModeDefault } from "@/lib/fast-mode";
import { discoveredModelToConfig, modelDiscoveryKey, type DiscoveredModel, type ModelCost } from "@/lib/model-discovery";
import {
  copyModelEntry,
  moveModelEntry,
  moveProviderEntry,
  modelDropIndex,
  renameProviderEntry,
  sortModelEntries,
  hasOwnCompat,
  readApiJson,
  resolveSystemPromptRole,
  serializeHeaderRows,
  setCompatOverride,
  setSystemPromptRole,
  updateHeaderRow,
  type HeaderRow,
  type ModelOrderChange,
  type SystemPromptRoleSelection,
} from "./models-config-helpers";
import { normalizeHiddenModelReferences, toggleHiddenModelReference } from "@/lib/model-visibility";
import { isLegacyOpenAIProvider } from "@/lib/openai-provider-aliases";
// ── Types ─────────────────────────────────────────────────────────────────────

interface OAuthProvider {
  id: string;
  name: string;
  usesCallbackServer: boolean;
  loggedIn: boolean;
  /** Provider also accepts an API key, so it appears in both picker sections. */
  supportsApiKey?: boolean;
}

interface ApiKeyProvider {
  id: string;
  displayName: string;
  configured: boolean;
  source?: string;
  modelCount: number;
  /** Provider also supports OAuth, so it appears in both picker sections. */
  supportsOAuth?: boolean;
}
type ManagedModelsState = "idle" | "loading" | "ready" | "error";


type OAuthLoginState =
  | { phase: "idle" }
  | { phase: "connecting" }
  | { phase: "auth"; url: string; instructions: string | null; token: string }
  | { phase: "device_code"; userCode: string; verificationUri: string; intervalSeconds: number | null; expiresInSeconds: number | null }
  | { phase: "prompt"; message: string; placeholder: string | null; token: string }
  | { phase: "select"; message: string; options: { id: string; label: string }[]; token: string }
  | { phase: "progress"; message: string }
  | { phase: "success" }
  | { phase: "error"; message: string };

interface ModelEntry {
  id: string;
  name?: string;
  api?: string;
  baseUrl?: string;
  reasoning?: boolean;
  defaultThinkingLevel?: string;
  thinkingLevelMap?: Record<string, string | null>;
  input?: string[];
  inputLimits?: Record<string, unknown>;
  contextWindow?: number;
  maxTokens?: number;
  cost?: ModelCost;
  samplingParams?: Record<string, unknown>;
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
}

interface ProviderEntry {
  baseUrl?: string;
  api?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
  models?: ModelEntry[];
  modelOverrides?: Record<string, unknown>;
}

interface ModelsJson {
  providers?: Record<string, ProviderEntry>;
  collapsedProviders?: string[];
  hiddenModels?: string[];
}

type ModelsDiscoveryResponse = {
  thinkingLevels?: Record<string, string[]>;
  modelList?: Array<{
    id: string;
    name: string;
    provider: string;
    reasoning?: boolean;
    contextWindow?: number;
    maxTokens?: number;
  }>;
};

type ModelTestState =
  | { phase: "idle" }
  | { phase: "testing" }
  | { phase: "success"; latencyMs?: number; status?: number; responseText?: string }
  | { phase: "error"; message: string; latencyMs?: number; status?: number };

type ModelDiscoveryState =
  | { phase: "idle" }
  | { phase: "loading" }
  | { phase: "success"; models: DiscoveredModel[]; endpoint: string }
  | { phase: "error"; message: string };

type ModelCatalogState =
  | { phase: "idle" }
  | { phase: "loading" }
  | { phase: "success"; recommendation: ModelCatalogRecommendation; appliedCount: number }
  | { phase: "error"; message: string };

type Selection =
  | { type: "provider"; name: string }
  | { type: "model"; providerName: string; index: number }
  | { type: "oauth"; providerId: string }
  | { type: "apikey"; providerId: string };

const API_OPTIONS = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"] as const;

/**
 * An entry holding only model overrides belongs to its managed provider. An
 * empty `modelOverrides` overrides nothing and pi refuses the entry, so it
 * stays a listed custom provider the panel can select and delete.
 */
function isOverridesOnly(entry: ProviderEntry): boolean {
  return Object.keys(entry).length === 1 && Object.keys(entry.modelOverrides ?? {}).length > 0;
}

/** Keep discovered-model selection aligned with the parser's endpoint-aware identity. */
function discoveredModelIdentity(
  provider: Pick<ProviderEntry, "api" | "baseUrl">,
  model: Pick<DiscoveredModel, "id" | "api" | "baseUrl">,
): string {
  return modelDiscoveryKey({
    id: model.id,
    api: model.api ?? provider.api,
    baseUrl: model.baseUrl ?? provider.baseUrl,
  });
}

function modelEndpointLabel(
  provider: Pick<ProviderEntry, "api" | "baseUrl">,
  model: Pick<DiscoveredModel, "api" | "baseUrl">,
): string {
  const api = model.api ?? provider.api;
  const baseUrl = model.baseUrl ?? provider.baseUrl;
  return [api, baseUrl].filter((value): value is string => Boolean(value?.trim())).join(" · ") || "provider default";
}

/** Pi keys runtime models by provider/id, so endpoint variants cannot be saved together. */
function findModelEndpointConflicts(config: ModelsJson): string[] {
  const conflicts = new Set<string>();
  for (const [providerName, provider] of Object.entries(config.providers ?? {})) {
    const byId = new Map<string, { key: string; endpoint: string }>();
    for (const model of provider.models ?? []) {
      if (!model.id.trim()) continue;
      const key = discoveredModelIdentity(provider, model);
      const endpoint = modelEndpointLabel(provider, model);
      const previous = byId.get(model.id);
      if (!previous) {
        byId.set(model.id, { key, endpoint });
      } else if (previous.key !== key) {
        conflicts.add(`${providerName}/${model.id}: ${previous.endpoint} vs ${endpoint}`);
      }
    }
  }
  return [...conflicts];
}

// ── Form field helpers ────────────────────────────────────────────────────────

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <label style={{ fontSize: 11, color: "var(--text-muted)", fontWeight: 500 }}>{label}</label>
      {children}
    </div>
  );
}

const inputStyle = {
  padding: "6px 9px",
  background: "var(--bg-panel)",
  border: "1px solid var(--border)",
  borderRadius: 5,
  color: "var(--text)",
  fontSize: 12,
  outline: "none",
  width: "100%",
  boxSizing: "border-box" as const,
};

function TextInput({ value, onChange, placeholder, mono }: { value: string; onChange: (v: string) => void; placeholder?: string; mono?: boolean }) {
  return <input value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder}
    style={{ ...inputStyle, fontFamily: mono ? "var(--font-mono)" : "inherit" }} />;
}

function SecretTextInput({
  value,
  onChange,
  placeholder,
  mono,
  onKeyDown,
  autoComplete = "off",
  spellCheck = false,
  style,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  mono?: boolean;
  onKeyDown?: React.KeyboardEventHandler<HTMLInputElement>;
  autoComplete?: string;
  spellCheck?: boolean;
  style?: React.CSSProperties;
}) {
  const [visible, setVisible] = useState(false);
  const { t } = useI18n();

  useEffect(() => {
    if (!value) setVisible(false);
  }, [value]);

  return (
    <div style={{ position: "relative", width: "100%", ...style }}>
      <input
        type={visible ? "text" : "password"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder={placeholder}
        style={{ ...inputStyle, paddingRight: 34, fontFamily: mono ? "var(--font-mono)" : "inherit" }}
        autoComplete={autoComplete}
        spellCheck={spellCheck}
      />
      <button
        type="button"
        onClick={() => setVisible((v) => !v)}
        aria-label={visible ? t("i18n.hideDetails") : t("i18n.showDetails")}
        aria-pressed={visible}
        title={visible ? t("i18n.hideDetails") : t("i18n.showDetails")}
        style={{
          position: "absolute",
          right: 5,
          top: "50%",
          transform: "translateY(-50%)",
          width: 24,
          height: 24,
          padding: 0,
          border: "none",
          background: "transparent",
          color: visible ? "var(--accent)" : "var(--text-dim)",
          cursor: "pointer",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          transition: "color 0.12s",
        }}
      >
        {visible ? (
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8S1 12 1 12Z" />
            <circle cx="12" cy="12" r="3" />
          </svg>
        ) : (
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M17.94 17.94A10.94 10.94 0 0 1 12 20C7 20 2.73 16.89 1 12a18.45 18.45 0 0 1 5.06-6.94" />
            <path d="M9.9 4.24A10.94 10.94 0 0 1 12 4c5 0 9.27 3.11 11 8a18.5 18.5 0 0 1-2.16 3.19" />
            <path d="M14.12 14.12A3 3 0 0 1 9.88 9.88" />
            <path d="M1 1l22 22" />
          </svg>
        )}
      </button>
    </div>
  );
}

function NumInput({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder?: string }) {
  return <input type="number" value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} style={inputStyle} />;
}

function Select({ value, onChange, options, required, disabled, label }: { value: string; onChange: (v: string) => void; options: readonly string[]; required?: boolean; disabled?: boolean; label: string }) {
  const { t } = useI18n();
  return (
    <ReaderFloatingSelect
      appearance="field"
      ariaLabel={label}
      value={value}
      onChange={onChange}
      disabled={disabled}
      triggerStyle={{ ...inputStyle, color: value ? "var(--text)" : "var(--text-dim)" }}
      options={[
        ...(!required ? [{ value: "", label: `— ${t("i18n.default")} / none —` }] : []),
        ...options.map((option) => ({ value: option, label: option })),
      ]}
    />
  );
}

function Check({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer", fontSize: 12, color: "var(--text-muted)" }}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)}
        style={{ width: 13, height: 13, accentColor: "var(--accent)", cursor: "pointer" }} />
      {label}
    </label>
  );
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return <div style={{ fontSize: 11, fontWeight: 600, color: "var(--text-dim)", textTransform: "uppercase", letterSpacing: "0.06em", marginBottom: 2 }}>{children}</div>;
}

// ── Provider detail ───────────────────────────────────────────────────────────

function ProviderDetail({ name, editingName, provider, peer, onChange, onEditingNameChange, onRename, onDelete, onAddModels, enabledModels }: {
  name: string; editingName: string; provider: ProviderEntry;
  peer?: string;
  onEditingNameChange: (name: string) => void;
  enabledModels: EnabledModelsController;
  onChange: (p: ProviderEntry) => void; onRename: (n: string) => void; onDelete: () => void;
  onAddModels: (models: DiscoveredModel[]) => void;
}) {
  const { t } = useI18n();
  const switchNoteId = useId();
  const [discoveryState, setDiscoveryState] = useState<ModelDiscoveryState>({ phase: "idle" });
  const [discoveryQuery, setDiscoveryQuery] = useState("");
  const [selectedModelKeys, setSelectedModelKeys] = useState<string[]>([]);
  const discoveryRequestIdRef = useRef(0);
  const selectShownRef = useRef<HTMLInputElement>(null);
  const set = <K extends keyof ProviderEntry>(k: K, v: ProviderEntry[K]) => onChange({ ...provider, [k]: v });

  useEffect(() => {
    if (!provider.api) onChange({ ...provider, api: "openai-completions" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider.api]);

  useEffect(() => {
    discoveryRequestIdRef.current += 1;
    setDiscoveryState({ phase: "idle" });
    setDiscoveryQuery("");
    setSelectedModelKeys([]);
  }, [name, provider.baseUrl, provider.api, provider.apiKey]);

  const handleDiscoverModels = useCallback(async () => {
    if (discoveryState.phase === "loading") return;
    const requestId = ++discoveryRequestIdRef.current;
    setDiscoveryState({ phase: "loading" });
    setSelectedModelKeys([]);
    try {
      const res = await fetch(apiFor(peer, "models-config/discover"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerName: name, provider: { ...provider, models: undefined } }),
      });
      const data = await readApiJson<{ models?: DiscoveredModel[]; endpoint?: string; error?: string }>(res);
      if (requestId !== discoveryRequestIdRef.current) return;
      if (!res.ok || data.error || !data.models) {
        setDiscoveryState({ phase: "error", message: data.error ?? `HTTP ${res.status}` });
        return;
      }
      setDiscoveryState({ phase: "success", models: data.models, endpoint: data.endpoint ?? provider.baseUrl ?? "" });
    } catch (error) {
      if (requestId !== discoveryRequestIdRef.current) return;
      setDiscoveryState({ phase: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }, [discoveryState.phase, name, peer, provider]);

  const existingModelKeys = new Set<string>();
  const existingModelEndpointById = new Map<string, string>();
  for (const model of provider.models ?? []) {
    const key = discoveredModelIdentity(provider, model);
    existingModelKeys.add(key);
    if (!existingModelEndpointById.has(model.id)) existingModelEndpointById.set(model.id, key);
  }
  const discoveredModels = discoveryState.phase === "success" ? discoveryState.models : [];
  const discoveredConflictKeys = new Set<string>();
  for (const model of discoveredModels) {
    const key = discoveredModelIdentity(provider, model);
    const existingKey = existingModelEndpointById.get(model.id);
    if (existingKey && existingKey !== key) discoveredConflictKeys.add(key);
  }
  const normalizedDiscoveryQuery = discoveryQuery.trim().toLocaleLowerCase();
  const filteredDiscoveredModels = discoveredModels.filter((model) => !normalizedDiscoveryQuery
    || model.id.toLocaleLowerCase().includes(normalizedDiscoveryQuery)
    || model.name?.toLocaleLowerCase().includes(normalizedDiscoveryQuery));
  const shownDiscoveredModels = filteredDiscoveredModels.slice(0, 300);
  const selectableShownKeys = shownDiscoveredModels
    .map((model) => discoveredModelIdentity(provider, model))
    .filter((key) => !existingModelKeys.has(key) && !discoveredConflictKeys.has(key));
  const selectedConflictIds = new Set<string>();
  const selectedEndpointById = new Map<string, string>();
  for (const model of discoveredModels) {
    const key = discoveredModelIdentity(provider, model);
    if (!selectedModelKeys.includes(key)) continue;
    const existingKey = existingModelEndpointById.get(model.id);
    const previousKey = selectedEndpointById.get(model.id);
    if ((existingKey && existingKey !== key) || (previousKey && previousKey !== key)) {
      selectedConflictIds.add(model.id);
    }
    selectedEndpointById.set(model.id, key);
  }
  const selectedCount = selectedModelKeys.filter((key) => !existingModelKeys.has(key)).length;
  const allShownSelected = selectableShownKeys.length > 0
    && selectableShownKeys.every((key) => selectedModelKeys.includes(key));
  const someShownSelected = !allShownSelected
    && selectableShownKeys.some((key) => selectedModelKeys.includes(key));

  useEffect(() => {
    if (selectShownRef.current) selectShownRef.current.indeterminate = someShownSelected;
  }, [someShownSelected]);

  const toggleDiscoveredModel = (key: string) => {
    setSelectedModelKeys((current) => current.includes(key)
      ? current.filter((entry) => entry !== key)
      : [...current, key]);
  };

  const toggleShownModels = () => {
    const shownKeys = new Set(selectableShownKeys);
    setSelectedModelKeys((current) => allShownSelected
      ? current.filter((key) => !shownKeys.has(key))
      : Array.from(new Set([...current, ...selectableShownKeys])));
  };

  const addSelectedModels = () => {
    if (discoveryState.phase !== "success" || selectedConflictIds.size > 0) return;
    const selected = new Set(selectedModelKeys);
    const additions = discoveryState.models.filter((model) => {
      const key = discoveredModelIdentity(provider, model);
      return selected.has(key) && !existingModelKeys.has(key) && !discoveredConflictKeys.has(key);
    });
    if (additions.length === 0) return;
    onAddModels(additions);
    setSelectedModelKeys([]);
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div className="config-detail-heading">
        <ConfigDetailHeader>
          <ConfigDetailHeaderInfo><SectionTitle>{t("i18n.provider")}</SectionTitle></ConfigDetailHeaderInfo>
          <ConfigDetailActions>
            <ConfigButton variant="danger" size="small" onClick={onDelete}>{t("i18n.delete")}</ConfigButton>
            <EnabledModelsProviderSwitch providerId={name} controller={enabledModels} noteId={switchNoteId} />
          </ConfigDetailActions>
        </ConfigDetailHeader>
        <EnabledModelsProviderSwitchNote providerId={name} controller={enabledModels} id={switchNoteId} />
      </div>

       <Field label={t("i18n.providerName")}>
        <TextInput value={editingName} onChange={onEditingNameChange} placeholder="provider-name" mono />
        {editingName !== name && editingName.trim() && (
          <ConfigButton size="small" onClick={() => onRename(editingName.trim())}>
             {t("i18n.rename")}
          </ConfigButton>
        )}
      </Field>

      <Field label="Base URL">
        <TextInput value={provider.baseUrl ?? ""} onChange={(v) => set("baseUrl", v || undefined)}
          placeholder="https://api.example.com/v1" mono />
      </Field>

      <Field label="API Key">
        <SecretTextInput value={provider.apiKey ?? ""} onChange={(v) => set("apiKey", v || undefined)}
          placeholder={t("models.apiKeyPlaceholder")} mono />
      </Field>

      <Field label="API">
        <Select label="API" value={provider.api ?? "openai-completions"} onChange={(v) => set("api", v)} options={API_OPTIONS} required />
      </Field>

      <Field label="Headers">
        <HeaderListEditor
          headers={provider.headers}
          onChange={(headers) => set("headers", headers)}
        />
      </Field>

      <div style={{ borderTop: "1px solid var(--border)", paddingTop: 14, display: "flex", flexDirection: "column", gap: 10 }}>
        {discoveryState.phase !== "success" && (
          <ConfigButton size="small"
            onClick={handleDiscoverModels}
            disabled={discoveryState.phase === "loading"}
          >
            {discoveryState.phase === "loading" ? t("models.discoveryFetching") : t("models.discoveryFetch")}
          </ConfigButton>
        )}

        {discoveryState.phase === "error" && (
          <div style={{ padding: "7px 9px", border: "1px solid rgba(239,68,68,0.3)", borderRadius: 5, color: "#ef4444", fontSize: 11, lineHeight: 1.4 }}>
            {discoveryState.message}
          </div>
        )}

        {discoveryState.phase === "success" && (
          <>
            <input
              value={discoveryQuery}
              onChange={(event) => setDiscoveryQuery(event.target.value)}
              placeholder={t("models.discoveryFilterPlaceholder", { count: discoveryState.models.length })}
              aria-label={t("models.discoveryFilter")}
              style={{ ...inputStyle, width: "100%", minWidth: 0 }}
            />

            <div style={{ maxHeight: 220, overflowY: "auto", border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg-panel)" }}>
              <label
                style={{
                  minHeight: 32, padding: "5px 9px", display: "flex", alignItems: "center", gap: 8,
                  position: "sticky", top: 0, zIndex: 1, borderBottom: "1px solid var(--border)",
                  background: "var(--bg)", cursor: selectableShownKeys.length ? "pointer" : "default",
                  color: "var(--text-muted)", fontSize: 10, fontWeight: 600,
                }}
              >
                <input
                  ref={selectShownRef}
                  type="checkbox"
                  checked={allShownSelected}
                  disabled={selectableShownKeys.length === 0}
                  onChange={toggleShownModels}
                  style={{ width: 13, height: 13, accentColor: "var(--accent)", flexShrink: 0 }}
                />
                {t("models.discoverySelectShown")}
              </label>
              {shownDiscoveredModels.length === 0 ? (
                <div style={{ padding: 12, color: "var(--text-dim)", fontSize: 11 }}>{t("models.discoveryNoMatches")}</div>
              ) : shownDiscoveredModels.map((model, index) => {
                const key = discoveredModelIdentity(provider, model);
                const alreadyAdded = existingModelKeys.has(key);
                const endpointConflict = discoveredConflictKeys.has(key);
                const checked = selectedModelKeys.includes(key);
                const endpointLabel = modelEndpointLabel(provider, model);
                return (
                  <label
                    key={key}
                    style={{
                      minHeight: 36, padding: "6px 9px", display: "flex", alignItems: "center", gap: 8,
                      borderTop: index === 0 ? "none" : "1px solid var(--border)", cursor: alreadyAdded || endpointConflict ? "default" : "pointer",
                      opacity: alreadyAdded || endpointConflict ? 0.65 : 1,
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={checked || alreadyAdded}
                      disabled={alreadyAdded || endpointConflict}
                      onChange={() => toggleDiscoveredModel(key)}
                      style={{ width: 13, height: 13, accentColor: "var(--accent)", flexShrink: 0 }}
                    />
                    <span style={{ minWidth: 0, flex: 1 }}>
                      <span style={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text)", fontSize: 11 }}>{model.name ?? model.id}</span>
                      {(model.name || endpointLabel) && <code style={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text-dim)", fontSize: 10, fontFamily: "var(--font-mono)" }}>{model.id}{endpointLabel ? ` · ${endpointLabel}` : ""}</code>}
                    </span>
                    {alreadyAdded && <span style={{ color: "var(--text-dim)", fontSize: 10 }}>{t("models.discoveryAdded")}</span>}
                    {endpointConflict && <span title="The same provider/model ID is already mapped to another endpoint" style={{ color: "#ef4444", fontSize: 10 }}>{t("files.conflict")}</span>}
                  </label>
                );
              })}
            </div>

            {selectedConflictIds.size > 0 && (
              <div role="alert" style={{ padding: "7px 9px", border: "1px solid rgba(239,68,68,0.3)", borderRadius: 5, color: "#ef4444", fontSize: 11, lineHeight: 1.4 }}>
                {t("files.conflict")}: the same provider/model ID cannot use multiple endpoints ({[...selectedConflictIds].join(", ")}). Remove one endpoint before adding.
              </div>
            )}

            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
              <span title={discoveryState.endpoint} style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text-dim)", fontSize: 10 }}>
                {filteredDiscoveredModels.length > shownDiscoveredModels.length
                  ? t("models.discoveryShowing", { shown: shownDiscoveredModels.length, total: filteredDiscoveredModels.length })
                  : t("models.discoveryFetched", { count: discoveryState.models.length })}
              </span>
              <ConfigButton variant="primary" size="small"
                onClick={addSelectedModels}
                disabled={selectedCount === 0 || selectedConflictIds.size > 0}
              >
                {selectedCount
                  ? t("models.discoveryAddSelectedCount", { count: selectedCount })
                  : t("models.discoveryAddSelected")}
              </ConfigButton>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// ── ThinkingLevelMap editor ───────────────────────────────────────────────────

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const THINKING_LEVEL_ORDER = THINKING_LEVELS;
type ThinkingLevel = typeof THINKING_LEVELS[number];

const LEVEL_COLORS: Record<ThinkingLevel, string> = {
  off:     "var(--text-dim)",
  minimal: "#6b7280",
  low:     "#60a5fa",
  medium:  "#a78bfa",
  high:    "#f472b6",
  xhigh:   "#fb923c",
  max:     "#ef4444",
};

function ThinkingLevelMapEditor({
  value,
  onChange,
}: {
  value: Record<string, string | null> | undefined;
  onChange: (v: Record<string, string | null> | undefined) => void;
}) {
  const map = value ?? {};

  const setLevel = (level: ThinkingLevel, entry: string | null | "omit") => {
    const next = { ...map };
    if (entry === "omit") {
      delete next[level];
    } else {
      next[level] = entry;
    }
    onChange(Object.keys(next).length ? next : undefined);
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
      {THINKING_LEVELS.map((level) => {
        const raw = map[level];
        const state: "omit" | "null" | "string" =
          !(level in map) ? "omit" : raw === null ? "null" : "string";
        const strVal = typeof raw === "string" ? raw : "";
        const color = LEVEL_COLORS[level];

        const btnBase: React.CSSProperties = {
          padding: "4px 10px",
          fontSize: 10,
          border: "none",
          cursor: "pointer",
          fontWeight: 400,
          transition: "background 0.1s, color 0.1s",
          whiteSpace: "nowrap",
          background: "var(--bg-panel)",
          color: "var(--text-dim)",
        };
        const btnActive: React.CSSProperties = {
          background: "var(--accent)",
          color: "#fff",
          fontWeight: 600,
        };
        const btnActiveDisabled: React.CSSProperties = {
          background: "#ef4444",
          color: "#fff",
          fontWeight: 600,
        };

        return (
          <div
            key={level}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              padding: "5px 4px",
              borderRadius: 6,
              background: "transparent",
              border: "1px solid transparent",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 5, width: 68, flexShrink: 0 }}>
              <span style={{ width: 6, height: 6, borderRadius: "50%", background: color, flexShrink: 0, opacity: state === "null" ? 0.3 : 1 }} />
              <span style={{
                fontSize: 11,
                fontFamily: "var(--font-mono)",
                color: state === "null" ? "var(--text-dim)" : "var(--text-muted)",
                textDecoration: state === "null" ? "line-through" : "none",
              }}>
                {level}
              </span>
            </div>

            <div style={{ display: "flex", borderRadius: 5, border: "1px solid var(--border)", overflow: "hidden", flexShrink: 0 }}>
              <button
                onClick={() => setLevel(level, "omit")}
                style={{ ...btnBase, ...(state === "omit" ? btnActive : {}) }}
              >
                Default
              </button>
              <button
                onClick={() => setLevel(level, null)}
                style={{ ...btnBase, borderLeft: "1px solid var(--border)", ...(state === "null" ? btnActiveDisabled : {}) }}
              >
                Disabled
              </button>
            </div>

            <div style={{ display: "flex", borderRadius: 5, border: `1px solid ${state === "string" ? "var(--accent)" : "var(--border)"}`, overflow: "hidden", transition: "border-color 0.1s" }}>
              <button
                onClick={() => setLevel(level, strVal || level)}
                style={{ ...btnBase, ...(state === "string" ? btnActive : {}), borderRight: "1px solid var(--border)", flexShrink: 0 }}
              >
                Custom
              </button>
              <input
                value={strVal}
                onChange={(e) => setLevel(level, e.target.value)}
                onFocus={() => { if (state !== "string") setLevel(level, strVal || level); }}
                placeholder={level}
                maxLength={10}
                style={{
                  width: "12ch",
                  background: state === "string" ? "var(--bg)" : "var(--bg-panel)",
                  border: "none",
                  outline: "none",
                  color: state === "string" ? "var(--text)" : "var(--text-dim)",
                  fontFamily: "var(--font-mono)",
                  fontSize: 11,
                  padding: "4px 7px",
                  transition: "background 0.1s, color 0.1s",
                }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ── Model detail ──────────────────────────────────────────────────────────────

const DEEPSEEK_COMPAT = {
  thinkingFormat: "deepseek",
  requiresReasoningContentOnAssistantMessages: true,
} as const;

function hasDeepseekCompat(model: ModelEntry): boolean {
  return model.compat?.thinkingFormat === "deepseek";
}

function setDeepseekCompat(model: ModelEntry, enabled: boolean): ModelEntry {
  if (enabled) {
    return { ...model, compat: { ...(model.compat ?? {}), ...DEEPSEEK_COMPAT } };
  }
  if (!model.compat) return model;
  const rest = { ...model.compat };
  delete rest.thinkingFormat;
  delete rest.requiresReasoningContentOnAssistantMessages;
  return { ...model, compat: Object.keys(rest).length ? rest : undefined };
}

// Editable key/value request-header list for a provider or model. Rows stay
// local so a blank draft is never persisted as an invalid HTTP header name.
function HeaderListEditor({ headers, onChange }: {
  headers: Record<string, string> | undefined;
  onChange: (h: Record<string, string> | undefined) => void;
}) {
  const [rows, setRows] = useState<HeaderRow[]>(() => Object.entries(headers ?? {}).map(
    ([name, value], id) => ({ id, name, value }),
  ));
  const nextRowIdRef = useRef(rows.length);

  const applyRows = (next: HeaderRow[]): void => {
    setRows(next);
    onChange(serializeHeaderRows(next));
  };
  const setEntry = (id: number, changes: Partial<Pick<HeaderRow, "name" | "value">>): void => {
    applyRows(updateHeaderRow(rows, id, changes));
  };
  const removeEntry = (id: number): void => {
    applyRows(rows.filter((row) => row.id !== id));
  };
  const rowBtnStyle = {
    padding: "6px 9px",
    background: "none",
    border: "1px solid rgba(239,68,68,0.3)",
    borderRadius: 4,
    color: "#ef4444",
    cursor: "pointer",
    fontSize: 11,
    lineHeight: 1,
  } satisfies React.CSSProperties;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      {rows.map((row) => (
        <div key={row.id} style={{ display: "flex", gap: 6 }}>
          <input value={row.name} onChange={(e) => setEntry(row.id, { name: e.target.value })}
            placeholder="Header-Name" style={{ ...inputStyle, fontFamily: "var(--font-mono)", flex: 1 }} />
          <input value={row.value} onChange={(e) => setEntry(row.id, { value: e.target.value })}
            placeholder="value" style={{ ...inputStyle, fontFamily: "var(--font-mono)", flex: 1 }} />
          <button onClick={() => removeEntry(row.id)} style={rowBtnStyle}>✕</button>
        </div>
      ))}
      <ConfigButton size="small" onClick={() => setRows((current) => [
        ...current,
        { id: nextRowIdRef.current++, name: "", value: "" },
      ])}>
        + Add header
      </ConfigButton>
    </div>
  );
}

function fillEmptyModelFields(
  model: ModelEntry,
  preset: ModelCatalogPreset,
): { model: ModelEntry; appliedCount: number } {
  const next = { ...model };
  let appliedCount = 0;
  if (!model.name?.trim() && preset.name) {
    next.name = preset.name;
    appliedCount += 1;
  }
  if (model.reasoning === undefined && preset.reasoning === true) {
    next.reasoning = true;
    appliedCount += 1;
  }
  if (!model.input?.length && preset.input?.length) {
    next.input = [...preset.input];
    appliedCount += 1;
  }
  if (model.contextWindow === undefined && preset.contextWindow !== undefined) {
    next.contextWindow = preset.contextWindow;
    appliedCount += 1;
  }
  if (model.maxTokens === undefined && preset.maxTokens !== undefined) {
    next.maxTokens = preset.maxTokens;
    appliedCount += 1;
  }

  return { model: next, appliedCount };
}

function ModelDetail({
  providerName,
  provider,
  model,
  peer,
  availableThinkingLevels,
  onChange,
  onDelete,
}: {
  providerName: string;
  provider: ProviderEntry;
  model: ModelEntry;
  peer?: string;
  availableThinkingLevels: readonly string[];
  onChange: (m: ModelEntry) => void;
  onDelete: () => void;
}) {
  const [testState, setTestState] = useState<ModelTestState>({ phase: "idle" });
  const { t } = useI18n();
  const [catalogState, setCatalogState] = useState<ModelCatalogState>({ phase: "idle" });
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const testRequestIdRef = useRef(0);
  const catalogRequestIdRef = useRef(0);
  const catalogUndoRef = useRef<ModelEntry | null>(null);
  const draftIdentity = JSON.stringify([peer, providerName, provider, model]);
  const draftIdentityRef = useRef(draftIdentity);
  draftIdentityRef.current = draftIdentity;
  const set = <K extends keyof ModelEntry>(k: K, v: ModelEntry[K]) => onChange({ ...model, [k]: v });
  const mappedThinkingLevels = THINKING_LEVEL_ORDER.filter(
    (level) => model.thinkingLevelMap?.[level] !== null && model.thinkingLevelMap?.[level] !== undefined,
  );
  const configuredThinkingLevels = mappedThinkingLevels.length > 0
    ? mappedThinkingLevels
    : availableThinkingLevels;
  const thinkingLevelOptions = [...new Set([
    ...configuredThinkingLevels,
    ...(model.defaultThinkingLevel ? [model.defaultThinkingLevel] : []),
  ])];
  const showThinkingLevel = model.reasoning === true;
  const imageResizeLimit = modelImageResizeLimit(model);
  const defaultThinkingLabel = t("models.defaultThinkingLevel");
  const defaultThinkingHelp = t("models.defaultThinkingLevelHelp");
  const testSummary = (() => {
    if (testState.phase === "idle") return null;
     if (testState.phase === "testing") return t("i18n.testingModel");
    const meta = [
      testState.latencyMs !== undefined ? `${testState.latencyMs}ms` : null,
      testState.status !== undefined ? `HTTP ${testState.status}` : null,
    ].filter(Boolean);
    if (testState.phase === "success") {
       return [t("i18n.connected"), ...meta, testState.responseText || null].filter(Boolean).join(" · ");
    }
     return [t("i18n.failed"), ...meta, testState.message].filter(Boolean).join(" · ");
  })();

  useEffect(() => {
    testRequestIdRef.current += 1;
    setTestState({ phase: "idle" });
    return () => { testRequestIdRef.current += 1; };
  }, [draftIdentity]);

  useEffect(() => {
    catalogRequestIdRef.current += 1;
    setCatalogState({ phase: "idle" });
    catalogUndoRef.current = null;
    return () => { catalogRequestIdRef.current += 1; };
  }, [peer, providerName, provider.baseUrl, model.baseUrl, model.id]);

  useEffect(() => {
    catalogRequestIdRef.current += 1;
    setCatalogState((state) => state.phase === "loading" ? { phase: "idle" } : state);
  }, [draftIdentity]);

  const handleTest = useCallback(async () => {
    if (!model.id.trim() || testState.phase === "testing") return;
    const requestId = ++testRequestIdRef.current;
    setTestState({ phase: "testing" });
    try {
      const res = await fetch(apiFor(peer, "models-config/test"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerName, provider, model }),
      });
      const d = await readApiJson<{
        ok?: boolean;
        error?: string;
        latencyMs?: number;
        status?: number;
        responseText?: string;
      }>(res);
      if (requestId !== testRequestIdRef.current || draftIdentity !== draftIdentityRef.current) return;
      if (!res.ok || !d.ok) {
        setTestState({
          phase: "error",
          message: d.error ?? `HTTP ${res.status}`,
          latencyMs: d.latencyMs,
          status: d.status,
        });
        return;
      }
      setTestState({
        phase: "success",
        latencyMs: d.latencyMs,
        status: d.status,
        responseText: d.responseText,
      });
    } catch (e) {
      if (requestId !== testRequestIdRef.current || draftIdentity !== draftIdentityRef.current) return;
      setTestState({ phase: "error", message: e instanceof Error ? e.message : String(e) });
    }
  }, [draftIdentity, model, peer, provider, providerName, testState.phase]);

  const handleCatalogFill = useCallback(async () => {
    const query = model.id.trim();
    if (!query || catalogState.phase === "loading") return;
    const requestId = ++catalogRequestIdRef.current;
    setCatalogState({ phase: "loading" });
    try {
      const params = new URLSearchParams({ q: query, provider: providerName, limit: "50" });
      const baseUrl = model.baseUrl ?? provider.baseUrl;
      if (baseUrl?.trim()) params.set("baseUrl", baseUrl.trim());
      const res = await fetch(apiFor(peer, `models-config/catalog?${params}`));
      const data = await readApiJson<{ recommendation?: ModelCatalogRecommendation; error?: string }>(res);
      if (requestId !== catalogRequestIdRef.current || draftIdentity !== draftIdentityRef.current) return;
      if (!res.ok || data.error || !data.recommendation) {
        setCatalogState({ phase: "error", message: data.error ?? `HTTP ${res.status}` });
        return;
      }
      const filled = fillEmptyModelFields(model, data.recommendation.preset);
      if (filled.appliedCount > 0) {
        catalogUndoRef.current = model;
        onChange(filled.model);
      }
      setCatalogState({
        phase: "success",
        recommendation: data.recommendation,
        appliedCount: filled.appliedCount,
      });
    } catch (error) {
      if (requestId !== catalogRequestIdRef.current || draftIdentity !== draftIdentityRef.current) return;
      setCatalogState({ phase: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }, [catalogState.phase, draftIdentity, model, onChange, peer, provider.baseUrl, providerName]);

  const undoCatalogFill = () => {
    const previous = catalogUndoRef.current;
    if (!previous) return;
    catalogUndoRef.current = null;
    onChange(previous);
    setCatalogState({ phase: "idle" });
  };

  const catalogResultSummary = (() => {
    if (catalogState.phase !== "success") return null;
    const { appliedCount } = catalogState;
    const applied = appliedCount > 0
      ? t("models.catalogFilled", { count: appliedCount })
      : t("models.catalogNoEmptyFields");
    return applied;
  })();
  const catalogStatusText = catalogState.phase === "error"
    ? catalogState.message
    : catalogResultSummary;
  const catalogStatusColor = catalogState.phase === "error" ? "#ef4444" : "var(--text-dim)";
  const promptRole = resolveSystemPromptRole(provider, model);
  const promptRoleSource = promptRole.source === "api"
    ? t("models.roleSource.api")
    : promptRole.source === "model"
      ? t("models.roleSource.model")
      : promptRole.source === "provider"
        ? t("models.roleSource.provider")
        : t("models.roleSource.adapter");
  const effectiveApiSource = model.api
    ? t("models.sourceModel")
    : provider.api
      ? t("models.sourceProvider")
      : t("models.sourceAdapter");
  const remainingCompatKeys = new Set(Object.keys(model.compat ?? {}));
  let compatibilityOverrideCount = 0;
  if (hasDeepseekCompat(model)) {
    compatibilityOverrideCount += 1;
    remainingCompatKeys.delete("thinkingFormat");
    remainingCompatKeys.delete("requiresReasoningContentOnAssistantMessages");
  }
  if (hasOwnCompat(model, "supportsDeveloperRole")) {
    if (promptRole.editable) compatibilityOverrideCount += 1;
    remainingCompatKeys.delete("supportsDeveloperRole");
  }
  compatibilityOverrideCount += remainingCompatKeys.size;
  const advancedSummaryParts = [
    model.api ? `API: ${model.api}` : null,
    model.baseUrl ? t("models.modelBaseUrl") : null,
    Object.keys(model.headers ?? {}).length
      ? t("models.headersSummary", { count: Object.keys(model.headers ?? {}).length })
      : null,
    compatibilityOverrideCount
      ? t("models.compatSummary", { count: compatibilityOverrideCount })
      : null,
    Object.keys(model.thinkingLevelMap ?? {}).length
      ? t("models.thinkingSummary", { count: Object.keys(model.thinkingLevelMap ?? {}).length })
      : null,
  ].filter((part): part is string => Boolean(part));
  const advancedSummary = advancedSummaryParts.length
    ? advancedSummaryParts.join(" · ")
    : t("models.providerDefaults");
  const fastModeModel = { ...model, api: model.api ?? provider.api };
  const fastModeSupported = isFastModeSupported(fastModeModel);
  const fastModeDefault = isFastModeDefault(fastModeModel);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
         <SectionTitle>{t("i18n.model")}</SectionTitle>
        <div className="config-detail-actions">
          {testSummary && (
            <span
              title={testSummary}
              style={{
                maxWidth: 260,
                height: 24,
                padding: "0 8px",
                border: `1px solid ${testState.phase === "error" ? "#fecaca" : testState.phase === "success" ? "#bbf7d0" : "var(--border)"}`,
                borderRadius: 4,
                background: testState.phase === "error" ? "#fee2e2" : testState.phase === "success" ? "#dcfce7" : "#e5e7eb",
                color: "#111827",
                fontSize: 11,
                display: "inline-flex",
                alignItems: "center",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
                boxSizing: "border-box",
              }}
            >
              {testSummary}
            </span>
          )}
          <ConfigButton className={testState.phase === "success" ? "is-success" : undefined}
            onClick={handleTest}
            disabled={!model.id.trim() || testState.phase === "testing"}
             title={t("i18n.testConnection")}
          >
            {testState.phase === "success" && (
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="20 6 9 17 4 12" />
              </svg>
            )}
             {testState.phase === "testing" ? t("i18n.checking") : testState.phase === "success" ? t("common.ok") : t("i18n.test")}
          </ConfigButton>
          <ConfigButton variant="danger" onClick={onDelete}>
             {t("i18n.remove")}
          </ConfigButton>
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
        <Field label="ID *"><TextInput value={model.id} onChange={(v) => set("id", v)} placeholder="model-id" mono /></Field>
        <Field label="Name"><TextInput value={model.name ?? ""} onChange={(v) => set("name", v || undefined)} placeholder="Display name" /></Field>
      </div>

      <div style={{ padding: "2px 0" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <ConfigButton size="small"
            onClick={() => void handleCatalogFill()}
            disabled={!model.id.trim() || catalogState.phase === "loading"}
          >
            {catalogState.phase === "loading" ? t("models.catalogFilling") : t("models.catalogFill")}
          </ConfigButton>
          <a
            href="https://github.com/anomalyco/models.dev"
            target="_blank"
            rel="noreferrer"
            style={{ marginLeft: "auto", color: "var(--text-dim)", fontSize: 10, textDecoration: "none" }}
          >
            {t("models.catalogSource")}
          </a>
        </div>

        {catalogStatusText && (
          <div
            aria-live="polite"
            style={{
              marginTop: 8, display: "flex", alignItems: "center",
              justifyContent: "space-between", gap: 8, color: catalogStatusColor, fontSize: 10,
            }}
          >
            <span
              title={catalogStatusText}
              style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
            >
              {catalogStatusText}
            </span>
            {catalogUndoRef.current && (
              <ConfigButton size="small"
                onClick={undoCatalogFill}
              >
                {t("models.catalogUndo")}
              </ConfigButton>
            )}
          </div>
        )}
      </div>

      <div>
        <SectionTitle>{t("models.capabilities")}</SectionTitle>
        <div style={{ display: "flex", gap: 20, flexWrap: "wrap", marginTop: 8 }}>
          <Check label={t("models.reasoning")} checked={model.reasoning ?? false} onChange={(v) => set("reasoning", v || undefined)} />
          <Check label={t("models.imageInput")} checked={model.input?.includes("image") ?? false}
            onChange={(v) => set("input", v ? ["text", "image"] : undefined)} />
        </div>
      </div>

      <section>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <SectionTitle>{t("models.modelSpecs")}</SectionTitle>
        </div>

        <div style={{ marginTop: 10, display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 10 }}>
          <Field label={t("models.contextWindow")}>
            <NumInput value={model.contextWindow !== undefined ? String(model.contextWindow) : ""}
              onChange={(v) => set("contextWindow", v ? parseInt(v) : undefined)} placeholder="128000" />
          </Field>
          <Field label={t("models.maxOutputTokens")}>
            <NumInput value={model.maxTokens !== undefined ? String(model.maxTokens) : ""}
              onChange={(v) => set("maxTokens", v ? parseInt(v) : undefined)} placeholder="16384" />
          </Field>
        </div>

      </section>

      {fastModeSupported && (
        <section style={{ paddingTop: 4 }}>
          <Check
            label={t("models.fastMode")}
            checked={fastModeDefault}
            onChange={(enabled) => onChange(setFastModeDefault(model, enabled))}
          />
          <div style={{ marginTop: 5, color: "var(--text-dim)", fontSize: 10, lineHeight: 1.4 }}>
            {t("models.fastModeHelp")}
          </div>
        </section>
      )}

      {showThinkingLevel && (
        <section style={{ paddingTop: 4 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <label style={{ flex: "0 0 auto", fontSize: 11, color: "var(--text-muted)", fontWeight: 500 }}>
              {defaultThinkingLabel}
            </label>
            <div style={{ flex: "1 1 260px", minWidth: 0 }}>
              <Select
                label={defaultThinkingLabel}
                value={model.defaultThinkingLevel ?? ""}
                onChange={(level) => set("defaultThinkingLevel", level || undefined)}
                options={thinkingLevelOptions}
                disabled={thinkingLevelOptions.length === 0}
              />
            </div>
          </div>
          <div style={{ marginTop: 5, color: "var(--text-dim)", fontSize: 10, lineHeight: 1.4 }}>
            {defaultThinkingHelp}
          </div>
        </section>
      )}

      <section style={{ borderTop: "1px solid var(--border)", paddingTop: 4 }}>
        <button
          type="button"
          onClick={() => setAdvancedOpen((open) => !open)}
          aria-expanded={advancedOpen}
          aria-controls="model-advanced-settings"
          style={{
            width: "100%", minHeight: 48, padding: "8px 0", border: "none", background: "transparent",
            display: "grid", gridTemplateColumns: "minmax(0, 1fr) 18px", alignItems: "center", gap: 10,
            color: "var(--text)", cursor: "pointer", textAlign: "left",
          }}
        >
          <span style={{ minWidth: 0 }}>
            <span style={{ display: "block", fontSize: 11, fontWeight: 600 }}>{t("models.advancedSettings")}</span>
            <span style={{ display: "block", marginTop: 3, color: "var(--text-dim)", fontSize: 10, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {advancedSummary}
            </span>
          </span>
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            style={{ color: "var(--text-dim)", transform: advancedOpen ? "rotate(180deg)" : "none", transition: "transform 0.15s ease" }}
          >
            <polyline points="6 9 12 15 18 9" />
          </svg>
        </button>

        {advancedOpen && (
          <div id="model-advanced-settings" style={{ display: "flex", flexDirection: "column", gap: 14, padding: "4px 0 16px" }}>
            <Field label={t("models.apiOverride")}>
              <Select label={t("models.apiOverride")} value={model.api ?? ""} onChange={(v) => set("api", v || undefined)} options={API_OPTIONS} />
              <span style={{ fontSize: 10, color: "var(--text-dim)", marginTop: 2 }}>
                {t("models.effectiveApi", { api: promptRole.api, source: effectiveApiSource })}
              </span>
            </Field>

            <Field label={t("models.modelBaseUrl")}>
              <TextInput value={model.baseUrl ?? ""} onChange={(value) => set("baseUrl", value || undefined)} placeholder={provider.baseUrl ?? ""} mono />
              <span style={{ fontSize: 10, color: "var(--text-dim)", marginTop: 2 }}>{t("models.modelBaseUrlHelp")}</span>
            </Field>

            <Field label={t("models.headers")}>
              <HeaderListEditor
                headers={model.headers}
                onChange={(headers) => set("headers", headers)}
              />
              <span style={{ fontSize: 10, color: "var(--text-dim)", marginTop: 2 }}>
                {t("models.headersHelp")}
              </span>
            </Field>

            {(model.input?.includes("image") || imageResizeLimit.present || !imageResizeLimit.editable) && (
              <Field label={t("models.imageResizeLimit")}>
                <input
                  aria-label={t("models.imageResizeLimit")}
                  inputMode="numeric"
                  value={imageResizeLimit.present ? String(imageResizeLimit.value) : ""}
                  disabled={!imageResizeLimit.editable}
                  onChange={(event) => onChange(withModelImageResizeLimit(model, event.target.value))}
                  style={inputStyle}
                />
                <span style={{ fontSize: 10, color: "var(--text-dim)", marginTop: 2 }}>
                  {t(imageResizeLimit.editable ? "models.imageResizeLimitHelp" : "models.imageResizeLimitInvalidStructure")}
                </span>
              </Field>
            )}

            {model.reasoning && (
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <SectionTitle>{t("models.compatibility")}</SectionTitle>
                {(model.api ?? provider.api) === "anthropic-messages" && (
                  <Field label={t("models.adaptiveThinking")}>
                    <ReaderFloatingSelect
                      appearance="field"
                      ariaLabel={t("models.adaptiveThinking")}
                      value={typeof model.compat?.forceAdaptiveThinking === "boolean" ? String(model.compat.forceAdaptiveThinking) : ""}
                      onChange={(value) => onChange(setCompatOverride(model, "forceAdaptiveThinking", value === "" ? undefined : value === "true"))}
                      triggerStyle={inputStyle}
                      options={[
                        { value: "", label: t("models.inheritProvider") },
                        { value: "true", label: t("models.overrideEnabled") },
                        { value: "false", label: t("models.overrideDisabled") },
                      ]}
                    />
                    <span style={{ fontSize: 10, color: "var(--text-dim)", marginTop: 2 }}>{t("models.adaptiveThinkingHelp")}</span>
                  </Field>
                )}
                <Check
                  label={t("models.deepSeekThinkingCompat")}
                  checked={hasDeepseekCompat(model)}
                  onChange={(v) => onChange(setDeepseekCompat(model, v))}
                />
                <Field label={t("models.systemPromptRole")}>
                  {promptRole.editable ? (
                    <ReaderFloatingSelect
                      appearance="field"
                      ariaLabel={t("models.systemPromptRole")}
                      value={promptRole.selection}
                      onChange={(value) => onChange(setSystemPromptRole(model, value as SystemPromptRoleSelection))}
                      triggerStyle={inputStyle}
                      options={[
                        { value: "", label: t("models.roleDefault") },
                        { value: "developer", label: "developer" },
                        { value: "system", label: "system" },
                      ]}
                    />
                  ) : (
                    <div style={{ ...inputStyle, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                      <code style={{ fontFamily: "var(--font-mono)", color: "var(--text)" }}>system</code>
                      <span style={{ fontSize: 10, color: "var(--text-dim)" }}>{t("models.roleApiFixed")}</span>
                    </div>
                  )}
                  <span style={{ fontSize: 10, color: promptRole.ignoredOverride ? "var(--warning, #f59e0b)" : "var(--text-dim)", marginTop: 2 }}>
                    {promptRole.ignoredOverride
                      ? t("models.roleIgnoredOverride")
                      : t("models.roleEffective", {
                          role: promptRole.effective === "automatic" ? t("models.roleAutomatic") : promptRole.effective,
                          source: promptRoleSource,
                        })}
                  </span>
                </Field>
                <div style={{ marginTop: 4 }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, marginBottom: 8 }}>
                    <SectionTitle>{t("models.thinkingLevelMap")}</SectionTitle>
                    {model.thinkingLevelMap && (
                      <ConfigButton size="small"
                        type="button"
                        onClick={() => set("thinkingLevelMap", undefined)}
                      >
                        {t("models.clearAll")}
                      </ConfigButton>
                    )}
                  </div>
                  <ThinkingLevelMapEditor
                    value={model.thinkingLevelMap}
                    onChange={(v) => set("thinkingLevelMap", v)}
                  />
                </div>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

// ── OAuth detail ──────────────────────────────────────────────────────────────

function OAuthDetail({ provider, peer, onRefresh, enabledModels, contextSettings }: {
  provider: OAuthProvider;
  peer?: string;
  onRefresh: () => void;
  enabledModels: EnabledModelsController;
  contextSettings?: ModelContextSettings;
}) {
  const [loginState, setLoginState] = useState<OAuthLoginState>({ phase: "idle" });
  const { t } = useI18n();
  const [inputValue, setInputValue] = useState("");
  const eventSourceRef = useRef<EventSource | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (loginState.phase === "auth" || loginState.phase === "prompt") {
      setTimeout(() => inputRef.current?.focus(), 50);
    }
  }, [loginState.phase]);

  // Reset state when provider changes
  useEffect(() => {
    setLoginState({ phase: "idle" });
    setInputValue("");
    eventSourceRef.current?.close();
    eventSourceRef.current = null;
  }, [provider.id]);

  useEffect(() => {
    return () => { eventSourceRef.current?.close(); };
  }, []);

  const handleLogin = useCallback(() => {
    eventSourceRef.current?.close();
    setLoginState({ phase: "connecting" });
    setInputValue("");

    const es = new EventSource(apiFor(peer, `auth/login/${encodeURIComponent(provider.id)}`));
    eventSourceRef.current = es;

    es.onmessage = (e) => {
      const data = JSON.parse(e.data) as {
        type: string; url?: string; instructions?: string | null;
        token?: string; message?: string; placeholder?: string | null;
        userCode?: string; verificationUri?: string; intervalSeconds?: number | null; expiresInSeconds?: number | null;
        options?: { id: string; label: string }[];
      };
      if (data.type === "auth") {
        setLoginState({ phase: "auth", url: data.url!, instructions: data.instructions ?? null, token: data.token! });
        const openUrl = sanitizeExternalUrl(data.url);
        if (openUrl) {
          window.open(openUrl, "_blank", "noopener,noreferrer");
        }
      } else if (data.type === "device_code") {
        setLoginState({
          phase: "device_code",
          userCode: data.userCode!,
          verificationUri: data.verificationUri!,
          intervalSeconds: data.intervalSeconds ?? null,
          expiresInSeconds: data.expiresInSeconds ?? null,
        });
        const openUrl = sanitizeExternalUrl(data.verificationUri);
        if (openUrl) {
          window.open(openUrl, "_blank", "noopener,noreferrer");
        }
      } else if (data.type === "prompt_request") {
        setLoginState({ phase: "prompt", message: data.message!, placeholder: data.placeholder ?? null, token: data.token! });
      } else if (data.type === "select_request") {
        setLoginState({ phase: "select", message: data.message!, options: data.options ?? [], token: data.token! });
      } else if (data.type === "progress") {
        setLoginState({ phase: "progress", message: data.message! });
      } else if (data.type === "success") {
        es.close();
        setLoginState({ phase: "success" });
        onRefresh();
      } else if (data.type === "error") {
        es.close();
        setLoginState({ phase: "error", message: data.message! });
      } else if (data.type === "cancelled") {
        es.close();
        setLoginState({ phase: "idle" });
      }
    };
    es.onerror = () => {
      es.close();
      setLoginState((prev) => prev.phase === "success" ? prev : { phase: "error", message: t("models.connectionLost") });
    };
  }, [peer, provider.id, onRefresh, t]);

  const handleLogout = useCallback(async () => {
    await fetch(apiFor(peer, `auth/logout/${encodeURIComponent(provider.id)}`), { method: "POST" });
    setLoginState({ phase: "idle" });
    onRefresh();
  }, [peer, provider.id, onRefresh]);

  const submitCode = useCallback(async (token: string, code: string) => {
    if (!code.trim()) return;
    setLoginState({ phase: "progress", message: t("models.verifying") });
    try {
      const res = await fetch(apiFor(peer, `auth/login/${encodeURIComponent(provider.id)}`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, code: code.trim() }),
      });
      if (!res.ok) {
        const d = await readApiJson<{ error?: string }>(res).catch(() => null);
        setLoginState({ phase: "error", message: d?.error ?? t("models.serverError", { status: res.status }) });
        return;
      }
      setInputValue("");
      // Success path: SSE stream will emit "success" and update state
    } catch (e) {
      setLoginState({ phase: "error", message: e instanceof Error ? e.message : t("i18n.networkError") });
    }
  }, [peer, provider.id, t]);

  const submitSelection = useCallback(async (token: string, value: string) => {
    setLoginState({ phase: "progress", message: t("i18n.continuing") });
    try {
      const res = await fetch(apiFor(peer, `auth/login/${encodeURIComponent(provider.id)}`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, code: value }),
      });
      if (!res.ok) {
        const d = await readApiJson<{ error?: string }>(res).catch(() => null);
        setLoginState({ phase: "error", message: d?.error ?? t("models.serverError", { status: res.status }) });
      }
    } catch (e) {
      setLoginState({ phase: "error", message: e instanceof Error ? e.message : t("i18n.networkError") });
    }
  }, [peer, provider.id, t]);

  const isWorking = loginState.phase === "connecting" || loginState.phase === "progress" ||
    loginState.phase === "auth" || loginState.phase === "device_code" ||
    loginState.phase === "prompt" || loginState.phase === "select";

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: provider.loggedIn && loginState.phase === "idle" ? 0 : 16 }}>
      <ConfigDetailHeader>
        <ConfigDetailHeaderInfo>
          <SectionTitle>{t("i18n.subscription")}</SectionTitle>
        </ConfigDetailHeaderInfo>
        <ConfigDetailActions>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span style={{ width: 7, height: 7, borderRadius: "50%", background: provider.loggedIn ? "#4ade80" : "var(--border)", display: "inline-block" }} />
            <span style={{ fontSize: 11, color: provider.loggedIn ? "#4ade80" : "var(--text-dim)" }}>
              {provider.loggedIn ? t("i18n.connected") : t("i18n.notConnected")}
            </span>
          </div>
          {isWorking ? (
            <ConfigButton
              size="small"
              onClick={() => { eventSourceRef.current?.close(); setLoginState({ phase: "idle" }); }}
            >
              {t("i18n.cancel")}
            </ConfigButton>
          ) : (
            <>
              <ConfigButton
                variant="primary"
                size="small"
                onClick={handleLogin}
              >
                {provider.loggedIn ? t("i18n.relogin") : t("i18n.login")}
              </ConfigButton>
              {provider.loggedIn && (
                <ConfigButton
                  variant="danger"
                  size="small"
                  onClick={handleLogout}
                >
                  {t("i18n.disconnect")}
                </ConfigButton>
              )}
            </>
          )}
        </ConfigDetailActions>
      </ConfigDetailHeader>

      {/* Status */}
      <div style={{ minHeight: provider.loggedIn && loginState.phase === "idle" ? 0 : 48 }}>
        {loginState.phase === "idle" && (
          !provider.loggedIn && (
            <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
              Connect your {provider.name} account.
            </p>
          )
        )}
        {loginState.phase === "connecting" && (
            <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)" }}>{t("i18n.openingBrowser")}</p>
        )}
        {loginState.phase === "select" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
              {loginState.message}
            </p>
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {loginState.options.map((option) => (
                <button
                  key={option.id}
                  onClick={() => submitSelection(loginState.token, option.id)}
                  style={{ padding: "6px 9px", background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 5, color: "var(--text)", cursor: "pointer", fontSize: 12, textAlign: "left" }}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>
        )}
        {(loginState.phase === "auth" || loginState.phase === "prompt") && (
          <OAuthPastePanel
            message={loginState.phase === "auth"
              ? "Complete sign-in in the browser, then copy the redirect URL from the address bar and paste it below."
              : loginState.message}
            hint={loginState.phase === "auth" ? (
              <>
                If the browser window did not open,{" "}
                <a href={loginState.url} target="_blank" rel="noopener noreferrer">
                  click here to open the login page
                </a>
                .
              </>
            ) : undefined}
            value={inputValue}
            placeholder={loginState.phase === "auth" ? "http://localhost:1455/auth/callback?code=…" : (loginState.placeholder ?? "Enter value…")}
            submitLabel={t("i18n.submit")}
            inputRef={inputRef}
            onValueChange={setInputValue}
            onSubmit={() => void submitCode(loginState.token, inputValue)}
          />
        )}
        {loginState.phase === "device_code" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
              Open the verification page and enter this code:
            </p>
            <div style={{ padding: "8px 10px", background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 5, color: "var(--text)", fontSize: 16, fontWeight: 700, fontFamily: "var(--font-mono)", letterSpacing: 0 }}>
              {loginState.userCode}
            </div>
            <p style={{ margin: 0, fontSize: 11, color: "var(--text-dim)", lineHeight: 1.5 }}>
              <a href={loginState.verificationUri} target="_blank" rel="noopener noreferrer" style={{ color: "var(--accent)", wordBreak: "break-all" }}>
                {loginState.verificationUri}
              </a>
              {loginState.expiresInSeconds ? ` ${t("models.deviceCodeExpires", { minutes: Math.ceil(loginState.expiresInSeconds / 60) })}` : ""}
            </p>
          </div>
        )}
        {loginState.phase === "progress" && (
          <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)" }}>{loginState.message}</p>
        )}
        {loginState.phase === "success" && (
             <p style={{ margin: 0, fontSize: 12, color: "#4ade80" }}>{t("i18n.connectedSuccessfully")}</p>
        )}
        {loginState.phase === "error" && (
          <p style={{ margin: 0, fontSize: 12, color: "#f87171" }}>{loginState.message}</p>
        )}
      </div>

      <ProviderUsageSummary providerId={provider.id} enabled={provider.loggedIn} peer={peer} />

      {provider.loggedIn && (
        <EnabledModelsSection providerId={provider.id} controller={enabledModels} peer={peer} contextSettings={contextSettings} />
      )}
    </div>
  );
}

// ── API Key detail ────────────────────────────────────────────────────────────

function ApiKeyDetail({ provider, peer, onRefresh, enabledModels, contextSettings }: {
  provider: ApiKeyProvider;
  peer?: string;
  onRefresh: () => void;
  enabledModels: EnabledModelsController;
  contextSettings?: ModelContextSettings;
}) {
  const [apiKey, setApiKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedOk, setSavedOk] = useState(false);
  const { t } = useI18n();
  const [managedState, setManagedState] = useState<ManagedModelsState>("idle");
  const [managedError, setManagedError] = useState<string | null>(null);
  const [managedImportedCount, setManagedImportedCount] = useState<number | null>(null);
  const { refresh: refreshEnabledModels } = enabledModels;

  const refreshManagedModels = useCallback(async () => {
    if (!provider.configured || managedState === "loading") return;
    setManagedState("loading");
    setManagedError(null);
    setManagedImportedCount(null);
    try {
      const res = await fetch(apiFor(peer, "models-config/discover-managed"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerName: provider.id }),
      });
      const data = await readApiJson<{ importedCount?: number; error?: string }>(res);
      if (!res.ok || data.error) throw new Error(data.error ?? `HTTP ${res.status}`);
      setManagedImportedCount(data.importedCount ?? 0);
      setManagedState("ready");
      refreshEnabledModels();
      onRefresh();
    } catch (caught) {
      setManagedState("error");
      setManagedError(caught instanceof Error ? caught.message : String(caught));
    }
  }, [managedState, onRefresh, peer, provider.configured, provider.id, refreshEnabledModels]);

  // Reset state when provider changes
  useEffect(() => {
    setApiKey("");
    setError(null);
    setSavedOk(false);
    setManagedState("idle");
    setManagedError(null);
    setManagedImportedCount(null);
  }, [provider.id]);

  const handleSave = useCallback(async () => {
    if (!apiKey.trim()) return;
    setSaving(true);
    setError(null);
    setSavedOk(false);
    try {
      const res = await fetch(apiFor(peer, `auth/api-key/${encodeURIComponent(provider.id)}`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiKey: apiKey.trim() }),
      });
      const d = await readApiJson<{ success?: boolean; error?: string }>(res);
      if (!res.ok || d.error || d.success !== true) {
        setError(d.error ?? `HTTP ${res.status}`);
      } else {
        setApiKey("");
        setSavedOk(true);
        setTimeout(() => setSavedOk(false), 2000);
        onRefresh();
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  }, [apiKey, peer, provider.id, onRefresh]);

  const handleRemove = useCallback(async () => {
    setRemoving(true);
    setError(null);
    try {
      const res = await fetch(apiFor(peer, `auth/api-key/${encodeURIComponent(provider.id)}`), { method: "DELETE" });
      const d = await readApiJson<{ success?: boolean; error?: string }>(res);
      if (!res.ok || d.error || d.success !== true) setError(d.error ?? `HTTP ${res.status}`);
      else onRefresh();
    } catch (e) {
      setError(String(e));
    } finally {
      setRemoving(false);
    }
  }, [peer, provider.id, onRefresh]);

  return (

    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
         <SectionTitle>API Key</SectionTitle>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <span style={{ width: 7, height: 7, borderRadius: "50%", background: provider.configured ? "#4ade80" : "var(--border)", display: "inline-block" }} />
          <span style={{ fontSize: 11, color: provider.configured ? "#4ade80" : "var(--text-dim)" }}>
             {provider.configured ? t("i18n.configured") : t("i18n.notConfigured")}
          </span>
        </div>
      </div>

      <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
        {provider.configured
          ? `API key is stored. Enter a new key below to replace it, or disconnect to remove it.`
          : `Enter your ${provider.displayName} API key to enable ${provider.modelCount} model${provider.modelCount !== 1 ? "s" : ""}.`}
      </p>

      <Field label="API Key">
        <div style={{ display: "flex", gap: 6 }}>
          <SecretTextInput
            value={apiKey}
            onChange={setApiKey}
            onKeyDown={(e) => { if (e.key === "Enter" && apiKey.trim()) handleSave(); }}
            placeholder={provider.configured ? t("models.replaceApiKey") : "sk-…"}
            style={{ flex: 1 }}
            autoComplete="off"
            spellCheck={false}
            mono
          />
          <ConfigButton className={savedOk ? "is-success" : undefined} variant="primary" size="small"
            onClick={handleSave}
            disabled={saving || !apiKey.trim() || savedOk}
          >
            {savedOk && (
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="20 6 9 17 4 12" />
              </svg>
            )}
             {savedOk ? t("i18n.saved") : saving ? t("i18n.saving") : t("i18n.save")}
          </ConfigButton>
        </div>
      </Field>

      <ProviderUsageSummary providerId={provider.id} enabled={provider.configured} peer={peer} />

      {provider.configured && (
        <EnabledModelsSection
          providerId={provider.id}
          controller={enabledModels}
          peer={peer}
          contextSettings={contextSettings}
          onImportModels={refreshManagedModels}
          importingModels={managedState === "loading"}
          importError={managedError}
          importedModelsCount={managedImportedCount}
        />
      )}

      {error && <p style={{ margin: 0, fontSize: 12, color: "#f87171" }}>{error}</p>}

      {provider.configured && (
        <ConfigButton variant="danger" size="small"
          onClick={handleRemove}
          disabled={removing}
        >
           {removing ? t("i18n.removing") : t("i18n.disconnect")}
        </ConfigButton>
      )}
    </div>
  );
}

// ── Add provider picker ───────────────────────────────────────────────────────

interface AddProviderPickerProps {
  oauthProviders: OAuthProvider[];
  apiKeyProviders: ApiKeyProvider[];
  onSelectOAuth: (id: string) => void;
  onSelectApiKey: (id: string) => void;
  onAddCustom: () => void;
  onClose: () => void;
}

function AddProviderPicker({
  oauthProviders, apiKeyProviders,
  onSelectOAuth, onSelectApiKey, onAddCustom, onClose,
}: AddProviderPickerProps) {
  const [search, setSearch] = useState("");
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => { setTimeout(() => inputRef.current?.focus(), 30); }, []);
  useEffect(() => listenForStackedDialogEscape(document, onClose), [onClose]);

  const q = search.trim().toLowerCase();

  const availableOAuth = oauthProviders.filter((p) => !p.loggedIn && (!q || p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q)));
  const availableApiKey = apiKeyProviders.filter((p) => !p.configured && (!q || p.displayName.toLowerCase().includes(q) || p.id.toLowerCase().includes(q)));
  const showCustom = !q || "custom".includes(q) || "openai-compatible".includes(q) || "anthropic-compatible".includes(q);

  const totalCount = availableOAuth.length + availableApiKey.length + (showCustom ? 1 : 0);

  const cardStyle: React.CSSProperties = {
    display: "flex", flexDirection: "row", alignItems: "center", gap: 8,
    padding: "10px 12px",
    background: "var(--bg-panel)",
    border: "1px solid var(--border)",
    borderRadius: 7,
    boxSizing: "border-box",
    cursor: "pointer",
    minWidth: 0,
    textAlign: "left",
    transition: "border-color 0.12s, background 0.12s",
    width: "100%",
  };



  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t("i18n.addProvider")}
      style={{ position: "fixed", inset: 0, zIndex: 1100, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center" }}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div style={{ width: 820, maxWidth: "calc(100vw - 32px)", maxHeight: "min(72vh, calc(100vh - 32px))", background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 10, display: "flex", flexDirection: "column", boxShadow: "0 8px 32px rgba(0,0,0,0.22)", overflow: "hidden" }}>
        {/* Search */}
        <div style={{ padding: "10px 14px", borderBottom: "1px solid var(--border)", flexShrink: 0, display: "flex", alignItems: "center", gap: 8 }}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ color: "var(--text-dim)", flexShrink: 0 }}>
            <circle cx="11" cy="11" r="8" /><line x1="21" y1="21" x2="16.65" y2="16.65" />
          </svg>
          <input
            ref={inputRef}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
             placeholder={t("i18n.searchProviders")}
            style={{ flex: 1, background: "none", border: "none", outline: "none", color: "var(--text)", fontSize: 13, boxSizing: "border-box" }}
          />
        </div>

        {/* Card grid */}
        <div style={{ flex: 1, overflowY: "auto", padding: 14 }}>
          {totalCount === 0 ? (
            <div style={{ padding: "20px 0", fontSize: 12, color: "var(--text-dim)", textAlign: "center" }}>{t("i18n.noProviders")}</div>
          ) : (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(240px, 100%), 1fr))", gap: 8 }}>
              {showCustom && (
                 <div style={{ gridColumn: "1 / -1", fontSize: 10, fontWeight: 600, color: "var(--text-dim)", textTransform: "uppercase", letterSpacing: "0.07em" }}>{t("i18n.custom")}</div>
              )}
              {showCustom && (
                <button
                  onClick={() => { onAddCustom(); onClose(); }}
                  style={cardStyle}
                  onMouseEnter={(e) => { e.currentTarget.style.borderColor = "var(--accent)"; e.currentTarget.style.background = "var(--bg-hover)"; }}
                  onMouseLeave={(e) => { e.currentTarget.style.borderColor = "var(--border)"; e.currentTarget.style.background = "var(--bg-panel)"; }}
                >
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text)", lineHeight: 1.3, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>OpenAI / Anthropic compatible</div>
                     <div style={{ fontSize: 10, color: "var(--text-dim)", marginTop: 2 }}>{t("i18n.customEndpoint")}</div>
                  </div>
                  <span style={{ width: 26, height: 26, borderRadius: 5, background: "var(--bg-hover)", border: "1px dashed var(--border)", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ color: "var(--text-dim)" }}>
                      <line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" />
                    </svg>
                  </span>
                </button>
              )}

              {availableOAuth.length > 0 && (
                 <div style={{ gridColumn: "1 / -1", paddingTop: showCustom ? 6 : 0, fontSize: 10, fontWeight: 600, color: "var(--text-dim)", textTransform: "uppercase", letterSpacing: "0.07em" }}>{t("i18n.subscriptions")}</div>
              )}
              {availableOAuth.map((p) => (
                <button key={p.id} onClick={() => { onSelectOAuth(p.id); onClose(); }}
                  style={cardStyle}
                  onMouseEnter={(e) => { e.currentTarget.style.borderColor = "var(--accent)"; e.currentTarget.style.background = "var(--bg-hover)"; }}
                  onMouseLeave={(e) => { e.currentTarget.style.borderColor = "var(--border)"; e.currentTarget.style.background = "var(--bg-panel)"; }}
                >
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text)", lineHeight: 1.3, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.name}</div>
                    <div style={{ fontSize: 10, color: "var(--text-dim)", marginTop: 2 }}>OAuth</div>
                  </div>
                  <ProviderIcon id={p.id} size={28} />
                </button>
              ))}

              {availableApiKey.length > 0 && (
                <div style={{ gridColumn: "1 / -1", paddingTop: availableOAuth.length > 0 ? 6 : 0, fontSize: 10, fontWeight: 600, color: "var(--text-dim)", textTransform: "uppercase", letterSpacing: "0.07em" }}>API Key</div>
              )}
              {availableApiKey.map((p) => (
                <button key={p.id} onClick={() => { onSelectApiKey(p.id); onClose(); }}
                  style={cardStyle}
                  onMouseEnter={(e) => { e.currentTarget.style.borderColor = "var(--accent)"; e.currentTarget.style.background = "var(--bg-hover)"; }}
                  onMouseLeave={(e) => { e.currentTarget.style.borderColor = "var(--border)"; e.currentTarget.style.background = "var(--bg-panel)"; }}
                >
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text)", lineHeight: 1.3, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.displayName}</div>
                    <div style={{ fontSize: 10, color: "var(--text-dim)", marginTop: 2 }}>{p.modelCount} models</div>
                  </div>
                  <ProviderIcon id={p.id} size={28} />
                </button>
              ))}

            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ── Main component ────────────────────────────────────────────────────────────

type ModelConfigTab = "main" | "gen" | "routing" | "plugins";

export function ModelsConfig({ onClose, sessionFile, cwd, remotePeer, embedded = false, onOpenFile, controllerRef }: { onClose: () => void; sessionFile?: string; cwd?: string; remotePeer?: string; embedded?: boolean; onOpenFile?: (filePath: string) => void; controllerRef?: React.MutableRefObject<SettingsPanelController | null> }) {
  const isMobile = useIsMobile();
  const { t } = useI18n();
  const navigation = useSettingsDetailNavigation();
  const remotePeerRef = useRef(remotePeer);
  remotePeerRef.current = remotePeer;
  const api = (path: string) => apiFor(remotePeerRef.current, path);
  useEffect(() => {
    notifyEmbeddedModalState(true);
    return () => notifyEmbeddedModalState(false);
  }, []);
  const [modelTab, setModelTab] = useState<ModelConfigTab>("main");
  const [visitedModelTabs, setVisitedModelTabs] = useState<Set<ModelConfigTab>>(() => new Set(["main"]));
  const changedRef = useRef(false);
  const [savedToast, setSavedToast] = useState(false);

  // Auto-saved changes are confirmed with a brief toast when the panel closes.
  const handleClose = useCallback(() => {
    if (changedRef.current) {
      setSavedToast(true);
      window.setTimeout(onClose, 700);
    } else {
      onClose();
    }
  }, [onClose]);
  const routingControllerRef = useRef<SettingsPanelController | null>(null);
  const pluginModelControllerRef = useRef<SettingsPanelController | null>(null);
  const enabledModels = useEnabledModels(cwd ?? null, remotePeer);
  const { refresh: refreshEnabledModels } = enabledModels;
  const savedProvidersRef = useRef<Record<string, ProviderEntry> | null>(null);
  const draggedProviderRef = useRef<string | null>(null);
  const draggedModelRef = useRef<{ providerName: string; index: number } | null>(null);
  const [providerDrop, setProviderDrop] = useState<{ name: string; after: boolean } | null>(null);
  const [modelDrop, setModelDrop] = useState<{ providerName: string; index: number; after: boolean } | null>(null);
  const [modelContextMenu, setModelContextMenu] = useState<{ providerName: string; index: number; x: number; y: number } | null>(null);
  const [providerNameDraft, setProviderNameDraft] = useState<{ provider: string; name: string } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [config, setConfig] = useState<ModelsJson>({ providers: {} });
  const modelsConfigRevisionRef = useRef<string | null>(null);
  const hiddenModelsPersistRef = useRef<Promise<string | null> | null>(null);
  const collapsedProvidersPersistRef = useRef<Promise<string | null> | null>(null);
  const collapsedProvidersDirtyRef = useRef(false);
  const collapsedProvidersConflictRef = useRef(false);
  const persistCollapsedProviders = useCallback((names: readonly string[]) => {
    const promise = writeCollapsedProviderNames(names);
    if (!remotePeer) collapsedProvidersPersistRef.current = promise;
    return promise;
  }, [remotePeer]);
  const [thinkingLevels, setThinkingLevels] = useState<Record<string, string[]>>({});
  const [availableModels, setAvailableModels] = useState<NonNullable<ModelsDiscoveryResponse["modelList"]>>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveWarning, setSaveWarning] = useState<string | null>(null);
  const [savedOk, setSavedOk] = useState(false);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [collapsedProviders, setCollapsedProviders] = useState<Set<string>>(new Set());
  const [collapsedProvidersReady, setCollapsedProvidersReady] = useState(false);
  const [showHiddenModels, setShowHiddenModels] = useState(false);
  const [showHiddenProviders, setShowHiddenProviders] = useState(false);

  useEffect(() => {
    if (!modelContextMenu) return;
    const close = (event?: Event) => {
      if (event?.target instanceof Element && event.target.closest("[data-model-context-menu]")) return;
      setModelContextMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setModelContextMenu(null);
    };
    document.addEventListener("pointerdown", close, true);
    document.addEventListener("contextmenu", close, true);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("pointerdown", close, true);
      document.removeEventListener("contextmenu", close, true);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", close);
    };
  }, [modelContextMenu]);

  // 单模型隐藏和完整模型配置共用同一状态，避免“保存”覆盖隐藏清单。
  const hiddenModels = config.hiddenModels ?? [];
  const hiddenModelsRef = useRef<string[]>([]);
  hiddenModelsRef.current = hiddenModels;

  const toggleModelHidden = useCallback((providerName: string, modelId: string) => {
    if (!modelId.trim()) return;
    const previous = hiddenModelsRef.current;
    const next = toggleHiddenModelReference(previous, { provider: providerName, id: modelId });
    hiddenModelsRef.current = next;
    setConfig((prev) => ({ ...prev, hiddenModels: next }));
    const persistence = fetch(api("models-config/hidden-models"), {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        ...(modelsConfigRevisionRef.current ? { "If-Match": `\"${modelsConfigRevisionRef.current}\"` } : {}),
      },
      body: JSON.stringify({ hiddenModels: next }),
    }).then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const revision = responseRevision(res);
      if (!revision) throw new Error("Models configuration revision is unavailable");
      modelsConfigRevisionRef.current = revision;
      if (!remotePeer) setCollapsedProvidersRevision(revision);
      return revision;
    }).catch(() => {
      if (hiddenModelsRef.current === next) {
        hiddenModelsRef.current = previous;
        setConfig((prev) => ({ ...prev, hiddenModels: previous }));
      }
      return null;
    });
    hiddenModelsPersistRef.current = persistence;
  }, []);
  const parentSyncPendingRef = useRef(false);
  const suppressNextCollapsedBroadcastRef = useRef(false);
  const [oauthProviders, setOauthProviders] = useState<OAuthProvider[]>([]);
  const [apiKeyProviders, setApiKeyProviders] = useState<ApiKeyProvider[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);

  useEffect(() => {
    const embedded = window.parent !== window;
    parentSyncPendingRef.current = embedded;
    setCollapsedProviders(new Set(readCollapsedProviderNames()));
    setCollapsedProvidersReady(true);
    if (embedded) {
      window.parent.postMessage({ type: COLLAPSED_PROVIDERS_REQUEST_EVENT }, "*");
    }
  }, []);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window.parent) return;
      const data = event.data as { type?: unknown; providers?: unknown } | null;
      if (data?.type !== COLLAPSED_PROVIDERS_SYNC_EVENT || !Array.isArray(data.providers)) return;
      const names = data.providers.filter((name): name is string => typeof name === "string" && name.trim().length > 0);
      parentSyncPendingRef.current = false;
      suppressNextCollapsedBroadcastRef.current = true;
      persistCollapsedProviders(names);
      setCollapsedProviders(new Set(names));
      window.dispatchEvent(new Event(COLLAPSED_PROVIDERS_CHANGED_EVENT));
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [persistCollapsedProviders]);

  // 折叠状态三机同步：监听模块缓存（models.json 镜像）变化事件，预取完成或
  // 其他窗口/设备更新后刷新面板折叠态。比较引用避免与下方写回 effect 成环。
  useEffect(() => {
    const refresh = () => {
      setCollapsedProviders((prev) => {
        const next = new Set(readCollapsedProviderNames());
        if (prev.size === next.size && [...prev].every((name) => next.has(name))) return prev;
        return next;
      });
    };
    window.addEventListener(COLLAPSED_PROVIDERS_CHANGED_EVENT, refresh);
    return () => window.removeEventListener(COLLAPSED_PROVIDERS_CHANGED_EVENT, refresh);
  }, []);

  useEffect(() => {
    if (!collapsedProvidersReady || parentSyncPendingRef.current) return;
    // 服务端折叠尚未预取完成时不写回，避免用空缓存覆盖 models.json 已有折叠。
    if (!isCollapsedProvidersLoaded()) return;
    if (suppressNextCollapsedBroadcastRef.current) {
      suppressNextCollapsedBroadcastRef.current = false;
      return;
    }
    persistCollapsedProviders([...collapsedProviders]);
    if (window.parent !== window) {
      window.parent.postMessage({ type: COLLAPSED_PROVIDERS_SYNC_EVENT, providers: [...collapsedProviders] }, "*");
    }
    window.dispatchEvent(new Event(COLLAPSED_PROVIDERS_CHANGED_EVENT));
  }, [collapsedProviders, collapsedProvidersReady, persistCollapsedProviders]);

  const loadAuthProviders = useCallback(async () => {
    let hasCombinedApiKeyList = false;
    try {
      const response = await fetch(apiFor(remotePeer, "auth/providers"));
      const data = await readApiJson<{
        providers?: unknown;
        oauthProviders?: unknown;
        apiKeyProviders?: unknown;
      }>(response);
      if (response.ok) {
        const oauth = Array.isArray(data.oauthProviders) ? data.oauthProviders : data.providers;
        if (Array.isArray(oauth)) setOauthProviders(oauth as OAuthProvider[]);
        if (Array.isArray(data.apiKeyProviders)) {
          setApiKeyProviders(data.apiKeyProviders as ApiKeyProvider[]);
          hasCombinedApiKeyList = true;
        }
      }
    } catch {
      // Fall back to the legacy API-key endpoint below.
    }

    // Older Reader peers and official pre-0.8.11 servers only return the OAuth
    // list from /auth/providers. Keep their API-key picker usable.
    if (hasCombinedApiKeyList) return;
    try {
      const response = await fetch(apiFor(remotePeer, "auth/all-providers"));
      const data = await readApiJson<{ providers?: unknown }>(response);
      if (response.ok && Array.isArray(data.providers)) {
        setApiKeyProviders(data.providers as ApiKeyProvider[]);
      }
    } catch {
      // Auth discovery is best-effort; keep the last usable lists on failure.
    }
  }, [remotePeer]);

  // A dual-auth provider moves between the two lists when its credential type
  // changes, so any auth change has to reload both — refreshing only one leaves
  // the provider rendered twice, and disconnecting the stale row would delete
  // the credential that was just created (#309).
  const refreshAuthProviders = useCallback(() => {
    void loadAuthProviders();
    refreshEnabledModels();
  }, [loadAuthProviders, refreshEnabledModels]);

  useEffect(() => {
    if (!visitedModelTabs.has("routing")) return;
    let cancelled = false;
    setAvailableModels([]);
    fetch(apiFor(remotePeer, "models"))
      .then((response) => readApiJson<ModelsDiscoveryResponse>(response))
      .then((data) => {
        if (cancelled) return;
        setThinkingLevels(data.thinkingLevels ?? {});
        setAvailableModels(data.modelList ?? []);
      })
      .catch(() => {
        if (cancelled) return;
        setThinkingLevels({});
        setAvailableModels([]);
      });
    return () => { cancelled = true; };
  }, [remotePeer, visitedModelTabs]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setProviderNameDraft(null);
    setShowHiddenModels(false);
    setShowHiddenProviders(false);
    setConfig({ providers: {}, hiddenModels: [] });
    modelsConfigRevisionRef.current = null;
    hiddenModelsPersistRef.current = null;
    collapsedProvidersPersistRef.current = null;
    collapsedProvidersDirtyRef.current = false;
    collapsedProvidersConflictRef.current = false;
    setSelection(null);
    setOauthProviders([]);
    setApiKeyProviders([]);
    fetch(apiFor(remotePeer, "models-config"))
      .then(async (response) => {
        const data = await readApiJson<ModelsJson & { error?: string }>(response);
        if (!response.ok || data.error) throw new Error(data.error ?? `HTTP ${response.status}`);
        const revision = responseRevision(response);
        if (!revision) throw new Error("Models configuration revision is unavailable");
        return { data, revision };
      })
      .then(({ data: d, revision }: { data: ModelsJson; revision: string }) => {
        if (cancelled) return;
        modelsConfigRevisionRef.current = revision;
        if (!remotePeer) setCollapsedProvidersRevision(revision);
        const normalized = d.providers ? d : { ...d, providers: {} };
        savedProvidersRef.current = JSON.parse(JSON.stringify(normalized.providers ?? {}));
        setConfig({
          ...normalized,
          collapsedProviders: normalizeCollapsedProviderNames(d.collapsedProviders),
          hiddenModels: normalizeHiddenModelReferences(d.hiddenModels),
        });
        const keys = Object.keys(normalized.providers ?? {}).filter((name) => !isLegacyOpenAIProvider(name));
        if (keys.length > 0) setSelection({ type: "provider", name: keys[0] });
      })
      .catch((cause) => {
        if (!cancelled) setLoadError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    void loadAuthProviders();
    return () => { cancelled = true; };
  }, [loadAuthProviders, remotePeer]);

  // An overrides-only entry belongs to its managed provider, not a duplicate custom provider.
  useEffect(() => {
    if (selection?.type !== "provider") return;
    const entry = config.providers?.[selection.name];
    if (!entry || !isOverridesOnly(entry)) return;
    if (oauthProviders.some((provider) => provider.id === selection.name)) {
      setSelection({ type: "oauth", providerId: selection.name });
    } else if (apiKeyProviders.some((provider) => provider.id === selection.name)) {
      setSelection({ type: "apikey", providerId: selection.name });
    }
  }, [apiKeyProviders, config.providers, oauthProviders, selection]);

  const contextSettings = (providerId: string): ModelContextSettings => ({
    overrides: config.providers?.[providerId]?.modelOverrides,
    disabled: loading || saving || loadError !== null,
    onChange: (modelId, value) => {
      try {
        setConfig(withContextWindowOverride(config, providerId, modelId, value));
        setSavedOk(false);
        setSaveError(null);
      } catch (error) {
        setSaveError(String(error));
      }
    },
  });

  const addCustomProvider = useCallback(() => {
    let finalName = "new-provider";
    let n = 1;
    while (config.providers?.[finalName]) finalName = `new-provider-${n++}`;
    setConfig((prev) => ({ ...prev, providers: { ...(prev.providers ?? {}), [finalName]: { api: "openai-completions" } } }));
    setSelection({ type: "provider", name: finalName });
  }, [config.providers, providerNameDraft]);

  const updateProvider = useCallback((name: string, p: ProviderEntry) => {
    setConfig((prev) => ({ ...prev, providers: { ...(prev.providers ?? {}), [name]: p } }));
  }, []);

  const toggleProviderModels = useCallback((providerName: string) => {
    collapsedProvidersDirtyRef.current = true;
    setCollapsedProviders((prev) => {
      const next = new Set(prev);
      if (next.has(providerName)) next.delete(providerName);
      else next.add(providerName);
      return next;
    });
    setSelection((prev) => prev?.type === "model" && prev.providerName === providerName
      ? { type: "provider", name: providerName }
      : prev);
  }, []);

  const applyProviderRename = useCallback((draft: ModelsJson, oldName: string, newName: string): ModelsJson | null => {
    const next = renameProviderEntry(draft, oldName, newName);
    if (!next) return null;
    setConfig(next);
    setProviderNameDraft(null);
    if (collapsedProviders.has(oldName)) collapsedProvidersDirtyRef.current = true;
    setCollapsedProviders((prev) => {
      if (!prev.has(oldName)) return prev;
      const next = new Set(prev);
      next.delete(oldName);
      next.add(newName);
      return next;
    });
    setSelection((prev) => {
      if (!prev) return prev;
      if (prev.type === "provider" && prev.name === oldName) return { type: "provider", name: newName };
      if (prev.type === "model" && prev.providerName === oldName) return { ...prev, providerName: newName };
      return prev;
    });
    return next;
  }, []);

  const renameProvider = useCallback((oldName: string, newName: string) => {
    if (applyProviderRename(config, oldName, newName)) setSaveError(null);
    else setSaveError(t("models.providerNameTaken", { name: newName }));
  }, [applyProviderRename, config, t]);

  const deleteProvider = useCallback((name: string) => {
    setProviderNameDraft((current) => current?.provider === name ? null : current);
    setConfig((prev) => {
      const providers = { ...(prev.providers ?? {}) };
      delete providers[name];
      return { ...prev, providers };
    });
    if (collapsedProviders.has(name)) collapsedProvidersDirtyRef.current = true;
    setCollapsedProviders((prev) => {
      if (!prev.has(name)) return prev;
      const next = new Set(prev);
      next.delete(name);
      return next;
    });
    setConfig((prev) => {
      const remaining = Object.keys(prev.providers ?? {});
      setSelection(remaining.length > 0 ? { type: "provider", name: remaining[0] } : null);
      return prev;
    });
    navigation?.closeDetail();
  }, [navigation]);

  const addModel = useCallback((providerName: string) => {
    setConfig((prev) => {
      const provider = prev.providers?.[providerName] ?? {};
      const models = [...(provider.models ?? []), { id: "" }];
      return { ...prev, providers: { ...(prev.providers ?? {}), [providerName]: { ...provider, models } } };
    });
    setConfig((prev) => {
      const idx = (prev.providers?.[providerName]?.models?.length ?? 1) - 1;
      setSelection({ type: "model", providerName, index: idx });
      return prev;
    });
  }, []);

  const addDiscoveredModels = useCallback((providerName: string, discovered: DiscoveredModel[]) => {
    const provider = config.providers?.[providerName] ?? {};
    const discoveredWithProviderDefaults = discovered.map((discoveredModel) => ({
      ...discoveredModel,
      ...(discoveredModel.api === undefined && provider.api !== undefined ? { api: provider.api } : {}),
      ...(discoveredModel.baseUrl === undefined && provider.baseUrl !== undefined ? { baseUrl: provider.baseUrl } : {}),
    }));
    const endpointConflicts = findModelEndpointConflicts({
      providers: {
        [providerName]: {
          ...provider,
          models: [
            ...(provider.models ?? []),
            ...(discoveredWithProviderDefaults as unknown as ModelEntry[]),
          ],
        },
      },
    });
    if (endpointConflicts.length > 0) {
      setSaveError(`${t("files.conflict")}: the same provider/model ID cannot use multiple endpoints (${endpointConflicts.join("; ")}).`);
      return;
    }
    setSaveError(null);
    setConfig((prev) => {
      const currentProvider = prev.providers?.[providerName] ?? {};
      const models = [...(currentProvider.models ?? [])];
      const existingKeys = new Set(models.map((model) => discoveredModelIdentity(currentProvider, model)));
      for (const modelWithProviderDefaults of discoveredWithProviderDefaults) {
        const key = discoveredModelIdentity(currentProvider, modelWithProviderDefaults);
        if (existingKeys.has(key)) continue;
        existingKeys.add(key);
        models.push(discoveredModelToConfig(modelWithProviderDefaults) as unknown as ModelEntry);
      }
      return { ...prev, providers: { ...(prev.providers ?? {}), [providerName]: { ...currentProvider, models } } };
    });
  }, [config.providers, t]);

  const updateModel = useCallback((providerName: string, index: number, m: ModelEntry) => {
    setConfig((prev) => {
      const provider = prev.providers?.[providerName] ?? {};
      const models = [...(provider.models ?? [])];
      models[index] = m;
      return { ...prev, providers: { ...(prev.providers ?? {}), [providerName]: { ...provider, models } } };
    });
  }, []);

  const applyModelOrder = useCallback((change: ModelOrderChange<ModelsJson> | null) => {
    if (!change) return;
    setConfig(change.config);
    setSavedOk(false);
    setSaveError(null);
    setSelection((current) => current?.type === "model" && current.providerName === change.providerName
      ? { ...current, index: change.order.indexOf(current.index) }
      : current);
  }, []);

  const moveProvider = useCallback((fromName: string, targetName: string, after: boolean) => {
    if (saving || loadError) return;
    const change = moveProviderEntry(config, fromName, targetName, after);
    if (!change) return;
    setConfig(change.config);
    setSavedOk(false);
    setSaveError(null);
  }, [config, loadError, saving]);

  const providerDragProps = (name: string): HTMLAttributes<HTMLDivElement> => {
    const target = (event: DragEvent<HTMLDivElement>) => {
      const dragged = draggedProviderRef.current;
      if (!dragged || dragged === name) return null;
      const rect = event.currentTarget.getBoundingClientRect();
      return { after: event.clientY >= rect.top + rect.height / 2 };
    };
    const endDrag = () => {
      draggedProviderRef.current = null;
      setProviderDrop(null);
    };
    return {
      draggable: !saving && !loadError,
      onDragStart: (event) => {
        draggedProviderRef.current = name;
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", name);
      },
      onDragOver: (event) => {
        const drop = target(event);
        if (!drop) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        setProviderDrop((previous) => previous?.name === name && previous.after === drop.after ? previous : { name, ...drop });
      },
      onDragLeave: (event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setProviderDrop((previous) => previous?.name === name ? null : previous);
      },
      onDrop: (event) => {
        const drop = target(event);
        const dragged = draggedProviderRef.current;
        if (!drop || !dragged) return;
        event.preventDefault();
        moveProvider(dragged, name, drop.after);
        endDrag();
      },
      onDragEnd: endDrag,
    };
  };

  const moveModel = useCallback((providerName: string, from: number, to: number) => {
    if (saving || loadError) return;
    applyModelOrder(moveModelEntry(config, providerName, from, to));
  }, [applyModelOrder, config, loadError, saving]);

  const copyModelToProvider = useCallback((sourceProviderName: string, sourceIndex: number) => {
    if (saving || loadError) return;
    const change = copyModelEntry(config, sourceProviderName, sourceIndex, sourceProviderName);
    if (!change) return;
    const copied = change.config.providers?.[change.targetProviderName]?.models?.[change.targetIndex];
    setConfig(change.config);
    setSavedOk(false);
    setSaveError(null);
    setModelContextMenu(null);
    setSelection({ type: "model", providerName: change.targetProviderName, index: change.targetIndex });
    if (copied) navigation?.openDetail(copied.name?.trim() || copied.id || t("i18n.newModel"));
  }, [config, loadError, navigation, saving, t]);

  const openModelContextMenu = (providerName: string, index: number, x: number, y: number) => {
    setModelContextMenu({ providerName, index, x, y });
  };

  const modelDragProps = (providerName: string, index: number): HTMLAttributes<HTMLDivElement> => {
    const target = (event: DragEvent<HTMLDivElement>) => {
      const dragged = draggedModelRef.current;
      if (!dragged || dragged.providerName !== providerName) return null;
      const rect = event.currentTarget.getBoundingClientRect();
      const after = event.clientY >= rect.top + rect.height / 2;
      return { from: dragged.index, to: modelDropIndex(dragged.index, index, after), after };
    };
    const endDrag = () => {
      draggedModelRef.current = null;
      setModelDrop(null);
    };
    return {
      draggable: !saving && !loadError,
      onDragStart: (event) => {
        draggedModelRef.current = { providerName, index };
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", String(index));
      },
      onDragOver: (event) => {
        const drop = target(event);
        if (!drop) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        const next = drop.to === drop.from ? null : { providerName, index, after: drop.after };
        setModelDrop((previous) => {
          const unchanged = previous !== null && next !== null
            && previous.providerName === next.providerName
            && previous.index === next.index
            && previous.after === next.after;
          return unchanged ? previous : next;
        });
      },
      onDragLeave: (event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setModelDrop((previous) => previous?.providerName === providerName && previous.index === index ? null : previous);
      },
      onDrop: (event) => {
        const drop = target(event);
        if (!drop) return;
        event.preventDefault();
        moveModel(providerName, drop.from, drop.to);
        endDrag();
      },
      onDragEnd: endDrag,
    };
  };

  const sortModels = useCallback((providerName: string) => {
    if (saving || loadError) return;
    applyModelOrder(sortModelEntries(config, providerName));
  }, [applyModelOrder, config, loadError, saving]);

  const removeModel = useCallback((providerName: string, index: number) => {
    setConfig((prev) => {
      const provider = prev.providers?.[providerName] ?? {};
      const models = [...(provider.models ?? [])];
      models.splice(index, 1);
      return { ...prev, providers: { ...(prev.providers ?? {}), [providerName]: { ...provider, models: models.length ? models : undefined } } };
    });
    setSelection({ type: "provider", name: providerName });
    navigation?.closeDetail();
  }, [navigation]);

  const handleSave = useCallback(async (): Promise<boolean> => {
    if (loading || loadError) {
      setSaveError(loadError ?? t("i18n.loading"));
      return false;
    }
    setSaving(true);
    setSaveError(null);
    setSaveWarning(null);
    setSavedOk(false);
    let draft: ModelsJson = { ...config, collapsedProviders: [...collapsedProviders] };
    const pendingName = providerNameDraft?.name.trim();
    if (providerNameDraft && pendingName && config.providers?.[providerNameDraft.provider]) {
      const renamed = applyProviderRename(config, providerNameDraft.provider, pendingName);
      if (!renamed) {
        setSaveError(t("models.providerNameTaken", { name: pendingName }));
        setSaving(false);
        return false;
      }
      draft = {
        ...renamed,
        collapsedProviders: [...collapsedProviders].map((name) => name === providerNameDraft.provider ? pendingName : name),
      };
    }
    const endpointConflicts = findModelEndpointConflicts(draft);
    if (endpointConflicts.length > 0) {
      setSaveError(`${t("files.conflict")}: the same provider/model ID cannot use multiple endpoints (${endpointConflicts.join("; ")}).`);
      setSaving(false);
      return false;
    }
    try {
      // Hidden-model and provider-visibility writes share models.json's revision with this full save.
      if (hiddenModelsPersistRef.current) {
        const pending = hiddenModelsPersistRef.current;
        const revision = await pending;
        if (!revision) {
          setSaveError("Models configuration changed; reload before saving");
          return false;
        }
        if (hiddenModelsPersistRef.current === pending) hiddenModelsPersistRef.current = null;
        modelsConfigRevisionRef.current = revision;
      }
      if (!remotePeer && collapsedProvidersDirtyRef.current) {
        if (collapsedProvidersConflictRef.current) {
          setSaveError("Models configuration changed; reload before saving");
          return false;
        }
        const pending = collapsedProvidersPersistRef.current ?? persistCollapsedProviders([...collapsedProviders]);
        const revision = await pending;
        collapsedProvidersPersistRef.current = null;
        if (!revision) {
          collapsedProvidersConflictRef.current = true;
          setSaveError("Models configuration changed; reload before saving");
          return false;
        }
        modelsConfigRevisionRef.current = revision;
      }
      draft = normalizeContextWindowOverrides(draft);
      checkProviderEntries(draft);
      checkModelImageLimits(draft);
      const res = await fetch(apiFor(remotePeer, "models-config"), {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          ...(modelsConfigRevisionRef.current ? { "If-Match": `\"${modelsConfigRevisionRef.current}\"` } : {}),
        },
        body: JSON.stringify(draft),
      });
      const d = await readApiJson<{
        success?: boolean;
        error?: string;
        runtimeRefresh?: {
          failedSessionIds?: string[];
          timedOutSessionIds?: string[];
        };
      }>(res);
      if (!res.ok || d.error || d.success !== true) {
        setSaveError(d.error ?? (res.ok ? "Save response did not confirm success" : `HTTP ${res.status}`));
        return false;
      }
      const revision = responseRevision(res);
      if (!revision) {
        setSaveError("Save response did not include a models configuration revision");
        return false;
      }
      modelsConfigRevisionRef.current = revision;
      if (!remotePeer) setCollapsedProvidersRevision(revision);
      collapsedProvidersConflictRef.current = false;
      const refreshIssues = [
        ...(d.runtimeRefresh?.failedSessionIds ?? []),
        ...(d.runtimeRefresh?.timedOutSessionIds ?? []),
      ];
      if (refreshIssues.length > 0) {
        setSaveWarning(t("models.savedWithRefreshWarning", { count: refreshIssues.length }));
      }
      savedProvidersRef.current = JSON.parse(JSON.stringify(draft.providers ?? {}));
      collapsedProvidersDirtyRef.current = false;
      refreshEnabledModels();
      setSavedOk(true);
      setTimeout(() => setSavedOk(false), 2000);
      return true;
    } catch (e) {
      if (e instanceof ProviderEntryError) {
        // Name the provider and select it, so an entry already on disk can be
        // filled in or deleted instead of silently blocking every save.
        setSaveError(t(PROVIDER_ENTRY_MESSAGES[e.problem], { provider: e.provider }));
        setSelection({ type: "provider", name: e.provider });
      } else setSaveError(e instanceof ContextWindowError
        ? t("models.contextInvalid", { model: e.model })
        : e instanceof ModelImageLimitError
          ? t("models.imageResizeLimitInvalid", { model: e.model })
          : e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setSaving(false);
    }
  }, [applyProviderRename, collapsedProviders, config, loadError, loading, persistCollapsedProviders, providerNameDraft, refreshEnabledModels, remotePeer, t]);

  const isMainDirty = useCallback(() => {
    if (!savedProvidersRef.current) return false;
    if (providerNameDraft?.name.trim() && providerNameDraft.name.trim() !== providerNameDraft.provider) return true;
    return JSON.stringify(config.providers ?? {}) !== JSON.stringify(savedProvidersRef.current);
  }, [config.providers, providerNameDraft]);

  const discardMain = useCallback(() => {
    if (!savedProvidersRef.current) return;
    const restored = JSON.parse(JSON.stringify(savedProvidersRef.current));
    setConfig((prev) => ({ ...prev, providers: restored }));
    setProviderNameDraft(null);
    setSaveError(null);
    setSaveWarning(null);
  }, []);

  const isDirty = useCallback(() => {
    if (isMainDirty()) return true;
    if (routingControllerRef.current?.isDirty()) return true;
    if (pluginModelControllerRef.current?.isDirty()) return true;
    return false;
  }, [isMainDirty]);

  const saveAll = useCallback(async (): Promise<boolean> => {
    let allOk = true;
    if (isMainDirty()) {
      const ok = await handleSave();
      if (!ok) allOk = false;
    }
    if (routingControllerRef.current?.isDirty()) {
      const ok = await routingControllerRef.current.save();
      if (!ok) allOk = false;
    }
    if (pluginModelControllerRef.current?.isDirty()) {
      const ok = await pluginModelControllerRef.current.save();
      if (!ok) allOk = false;
    }
    return allOk;
  }, [isMainDirty, handleSave]);

  const discardAll = useCallback(() => {
    if (isMainDirty()) {
      discardMain();
    }
    if (routingControllerRef.current?.isDirty()) {
      routingControllerRef.current.discard();
    }
    if (pluginModelControllerRef.current?.isDirty()) pluginModelControllerRef.current.discard();
  }, [isMainDirty, discardMain]);

  useEffect(() => {
    if (!controllerRef) return;
    controllerRef.current = {
      isDirty,
      save: saveAll,
      discard: discardAll,
    };
    return () => {
      controllerRef.current = null;
    };
  }, [controllerRef, isDirty, saveAll, discardAll]);

  // Retired OpenAI IDs stay in the raw draft for historical/settings compatibility,
  // but they must not appear as current Provider identities in this editor.
  const providers = Object.entries(config.providers ?? {}).filter(([id, entry]) => {
    if (isLegacyOpenAIProvider(id)) return false;
    if (!isOverridesOnly(entry)) return true;
    const managed = oauthProviders.some((provider) => provider.id === id) || apiKeyProviders.some((provider) => provider.id === id);
    return !managed;
  });
  const activeOAuth = oauthProviders.filter((p) => p.loggedIn);
  const activeApiKey = apiKeyProviders.filter((p) => p.configured);

  const managedProviderIds = new Set([...activeOAuth, ...activeApiKey].map((provider) => provider.id));
  const customProviders = providers.filter(([name]) => !managedProviderIds.has(name));
  const hiddenModelCount = customProviders.reduce((count, [providerName, provider]) => (
    count + (provider.models ?? []).filter((model) => model.id && hiddenModels.includes(`${providerName}/${model.id}`)).length
  ), 0);
  const hiddenModelAction = showHiddenModels ? t("models.hideHiddenModels") : t("models.showHiddenModels");
  const hiddenProviderCount = [...managedProviderIds].filter((id) => collapsedProviders.has(id)).length
    + customProviders.filter(([name]) => collapsedProviders.has(name)).length;
  const hiddenProviderAction = showHiddenProviders ? t("models.hideHiddenProviders") : t("models.showHiddenProviders");
  const visibleActiveOAuth = showHiddenProviders
    ? activeOAuth
    : activeOAuth.filter((provider) => !collapsedProviders.has(provider.id));
  const visibleActiveApiKey = showHiddenProviders
    ? activeApiKey
    : activeApiKey.filter((provider) => !collapsedProviders.has(provider.id));
  const visibleCustomProviders = showHiddenProviders
    ? customProviders
    : customProviders.filter(([name]) => !collapsedProviders.has(name));
  // Resolve current detail
  const detailContent = (() => {
    if (!selection) return null;
    if (selection.type === "oauth") {
      const p = oauthProviders.find((p) => p.id === selection.providerId);
      if (!p) return null;
      return <OAuthDetail key={p.id} provider={p} peer={remotePeer} onRefresh={refreshAuthProviders} enabledModels={enabledModels} contextSettings={contextSettings(p.id)} />;
    }
    if (selection.type === "apikey") {
      const p = apiKeyProviders.find((p) => p.id === selection.providerId);
      if (!p) return null;
      return <ApiKeyDetail key={p.id} provider={p} peer={remotePeer} onRefresh={refreshAuthProviders} enabledModels={enabledModels} contextSettings={contextSettings(p.id)} />;
    }
    if (selection.type === "provider") {
      const provider = config.providers?.[selection.name];
      if (!provider) return null;
      return (
        <ProviderDetail
          key={selection.name}
          name={selection.name}
          peer={remotePeer}
          editingName={providerNameDraft?.provider === selection.name ? providerNameDraft.name : selection.name}
          onEditingNameChange={(name) => setProviderNameDraft(name === selection.name ? null : { provider: selection.name, name })}
          enabledModels={enabledModels}
          provider={provider}
          onChange={(p) => updateProvider(selection.name, p)}
          onRename={(n) => renameProvider(selection.name, n)}
          onDelete={() => deleteProvider(selection.name)}
          onAddModels={(models) => addDiscoveredModels(selection.name, models)}
        />
      );
    }
    const provider = config.providers?.[selection.providerName];
    const model = provider?.models?.[selection.index];
    if (!model) return null;
    const levelKey = `${selection.providerName}:${model.id}`;
    return (
      <ModelDetail
        key={`${selection.providerName}-${selection.index}`}
        providerName={selection.providerName}
        provider={provider}
        model={model}
        peer={remotePeer}
        availableThinkingLevels={thinkingLevels[levelKey] ?? []}
        onChange={(m) => updateModel(selection.providerName, selection.index, m)}
        onDelete={() => removeModel(selection.providerName, selection.index)}
      />
    );
  })();

  const contextModel = modelContextMenu
    ? config.providers?.[modelContextMenu.providerName]?.models?.[modelContextMenu.index]
    : undefined;
  const modelContextMenuElement = modelContextMenu && contextModel ? (
    <div
      role="menu"
      aria-label={t("models.modelActions")}
      data-model-context-menu="true"
      onContextMenu={(event) => event.preventDefault()}
      style={{
        position: "fixed",
        left: Math.max(8, Math.min(modelContextMenu.x, window.innerWidth - 240)),
        top: Math.max(8, Math.min(modelContextMenu.y, window.innerHeight - 52)),
        minWidth: 232,
        padding: 4,
        border: "1px solid var(--border)",
        borderRadius: 5,
        background: "var(--bg-panel)",
        boxShadow: "0 8px 24px rgba(0,0,0,0.18)",
        zIndex: 10001,
      }}
    >
      <button
        type="button"
        role="menuitem"
        disabled={saving || loadError !== null}
        onClick={() => copyModelToProvider(modelContextMenu.providerName, modelContextMenu.index)}
        style={{
          display: "flex",
          alignItems: "center",
          width: "100%",
          minHeight: 30,
          padding: "0 8px",
          border: 0,
          borderRadius: 4,
          background: "transparent",
          color: "var(--text)",
          font: "inherit",
          fontSize: 12,
          textAlign: "left",
          cursor: saving || loadError !== null ? "not-allowed" : "pointer",
          opacity: saving || loadError !== null ? 0.5 : 1,
        }}
        onMouseEnter={(event) => { if (!event.currentTarget.disabled) event.currentTarget.style.background = "var(--bg-hover)"; }}
        onMouseLeave={(event) => { event.currentTarget.style.background = "transparent"; }}
      >
        {t("models.copyModelToProvider")}
      </button>
    </div>
  ) : null;

  const modalContent = (
      <div style={{ width: isMobile ? "calc(100vw - 16px)" : (embedded ? "100%" : 860), maxWidth: embedded ? "100%" : "calc(100vw - 16px)", height: isMobile ? "calc(100dvh - 16px)" : (embedded ? "100%" : "78vh"), maxHeight: embedded ? "100%" : "calc(100dvh - 16px)", background: "var(--bg)", border: embedded ? "none" : "1px solid var(--border)", borderRadius: embedded ? 0 : 10, display: "flex", flexDirection: "column", boxShadow: embedded ? "none" : "0 8px 32px rgba(0,0,0,0.18)", overflow: "hidden", flex: embedded ? 1 : undefined }}>

        {!embedded && (
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "12px 18px", borderBottom: "1px solid var(--border)", flexShrink: 0 }}>
            <span style={{ fontSize: 15, fontWeight: 700, color: "var(--text)" }}>{t("common.models")}</span>
            <button onClick={handleClose} aria-label="Close" title="Close" style={{ background: "none", border: "none", color: "var(--text-muted)", cursor: "pointer", display: "inline-flex", alignItems: "center", justifyContent: "center", padding: "4px 6px" }}><X size={17} strokeWidth={1.8} /></button>
          </div>
        )}

        {/* Model tabs: main / generation / routing / plugins */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, minHeight: 47, boxSizing: "border-box", padding: isMobile ? "6px 10px 0" : "10px 18px 0", borderBottom: "1px solid var(--border)", flexShrink: 0 }}>
          <div style={{ display: "flex", gap: 4, minWidth: 0, overflowX: "auto", scrollbarWidth: "none", flexWrap: "nowrap" }}>
          {([
            { key: "main" as const, label: t("models.tabMain"), Icon: Bot },
            { key: "gen" as const, label: t("models.tabGen"), Icon: ImagePlus },
            { key: "routing" as const, label: t("models.tabRouting"), Icon: GitFork },
            { key: "plugins" as const, label: t("models.tabPluginModels"), Icon: Minimize2 },
          ]).map((tab) => {
            const active = modelTab === tab.key;
            const Icon = tab.Icon;
            return (
              <button
                key={tab.key}
                type="button"
                onClick={() => {
                  if (tab.key !== modelTab) navigation?.closeDetail();
                  setModelTab(tab.key);
                  setVisitedModelTabs((visited) => visited.has(tab.key) ? visited : new Set([...visited, tab.key]));
                }}
                style={{
                  display: "inline-flex", alignItems: "center", gap: 5,
                  padding: isMobile ? "6px 8px" : "6px 14px",
                  border: "none",
                  borderBottom: active ? "2px solid var(--accent)" : "2px solid transparent",
                  background: "none",
                  color: active ? "var(--text)" : "var(--text-muted)",
                  cursor: "pointer",
                  fontSize: isMobile ? 12 : 13,
                  fontWeight: active ? 600 : 400,
                  whiteSpace: "nowrap",
                  flexShrink: 0,
                }}
              >
                <Icon size={14} strokeWidth={1.8} />
                <span>{tab.label}</span>
              </button>
            );
          })}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, paddingBottom: 6, flex: "1 1 auto", minWidth: 0, justifyContent: "flex-end" }}>
            {!isMobile && modelTab !== "plugins" && (
              <code style={{ fontSize: 11, color: "var(--text-muted)", fontFamily: "var(--font-mono)", flex: "0 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {modelTab === "gen" ? "~/.pi/agent/image-generation.json" : modelTab === "routing" ? "~/.pi/agent/model-routing.json" : "~/.pi/agent/models.json"}
              </code>
            )}
            {onOpenFile && modelTab !== "plugins" && (
              <button
                type="button"
                onClick={() => onOpenFile(modelTab === "gen" ? "~/.pi/agent/image-generation.json" : modelTab === "routing" ? "~/.pi/agent/model-routing.json" : "~/.pi/agent/models.json")}
                title={t("settings.openInReaderTitle")}
                aria-label={t("settings.openInReaderTitle")}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  width: 22,
                  height: 22,
                  padding: 0,
                  boxSizing: "border-box",
                  flex: "0 0 22px",
                  borderRadius: 4,
                  border: "1px solid var(--border)",
                  background: "var(--bg-panel)",
                  color: "var(--accent, #3b82f6)",
                  cursor: "pointer",
                }}
              >
                <ExternalLink size={13} strokeWidth={2} />
              </button>
            )}
          </div>
        </div>

        {/* Body */}
        {visitedModelTabs.has("main") ? (
        <div className="settings-phone-split" style={{ flex: 1, display: modelTab === "main" ? "flex" : "none", flexDirection: isMobile ? "column" : "row", overflow: "hidden" }}>

          {/* Left: tree */}
          <div className="settings-phone-list" style={{
            width: isMobile ? "100%" : 210,
            maxHeight: isMobile ? "40vh" : undefined,
            borderRight: isMobile ? "none" : "1px solid var(--border)",
            borderBottom: isMobile ? "1px solid var(--border)" : "none",
            display: "flex", flexDirection: "column", flexShrink: 0, background: "var(--bg-panel)",
          }}>
            <div style={{ flex: 1, overflowY: "auto", padding: "8px 6px" }}>
              {/* Active OAuth subscriptions */}
              {visibleActiveOAuth.map((p) => {
                const isSelected = selection?.type === "oauth" && selection.providerId === p.id;
                const isProviderCollapsed = collapsedProviders.has(p.id);
                return (
                  <div
                    key={p.id}
                    role="button"
                    tabIndex={0}
                    onKeyDown={activateConfigRowOnKeyDown}
                    onClick={() => { setSelection({ type: "oauth", providerId: p.id }); navigation?.openDetail(p.name); }}
                    style={{ display: "flex", alignItems: "center", gap: 7, padding: "5px 8px", borderRadius: 5, cursor: "pointer", background: isSelected ? "var(--bg-selected)" : "none" }}
                    onMouseEnter={(e) => { if (!isSelected) e.currentTarget.style.background = "var(--bg-hover)"; }}
                    onMouseLeave={(e) => { if (!isSelected) e.currentTarget.style.background = "none"; }}
                  >
                    <ProviderIcon id={p.id} size={11} />
                    <span style={{ fontSize: 12, color: "var(--text)", flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.name}</span>
                    <button
                      type="button"
                      aria-label={t(isProviderCollapsed ? "models.showProviderModels" : "models.hideProviderModels")}
                      aria-pressed={isProviderCollapsed}
                      title={t(isProviderCollapsed ? "models.showProviderModels" : "models.hideProviderModels")}
                      onClick={(e) => { e.stopPropagation(); toggleProviderModels(p.id); }}
                      style={{ width: 22, height: 22, padding: 0, border: "none", borderRadius: 4, background: "none", color: isProviderCollapsed ? "var(--text-dim)" : "var(--accent)", cursor: "pointer", display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}
                    >
                      {isProviderCollapsed ? <EyeOff size={14} strokeWidth={1.8} /> : <Eye size={14} strokeWidth={1.8} />}
                    </button>
                  </div>
                );
              })}

              {/* Active API key providers */}
              {visibleActiveApiKey.map((p) => {
                const isSelected = selection?.type === "apikey" && selection.providerId === p.id;
                const isProviderCollapsed = collapsedProviders.has(p.id);
                return (
                  <div
                    key={p.id}
                    role="button"
                    tabIndex={0}
                    onKeyDown={activateConfigRowOnKeyDown}
                    onClick={() => { setSelection({ type: "apikey", providerId: p.id }); navigation?.openDetail(p.displayName); }}
                    style={{ display: "flex", alignItems: "center", gap: 7, padding: "5px 8px", borderRadius: 5, cursor: "pointer", background: isSelected ? "var(--bg-selected)" : "none" }}
                    onMouseEnter={(e) => { if (!isSelected) e.currentTarget.style.background = "var(--bg-hover)"; }}
                    onMouseLeave={(e) => { if (!isSelected) e.currentTarget.style.background = "none"; }}
                  >
                    <ProviderIcon id={p.id} size={11} />
                    <span style={{ fontSize: 12, color: "var(--text)", flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.displayName}</span>
                    <button
                      type="button"
                      aria-label={t(isProviderCollapsed ? "models.showProviderModels" : "models.hideProviderModels")}
                      aria-pressed={isProviderCollapsed}
                      title={t(isProviderCollapsed ? "models.showProviderModels" : "models.hideProviderModels")}
                      onClick={(e) => { e.stopPropagation(); toggleProviderModels(p.id); }}
                      style={{ width: 22, height: 22, padding: 0, border: "none", borderRadius: 4, background: "none", color: isProviderCollapsed ? "var(--text-dim)" : "var(--accent)", cursor: "pointer", display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}
                    >
                      {isProviderCollapsed ? <EyeOff size={14} strokeWidth={1.8} /> : <Eye size={14} strokeWidth={1.8} />}
                    </button>
                  </div>
                );
              })}

              {/* Divider before custom providers, only when there are active managed providers */}
              {(visibleActiveOAuth.length > 0 || visibleActiveApiKey.length > 0) && visibleCustomProviders.length > 0 && (
                <div style={{ margin: "4px 8px", borderTop: "1px solid var(--border)" }} />
              )}

              {/* Custom providers */}
              {loading ? (
                 <div style={{ padding: "10px 8px", fontSize: 12, color: "var(--text-muted)" }}>{t("i18n.loading")}</div>
              ) : visibleCustomProviders.map(([pName, pData]) => {
                const isProviderSelected = selection?.type === "provider" && selection.name === pName;
                const isProviderCollapsed = collapsedProviders.has(pName);
                const providerDropTarget = providerDrop?.name === pName ? providerDrop : null;
                const models = pData.models ?? [];
                const visibleModels = models
                  .map((model, index) => ({ model, index }))
                  .filter(({ model }) => showHiddenModels || !model.id || !hiddenModels.includes(`${pName}/${model.id}`));
                return (
                  <div key={pName} style={{ marginBottom: 2 }}>
                    {/* Provider row */}
                    <div
                      role="button"
                      tabIndex={0}
                      {...providerDragProps(pName)}
                      onKeyDown={activateConfigRowOnKeyDown}
                      onClick={() => { setSelection({ type: "provider", name: pName }); navigation?.openDetail(pName); }}
                      style={{ display: "flex", alignItems: "center", gap: 6, padding: "7px 8px", borderRadius: 5, cursor: "pointer", background: isProviderSelected ? "var(--bg-selected)" : "none", boxShadow: providerDropTarget ? `inset 0 ${providerDropTarget.after ? "-2px" : "2px"} 0 var(--accent)` : undefined }}
                      onMouseEnter={(e) => { if (!isProviderSelected) e.currentTarget.style.background = "var(--bg-hover)"; }}
                      onMouseLeave={(e) => { if (!isProviderSelected) e.currentTarget.style.background = "none"; }}
                    >
                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ color: "var(--text-dim)", flexShrink: 0 }}>
                        <rect x="4" y="4" width="16" height="16" rx="2" /><rect x="9" y="9" width="6" height="6" />
                        <line x1="9" y1="1" x2="9" y2="4" /><line x1="15" y1="1" x2="15" y2="4" />
                        <line x1="9" y1="20" x2="9" y2="23" /><line x1="15" y1="20" x2="15" y2="23" />
                        <line x1="20" y1="9" x2="23" y2="9" /><line x1="20" y1="14" x2="23" y2="14" />
                        <line x1="1" y1="9" x2="4" y2="9" /><line x1="1" y1="14" x2="4" y2="14" />
                      </svg>
                      <span style={{ fontSize: 12, fontWeight: isProviderSelected ? 600 : 400, color: "var(--text)", fontFamily: "var(--font-mono)", flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {pName}
                      </span>
                      <button
                        type="button"
                        aria-label={t(isProviderCollapsed ? "models.showProviderModels" : "models.hideProviderModels")}
                        aria-pressed={isProviderCollapsed}
                        title={t(isProviderCollapsed ? "models.showProviderModels" : "models.hideProviderModels")}
                        onClick={(e) => { e.stopPropagation(); toggleProviderModels(pName); }}
                        style={{ width: 22, height: 22, padding: 0, border: "none", borderRadius: 4, background: "none", color: isProviderCollapsed ? "var(--text-dim)" : "var(--accent)", cursor: "pointer", display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}
                      >
                        {isProviderCollapsed ? <EyeOff size={14} strokeWidth={1.8} /> : <Eye size={14} strokeWidth={1.8} />}
                      </button>
                    </div>

                    {!isProviderCollapsed && <>
                    {/* Model rows */}
                    {visibleModels.map(({ model: m, index: i }, visibleIndex) => {
                      const isModelSelected = selection?.type === "model" && selection.providerName === pName && selection.index === i;
                      const drop = modelDrop?.providerName === pName && modelDrop.index === i ? modelDrop : null;
                      return (
                        <div
                          key={i}
                          role="button"
                          tabIndex={0}
                          aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown ContextMenu"
                          {...modelDragProps(pName, i)}
                          onContextMenu={(event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            openModelContextMenu(pName, i, event.clientX, event.clientY);
                          }}
                          onKeyDown={(event) => {
                            if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                              event.preventDefault();
                              const rect = event.currentTarget.getBoundingClientRect();
                              openModelContextMenu(pName, i, rect.left, rect.bottom);
                              return;
                            }
                            if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
                              const target = visibleModels[visibleIndex + (event.key === "ArrowUp" ? -1 : 1)]?.index;
                              if (target === undefined) return;
                              event.preventDefault();
                              moveModel(pName, i, target);
                              return;
                            }
                            activateConfigRowOnKeyDown(event);
                          }}
                          onClick={() => { setSelection({ type: "model", providerName: pName, index: i }); navigation?.openDetail(m.name?.trim() || m.id || t("i18n.newModel")); }}
                          style={{ display: "flex", alignItems: "center", gap: 6, padding: "5px 8px 5px 26px", borderRadius: 5, cursor: "pointer", background: isModelSelected ? "var(--bg-selected)" : "none", boxShadow: drop ? `inset 0 ${drop.after ? "-2px" : "2px"} 0 var(--accent)` : undefined }}
                          onMouseEnter={(e) => { if (!isModelSelected) e.currentTarget.style.background = "var(--bg-hover)"; }}
                          onMouseLeave={(e) => { if (!isModelSelected) e.currentTarget.style.background = "none"; }}
                        >
                          <span title={m.id || undefined} style={{ fontSize: 11, fontFamily: "var(--font-mono)", color: m.id ? "var(--text-muted)" : "var(--text-dim)", flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                             {m.name?.trim() || m.id || t("i18n.newModel")}
                          </span>
                          {m.reasoning && (
                            <span style={{ fontSize: 9, padding: "1px 4px", background: "rgba(99,102,241,0.12)", color: "rgba(99,102,241,0.8)", borderRadius: 3, flexShrink: 0 }}>T</span>
                          )}
                          {m.id && (() => {
                            const hidden = hiddenModels.includes(pName + "/" + m.id);
                            return (
                              <button
                                type="button"
                                draggable={false}
                                onDragStart={(event) => event.stopPropagation()}
                                aria-label={t(hidden ? "models.showModel" : "models.hideModel")}
                                aria-pressed={hidden}
                                title={t(hidden ? "models.showModel" : "models.hideModel")}
                                onClick={(e) => { e.stopPropagation(); toggleModelHidden(pName, m.id); }}
                                style={{ width: 20, height: 20, padding: 0, border: "none", borderRadius: 4, background: "none", color: hidden ? "var(--text-dim)" : "var(--accent)", cursor: "pointer", display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}
                              >
                                {hidden ? <EyeOff size={13} strokeWidth={1.8} /> : <Eye size={13} strokeWidth={1.8} />}
                              </button>
                            );
                          })()}
                        </div>
                      );
                    })}

                    {/* Add model button and A–Z sort */}
                    <div className="models-sidebar-model-footer">
                      <div
                        role="button"
                        tabIndex={0}
                        onKeyDown={activateConfigRowOnKeyDown}
                        onClick={(e) => { e.stopPropagation(); addModel(pName); navigation?.openDetail(t("i18n.newModel")); }}
                        style={{ display: "flex", alignItems: "center", gap: 4, padding: "4px 8px 4px 26px", borderRadius: 5, cursor: "pointer", color: "var(--text-dim)", flex: 1, minWidth: 0 }}
                        onMouseEnter={(e) => { e.currentTarget.style.color = "var(--accent)"; e.currentTarget.style.background = "var(--bg-hover)"; }}
                        onMouseLeave={(e) => { e.currentTarget.style.color = "var(--text-dim)"; e.currentTarget.style.background = "none"; }}
                      >
                        <span style={{ fontSize: 11 }}>+ {t("i18n.model")}</span>
                      </div>
                      <button
                        type="button"
                        className="models-sidebar-sort-button"
                        aria-label={t("models.sortByName")}
                        title={t("models.sortByName")}
                        disabled={saving || loadError !== null || models.length < 2}
                        onClick={() => sortModels(pName)}
                      >
                        A–Z
                      </button>
                    </div>
                    </>}
                  </div>
                );
              })}
            </div>

            {/* Add provider */}
            <div style={{ borderTop: "1px solid var(--border)", padding: "8px 6px" }}>
              <button onClick={() => setPickerOpen(true)} style={{
                display: "flex", alignItems: "center", justifyContent: "center", gap: 5,
                width: "100%", padding: "6px 0", background: "none", border: "1px dashed var(--border)", borderRadius: 5,
                color: "var(--text-muted)", cursor: "pointer", fontSize: 12,
              }}
                onMouseEnter={(e) => { e.currentTarget.style.borderColor = "var(--accent)"; e.currentTarget.style.color = "var(--accent)"; }}
                onMouseLeave={(e) => { e.currentTarget.style.borderColor = "var(--border)"; e.currentTarget.style.color = "var(--text-muted)"; }}
              >
                 + {t("i18n.addProvider")}
              </button>
            </div>
          </div>

          {/* Right: detail */}
          <div className="settings-phone-detail" style={{ flex: 1, overflowY: "auto", padding: 20 }}>
            {loading ? null : detailContent ?? (
              <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-dim)", fontSize: 13 }}>
                 {t("i18n.selectProviderModel")}
              </div>
            )}
          </div>
        </div>
        ) : null}

        {/* Footer */}
        {modelTab === "main" ? (
        <div className="settings-form-footer">
          {(saveError || saveWarning) && (
            <span style={{ minWidth: 0, flex: 1, overflowWrap: "anywhere", fontSize: 12, color: saveError ? "#f87171" : "#fbbf24" }}>
              {saveError ?? saveWarning}
            </span>
          )}
          <ConfigButton
            type="button"
            onClick={() => setShowHiddenModels((value) => !value)}
            disabled={hiddenModelCount === 0}
            aria-label={hiddenModelAction}
            aria-pressed={showHiddenModels}
            title={hiddenModelAction}
          >
            {showHiddenModels ? <Eye size={14} strokeWidth={1.8} /> : <EyeOff size={14} strokeWidth={1.8} />}
            <span>{hiddenModelAction}</span>
          </ConfigButton>
          <ConfigButton
            type="button"
            onClick={() => setShowHiddenProviders((value) => !value)}
            disabled={hiddenProviderCount === 0}
            aria-label={hiddenProviderAction}
            aria-pressed={showHiddenProviders}
            title={hiddenProviderAction}
          >
            {showHiddenProviders ? <Eye size={14} strokeWidth={1.8} /> : <EyeOff size={14} strokeWidth={1.8} />}
            <span>{hiddenProviderAction}</span>
          </ConfigButton>
          <ConfigButton
            type="button"
            onClick={() => {
              discardAll();
              onClose();
            }}
            title={t("settings.discardUnsavedHint")}
          >
             {t("settings.discardUnsaved")}
          </ConfigButton>
          <ConfigButton className={savedOk ? "is-success" : undefined} variant="primary"
            type="button"
            onClick={handleSave}
            disabled={saving || savedOk}
          >
            {savedOk && (
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"
                style={{ strokeDasharray: 18, animation: "saved-check-draw 0.35s ease forwards", flexShrink: 0 }}>
                <polyline points="20 6 9 17 4 12" />
              </svg>
            )}
             <span>{savedOk ? t("i18n.saved") : saving ? t("i18n.saving") : t("i18n.save")}</span>
          </ConfigButton>
        </div>
        ) : null}
        {visitedModelTabs.has("routing") && (
          <div style={{ display: modelTab === "routing" ? "flex" : "none", flex: 1, minHeight: 0, flexDirection: "column", background: "var(--bg)", overflow: "hidden" }}>
            <ModelRoutingConfig
              remotePeer={remotePeer}
              providers={config.providers ?? {}}
              availableModels={availableModels}
              onClose={onClose}
              onSaved={() => {
                setSavedToast(true);
                setTimeout(() => setSavedToast(false), 2000);
              }}
              controllerRef={routingControllerRef}
            />
          </div>
        )}
        {visitedModelTabs.has("plugins") && (
          <div style={{ display: modelTab === "plugins" ? "flex" : "none", flex: 1, minHeight: 0, flexDirection: "column", background: "var(--bg)", overflow: "hidden" }}>
            <PluginModelConfig key={remotePeer ?? "local"} cwd={cwd} remotePeer={remotePeer} onClose={onClose} controllerRef={pluginModelControllerRef} />
          </div>
        )}
        {visitedModelTabs.has("gen") && (
          <div style={{ display: modelTab === "gen" ? "flex" : "none", flex: 1, minHeight: 0, flexDirection: "column", overflowY: "auto", background: "var(--bg)" }}>
            <ImageGenSections sessionFile={sessionFile} cwd={cwd} remotePeer={remotePeer} onChanged={() => { changedRef.current = true; }} />
          </div>
        )}
      </div>
  );

  return (
    <>
      {embedded ? (
        modalContent
      ) : (
        <div style={{ position: "fixed", inset: 0, zIndex: 1000, background: "rgba(0,0,0,0.35)", display: "flex", alignItems: "center", justifyContent: "center" }}
          onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
          {modalContent}
        </div>
      )}
      {modelContextMenuElement}
      {savedToast && (
      <div style={{ position: "fixed", bottom: 28, left: "50%", transform: "translateX(-50%)", zIndex: 1200, background: "#16a34a", color: "#fff", padding: "8px 18px", borderRadius: 8, fontSize: 13, fontWeight: 600, boxShadow: "0 4px 16px rgba(0,0,0,0.25)", animation: "saved-pop 0.3s ease" }}>
        ✓ {t("i18n.saved")}
      </div>
    )}
    {pickerOpen && (
      <AddProviderPicker
        oauthProviders={oauthProviders}
        apiKeyProviders={apiKeyProviders}
        onSelectOAuth={(id) => { setSelection({ type: "oauth", providerId: id }); navigation?.openDetail(oauthProviders.find((provider) => provider.id === id)?.name ?? id); }}
        onSelectApiKey={(id) => { setSelection({ type: "apikey", providerId: id }); navigation?.openDetail(apiKeyProviders.find((provider) => provider.id === id)?.displayName ?? id); }}
        onAddCustom={() => { addCustomProvider(); navigation?.openDetail(t("i18n.addProvider")); }}
        onClose={() => setPickerOpen(false)}
      />
    )}
    </>
  );
}
