"use client";

import { useCallback, useMemo, useState } from "react";
import { copyText } from "@/lib/clipboard";
import type {
  PromptRange,
  RuntimeContextSource,
  RuntimeExtensionInspection,
  RuntimeHarnessComponentEstimate,
  RuntimeInspection,
  RuntimeMcpInspection,
  RuntimeSkillInspection,
  RuntimeToolInspection,
} from "@/lib/runtime-inspection";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import { extensionDisplayName, pluginNameFromSource, pluginSourceKind } from "@/lib/plugin-source";
import type { ToolEntry } from "@/lib/tool-presets";

interface Props {
  prompt: string | null;
  inspection: RuntimeInspection | null;
  /** Fallback live declarations for SDK snapshots that do not carry tools. */
  tools?: ToolEntry[] | null;
}

type InspectorTab = "prompt" | "context" | "tools" | "skills" | "extensions" | "mcp";

const TABS: Array<{ id: InspectorTab; key: string }> = [
  { id: "prompt", key: "system.inspection.prompt" },
  { id: "context", key: "system.inspection.context" },
  { id: "tools", key: "system.inspection.tools" },
  { id: "skills", key: "system.inspection.skills" },
  { id: "extensions", key: "system.inspection.extensions" },
  { id: "mcp", key: "system.inspection.mcp" },
];

function rangeLabel(range: PromptRange | undefined, t: (key: string, params?: Record<string, string | number>) => string): string | null {
  if (!range) return null;
  return t("system.inspection.promptLine", { start: range.startLine, end: range.endLine });
}

function hashLabel(hash: string | undefined): string | null {
  return hash ? `${hash.slice(0, 12)}…` : null;
}

export function formatCompactCount(count: number, locale: string): string {
  const normalized = Number.isFinite(count) ? count : 0;
  const absolute = Math.abs(normalized);
  const units = [
    { value: 1_000_000_000, suffix: "B" },
    { value: 1_000_000, suffix: "M" },
    { value: 1_000, suffix: "K" },
  ];
  let unitIndex = units.findIndex((unit) => absolute >= unit.value);
  if (unitIndex < 0) return normalized.toLocaleString(locale);
  let value = normalized / units[unitIndex].value;
  if (unitIndex > 0 && Math.abs(Number(value.toFixed(2))) >= 1_000) {
    unitIndex -= 1;
    value = normalized / units[unitIndex].value;
  }
  return `${value.toLocaleString(locale, { maximumFractionDigits: 2 })}${units[unitIndex].suffix}`;
}

function jsonText(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? "null";
  } catch {
    return "[unserializable]";
  }
}

function sourceText(source: { source: string; scope: string; origin: string } | null, unknownLabel: string): string {
  if (!source) return unknownLabel;
  return `${source.source} · ${source.scope} · ${source.origin}`;
}

function StatusPill({ children, tone = "muted" }: { children: React.ReactNode; tone?: "good" | "warn" | "muted" | "project" }) {
  const colors = {
    good: { color: "#166534", background: "rgba(34,197,94,0.10)", border: "rgba(34,197,94,0.22)" },
    warn: { color: "#9a3412", background: "rgba(249,115,22,0.10)", border: "rgba(249,115,22,0.24)" },
    muted: { color: "var(--text-muted)", background: "var(--bg-hover)", border: "var(--border)" },
    project: { color: "rgba(67,56,202,0.92)", background: "rgba(99,102,241,0.12)", border: "rgba(99,102,241,0.24)" },
  }[tone];
  return (
    <span style={{ display: "inline-flex", alignItems: "center", minHeight: 20, padding: "1px 7px", border: `1px solid ${colors.border}`, borderRadius: 5, color: colors.color, background: colors.background, fontSize: 10, lineHeight: 1.2, whiteSpace: "nowrap" }}>
      {children}
    </span>
  );
}

type RuntimeSource = NonNullable<RuntimeSkillInspection["sourceInfo"]>;
type RuntimeResourceKind = "skill" | "extension";

function runtimeSourceLabel(
  source: RuntimeSource,
  resourceKind: RuntimeResourceKind,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  const kindKey = pluginSourceKind(source.source) === "npm"
    ? "system.inspection.sourceNpm"
    : pluginSourceKind(source.source) === "git"
      ? "system.inspection.sourceGit"
      : "system.inspection.sourceLocal";
  const kindLabel = t(kindKey);
  if (resourceKind === "skill" && source.origin !== "package") return t("system.inspection.localSkill");
  if (resourceKind === "skill" && source.origin === "package") {
    const pluginName = pluginNameFromSource(source.source);
    const normalizedName = pluginName.trim().toLowerCase();
    if (pluginName && !["local", "auto", "user", "project", "cli"].includes(normalizedName)) {
      return `${kindLabel} · ${pluginName}`;
    }
  }
  return kindLabel;
}

function runtimeScopeLabel(
  source: RuntimeSource,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  return source.scope === "project"
    ? t("system.inspection.scopeProject")
    : source.scope === "temporary"
      ? t("system.inspection.scopeTemporary")
      : t("system.inspection.scopeGlobal");
}

function RuntimeSourceTags({
  source,
  resourceKind,
  t,
}: {
  source: RuntimeSource | null;
  resourceKind: RuntimeResourceKind;
  t: (key: string, params?: Record<string, string | number>) => string;
}) {
  if (!source) return <StatusPill>{t("system.inspection.unknownSource")}</StatusPill>;
  return (
    <>
      <StatusPill>{runtimeSourceLabel(source, resourceKind, t)}</StatusPill>
      <StatusPill tone={source.scope === "project" ? "project" : "muted"}>{runtimeScopeLabel(source, t)}</StatusPill>
    </>
  );
}

function SourceMeta({ source, unknownLabel }: { source: { source: string; scope: string; origin: string } | null; unknownLabel: string }) {
  return <span style={{ color: "var(--text-dim)", overflowWrap: "anywhere" }}>{sourceText(source, unknownLabel)}</span>;
}

function PromptRangeMeta({ range, t }: { range?: PromptRange; t: (key: string, params?: Record<string, string | number>) => string }) {
  const label = rangeLabel(range, t);
  return label ? <span style={{ color: "var(--accent)" }}>{label}</span> : null;
}

function SectionEmpty({ children }: { children: React.ReactNode }) {
  return <div style={{ padding: "24px 16px", color: "var(--text-muted)", fontSize: 12, textAlign: "center", fontStyle: "italic" }}>{children}</div>;
}

const INLINE_EXTENSION_LABEL_KEYS: Record<string, string> = {
  "pi-web-session-control": "i18n.builtinRuntimeExtensionSessionControl",
  "pi-web-project-command-environment": "i18n.builtinRuntimeExtensionProjectCommandEnvironment",
  "pi-web-project-command-powershell": "i18n.builtinRuntimeExtensionPowerShell",
  "pi-web-worktree-create": "i18n.builtinRuntimeExtensionWorktreeCreate",
  "pi-web-subagents": "i18n.builtinRuntimeExtensionSubagents",
};

function rawHarnessSourceName(source: string | undefined, t: (key: string, params?: Record<string, string | number>) => string): string {
  if (!source || source === "unknown") return t("system.inspection.unknownSource");
  if (source === "builtin") return t("system.inspection.sourceBuiltin");
  if (source.startsWith("builtin:")) {
    const builtinName = source.slice("builtin:".length);
    if (builtinName === "codemode") return "Pi Codemode";
    if (builtinName === "tool-search") return "Pi Tool Search";
    return `Pi ${builtinName}`;
  }
  if (source === "inline") return t("system.inspection.sourceInline");
  if (source.startsWith("inline:")) {
    const inlineName = source.slice("inline:".length);
    const labelKey = INLINE_EXTENSION_LABEL_KEYS[inlineName];
    if (labelKey) return t(labelKey);
    return inlineName.startsWith("pi-web-") ? inlineName.slice("pi-web-".length) : inlineName;
  }
  if (pluginSourceKind(source) === "local" && /\.(?:[cm]?[jt]sx?|mjs|cjs)$/i.test(source)) {
    return extensionDisplayName(source);
  }
  return pluginNameFromSource(source);
}

function duplicatedHarnessSourceNames(components: RuntimeHarnessComponentEstimate[], t: (key: string, params?: Record<string, string | number>) => string): Set<string> {
  const seen = new Map<string, Set<string>>();
  for (const item of components) {
    if (item.id !== "tool:source") continue;
    const label = rawHarnessSourceName(item.source, t);
    const rawSet = seen.get(label) ?? new Set<string>();
    rawSet.add(item.source ?? "");
    seen.set(label, rawSet);
  }
  const duplicated = new Set<string>();
  for (const [label, rawSet] of seen) {
    if (rawSet.size > 1) duplicated.add(label);
  }
  return duplicated;
}

function harnessSourceLabel(
  source: string | undefined,
  t: (key: string, params?: Record<string, string | number>) => string,
  duplicatedNames?: Set<string>,
): string {
  const base = rawHarnessSourceName(source, t);
  if (
    !source
    || source === "builtin"
    || source.startsWith("builtin:")
    || source === "inline"
    || source.startsWith("inline:")
    || source === "unknown"
    || !duplicatedNames?.has(base)
  ) {
    return base;
  }
  const kindKey = pluginSourceKind(source) === "npm"
    ? "system.inspection.sourceNpm"
    : pluginSourceKind(source) === "git"
      ? "system.inspection.sourceGit"
      : "system.inspection.sourceLocal";
  return `${base} (${t(kindKey)})`;
}

function harnessComponentLabel(
  item: RuntimeHarnessComponentEstimate,
  t: (key: string, params?: Record<string, string | number>) => string,
  duplicatedNames?: Set<string>,
  compactSource = false,
): string {
  const labels: Record<string, string> = {
    "system-prompt": "system.inspection.componentSystemPrompt",
    "tool-declarations": "system.inspection.componentToolDeclarations",
    "prompt:agent-files": "system.inspection.componentAgentFiles",
    "prompt:system-prompt-file": "system.inspection.componentSystemPromptFile",
    "prompt:append-system-prompts": "system.inspection.componentAppendPrompts",
    "prompt:skills": "system.inspection.componentSkillList",
    "prompt:rules": "system.inspection.componentPromptRules",
    "prompt:tool-catalog": "system.inspection.componentToolCatalog",
    "prompt:mcp": "system.inspection.componentMcpPrompt",
    "prompt:docs": "system.inspection.componentPromptDocs",
    "prompt:base": "system.inspection.componentPromptBase",
    "prompt:other": "system.inspection.componentOtherPrompt",
    "tool:mcp:initial": "system.inspection.componentMcpSchemas",
    "tool:mcp:dynamic": "system.inspection.componentMcpDynamic",
    "tool:dynamic": "system.inspection.componentDynamicTools",
    "tool:serialization:initial": "system.inspection.componentSerialization",
  };
  if (item.id === "prompt:agent-files") {
    return t(item.source === "global"
      ? "system.inspection.componentGlobalAgentFile"
      : item.source === "project"
        ? "system.inspection.componentProjectAgentFile"
        : "system.inspection.componentOtherAgentFiles");
  }
  const key = labels[item.id];
  if (key) return t(key);
  if (item.id === "prompt:section") {
    return `${t("system.inspection.componentPromptSection")} · ${item.source ?? ""}`;
  }
  if (item.id === "tool:source") {
    const sourceLabel = harnessSourceLabel(item.source, t, duplicatedNames);
    return compactSource ? sourceLabel : `${t("system.inspection.componentToolSource")} · ${sourceLabel}`;
  }
  return item.id;
}

function harnessOriginLabel(
  item: RuntimeHarnessComponentEstimate,
  t: (key: string, params?: Record<string, string | number>) => string,
): string | null {
  if (item.id === "prompt:agent-files") {
    return t(item.source === "global" ? "system.inspection.originGlobalFile" : item.source === "project" ? "system.inspection.originProjectFile" : "system.inspection.originExternalInjection");
  }
  if (item.id === "prompt:skills") return t("system.inspection.originRuntimeLoaded");
  if (item.id === "prompt:rules" || item.id === "prompt:tool-catalog") return t("system.inspection.originPiAssembly");
  if (item.id === "prompt:section") return t("system.inspection.originExternalInjection");
  if (item.id === "prompt:base" || item.id === "prompt:docs") return t("system.inspection.originPiRuntime");
  if (item.id === "prompt:other") return t("system.inspection.originReaderGrouping");
  if (item.id === "prompt:mcp") return t("system.inspection.originRuntimeIntegration");
  if (item.id === "tool:serialization:initial") return t("system.inspection.originPiAssembly");
  if (item.id === "tool:dynamic" || item.id === "tool:mcp:initial" || item.id === "tool:mcp:dynamic") return t("system.inspection.originRuntimeIntegration");
  if (item.id === "tool:source") {
    const source = item.source ?? "";
    if (source === "builtin" || source.startsWith("builtin:")) return t("system.inspection.originPiCore");
    if (source === "inline" || source.startsWith("inline:")) return t("system.inspection.originReaderInline");
    if (pluginSourceKind(source) === "npm") return t("system.inspection.originPackage");
    if (pluginSourceKind(source) === "git") return t("system.inspection.sourceGit");
    if (pluginSourceKind(source) === "local") return t("system.inspection.sourceLocal");
    return t("system.inspection.originRuntimeIntegration");
  }
  return null;
}

function HarnessOriginTag({ item, t }: { item: RuntimeHarnessComponentEstimate; t: (key: string, params?: Record<string, string | number>) => string }) {
  const label = harnessOriginLabel(item, t);
  if (!label) return null;
  return (
    <span
      title={item.source}
      style={{
        flexShrink: 0,
        padding: "1px 5px",
        border: "1px solid var(--border)",
        borderRadius: 999,
        background: "var(--bg-panel)",
        color: "var(--text-dim)",
        fontSize: 9,
        lineHeight: 1.25,
        whiteSpace: "nowrap",
      }}
    >
      {label}
    </span>
  );
}

function formatToolPreview(tools: string[] | undefined): string | null {
  if (!tools || tools.length === 0) return null;
  const joined = tools.join(", ");
  if (joined.length <= 28) return joined;
  const selected: string[] = [];
  let length = 0;
  for (const name of tools) {
    const nextLength = length === 0 ? name.length : length + 2 + name.length;
    if (selected.length > 0 && nextLength > 22) break;
    selected.push(name);
    length = nextLength;
  }
  const remaining = tools.length - selected.length;
  return remaining > 0 ? `${selected.join(", ")} +${remaining}` : selected.join(", ");
}

function harnessDeliveryLabel(delivery: RuntimeHarnessComponentEstimate["delivery"], t: (key: string, params?: Record<string, string | number>) => string): string {
  return delivery === "every-request"
    ? t("system.inspection.deliveryEveryRequest")
    : delivery === "on-demand"
      ? t("system.inspection.deliveryOnDemand")
      : t("system.inspection.deliveryNotSent");
}

function harnessShareLabel(partTokens: number, totalTokens: number): string {
  if (totalTokens <= 0 || partTokens <= 0) return "0%";
  const percent = Math.round((partTokens / totalTokens) * 100);
  return percent === 0 ? "<1%" : `${percent}%`;
}

function harnessShowItemCount(item: RuntimeHarnessComponentEstimate): boolean {
  if (item.count === undefined) return false;
  return item.id === "tool:source"
    || item.id === "tool:mcp:initial"
    || item.id === "prompt:agent-files"
    || item.id === "prompt:append-system-prompts"
    || item.id === "prompt:skills";
}

function sortHarnessChildren(items: RuntimeHarnessComponentEstimate[]): RuntimeHarnessComponentEstimate[] {
  const deliveryRank = (delivery: RuntimeHarnessComponentEstimate["delivery"]) => (delivery === "every-request" ? 0 : delivery === "on-demand" ? 1 : 2);
  return [...items].sort((left, right) =>
    deliveryRank(left.delivery) - deliveryRank(right.delivery)
    || right.estimatedTokens - left.estimatedTokens
    || right.characters - left.characters
  );
}

const HARNESS_PREVIEW_ROWS = 5;

function HarnessBreakdownColumn({
  group,
  title,
  count,
  groupTokens,
  harnessTotalTokens,
  rows,
  duplicatedNames,
  t,
  locale,
  expandedTail,
  onToggleTail,
}: {
  group: "system-prompt" | "tool-declarations";
  title: string;
  count?: number;
  groupTokens: number;
  harnessTotalTokens: number;
  rows: RuntimeHarnessComponentEstimate[];
  duplicatedNames: Set<string>;
  t: (key: string, params?: Record<string, string | number>) => string;
  locale: string;
  expandedTail: boolean;
  onToggleTail: () => void;
}) {
  const hasTail = rows.length > HARNESS_PREVIEW_ROWS + 1;
  const visibleRows = hasTail && !expandedTail ? rows.slice(0, HARNESS_PREVIEW_ROWS) : rows;
  const tailRows = hasTail ? rows.slice(HARNESS_PREVIEW_ROWS) : [];
  const tailTokens = tailRows.reduce((sum, item) => sum + item.estimatedTokens, 0);
  const tailToolCount = tailRows.reduce((sum, item) => sum + (item.id === "tool:source" || item.id === "tool:mcp:initial" ? (item.count ?? 0) : 0), 0);
  const dotColor = group === "system-prompt" ? "var(--accent)" : "color-mix(in srgb, var(--text-muted) 65%, transparent)";
  const headingBorder = group === "system-prompt"
    ? "1px solid color-mix(in srgb, var(--accent) 46%, var(--border))"
    : "1px solid color-mix(in srgb, var(--text-muted) 38%, var(--border))";

  return (
    <div style={{ minWidth: 0 }}>
      <div
        style={{
          display: "flex",
          alignItems: "baseline",
          justifyContent: "space-between",
          gap: 8,
          paddingBottom: 4,
          marginBottom: 3,
          borderBottom: headingBorder,
          fontSize: 10.5,
        }}
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: 5, color: "var(--text)", fontWeight: 600, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          <span aria-hidden="true" style={{ width: 6, height: 6, borderRadius: 999, background: dotColor, flexShrink: 0 }} />
          <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{title}</span>
          {count !== undefined && (
            <span style={{ color: "var(--text-dim)", fontFamily: "var(--font-mono)", fontWeight: 400, fontSize: 10, fontVariantNumeric: "tabular-nums" }}>
              ({count.toLocaleString(locale)})
            </span>
          )}
        </span>
        <span style={{ flexShrink: 0, color: "var(--text-dim)", fontFamily: "var(--font-mono)", fontSize: 10, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
          {formatCompactCount(groupTokens, locale)} · {harnessShareLabel(groupTokens, harnessTotalTokens)}
        </span>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "minmax(0, 1fr) max-content auto",
          columnGap: 10,
          rowGap: 0,
          alignItems: "baseline",
          minWidth: 0,
        }}
      >
        {visibleRows.map((item) => {
          const label = harnessComponentLabel(item, t, duplicatedNames, true);
          const showCount = harnessShowItemCount(item);
          const toolPreview = formatToolPreview(item.tools);
          const tooltipParts = [
            item.source,
            item.tools?.length ? item.tools.join(", ") : null,
            `${item.estimatedTokens.toLocaleString(locale)} tokens`,
            `${item.characters.toLocaleString(locale)} ${t("system.inspection.characters")}`,
          ].filter(Boolean);
          return (
            <div key={`${item.id}:${item.source ?? ""}:${item.delivery}`} style={{ display: "contents" }}>
              <div
                title={tooltipParts.join(" · ")}
                style={{
                  display: "flex",
                  alignItems: "baseline",
                  gap: 5,
                  minWidth: 0,
                  padding: "2px 0",
                  fontSize: 11,
                  lineHeight: 1.4,
                }}
              >
                <span style={{ display: "inline-flex", alignItems: "baseline", gap: 4, flex: toolPreview ? "0 1 auto" : "1 1 auto", minWidth: 0 }}>
                  <span style={{ color: "var(--text-muted)", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {label}
                  </span>
                  {showCount && (
                    <span style={{ flexShrink: 0, color: "var(--text-dim)", fontFamily: "var(--font-mono)", fontSize: 10, fontVariantNumeric: "tabular-nums" }}>
                      ({item.count!.toLocaleString(locale)})
                    </span>
                  )}
                </span>
                {toolPreview && (
                  <span style={{ flex: "1 1 0%", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text-dim)", fontFamily: "var(--font-mono)", fontSize: 10 }}>
                    : {toolPreview}
                  </span>
                )}
              </div>
              <span
                data-harness-origin-slot="true"
                style={{
                  display: "flex",
                  alignItems: "baseline",
                  justifyContent: "flex-start",
                  minWidth: 0,
                  padding: "2px 0",
                }}
              >
                <HarnessOriginTag item={item} t={t} />
              </span>
              <div style={{ display: "inline-flex", alignItems: "baseline", justifySelf: "end", gap: 8, flexShrink: 0, padding: "2px 0", fontFamily: "var(--font-mono)", fontVariantNumeric: "tabular-nums" }}>
                <span style={{ color: "var(--text)", fontSize: 11, fontWeight: 500 }}>{formatCompactCount(item.estimatedTokens, locale)}</span>
                <span style={{ color: "var(--text-dim)", fontSize: 10, minWidth: 28, textAlign: "right" }}>{harnessShareLabel(item.estimatedTokens, groupTokens)}</span>
              </div>
            </div>
          );
        })}

        {hasTail && (
          <button
            type="button"
            aria-expanded={expandedTail}
            onClick={onToggleTail}
            style={{
              gridColumn: "1 / -1",
              width: "100%",
              display: "flex",
              alignItems: "baseline",
              justifyContent: "space-between",
              gap: 10,
              padding: "2px 0",
              marginTop: 1,
              border: 0,
              background: "none",
              cursor: "pointer",
              font: "inherit",
              fontSize: 11,
              lineHeight: 1.4,
              textAlign: "left",
            }}
          >
            <span style={{ color: "var(--accent)", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {expandedTail
                ? `▾ ${t("system.inspection.harnessLessItems", { count: tailRows.length })}`
                : `▸ ${tailToolCount > 0
                  ? t("system.inspection.harnessMoreItemsWithTools", { count: tailRows.length, tools: tailToolCount.toLocaleString(locale) })
                  : t("system.inspection.harnessMoreItems", { count: tailRows.length })}`}
            </span>
            {!expandedTail && (
              <span style={{ display: "inline-flex", alignItems: "baseline", gap: 8, flexShrink: 0, fontFamily: "var(--font-mono)", fontVariantNumeric: "tabular-nums" }}>
                <span style={{ color: "var(--text-muted)", fontSize: 11, fontWeight: 500 }}>{formatCompactCount(tailTokens, locale)}</span>
                <span style={{ color: "var(--text-dim)", fontSize: 10, minWidth: 28, textAlign: "right" }}>{harnessShareLabel(tailTokens, groupTokens)}</span>
              </span>
            )}
          </button>
        )}
      </div>
    </div>
  );
}

function HarnessBreakdown({
  inspection,
  promptTokens,
  toolDefinitionTokens,
  harnessTokens,
  t,
  locale,
}: {
  inspection: RuntimeInspection;
  promptTokens: number;
  toolDefinitionTokens: number;
  harnessTokens: number;
  t: (key: string, params?: Record<string, string | number>) => string;
  locale: string;
}) {
  const isMobile = useIsMobile();
  const [expandedOverride, setExpandedOverride] = useState<boolean | null>(null);
  const expanded = expandedOverride ?? !isMobile;
  const [expandedTailGroups, setExpandedTailGroups] = useState<Record<string, boolean>>({});
  const components = useMemo(() => inspection.harnessContext?.components ?? [], [inspection.harnessContext]);
  const duplicatedNames = useMemo(() => duplicatedHarnessSourceNames(components, t), [components, t]);

  const promptTotalRow = components.find((item) => item.id === "system-prompt");
  const toolTotalRow = components.find((item) => item.id === "tool-declarations");
  const promptTotal = promptTotalRow?.estimatedTokens ?? promptTokens;
  const toolTotal = toolTotalRow?.estimatedTokens ?? toolDefinitionTokens;
  const toolCount = toolTotalRow?.count ?? inspection.harnessContext?.toolDefinitions.count;
  const shareDenominator = promptTotal + toolTotal > 0 ? promptTotal + toolTotal : harnessTokens;
  const promptPercentValue = shareDenominator > 0 ? Math.round((promptTotal / shareDenominator) * 100) : 0;
  const toolPercentValue = shareDenominator > 0 ? Math.round((toolTotal / shareDenominator) * 100) : 0;

  const columns = (["system-prompt", "tool-declarations"] as const).map((group) => {
    const total = components.find((item) => item.id === group);
    const rows = sortHarnessChildren(
      components.filter((item) => item.group === group && !item.additive && item.delivery === "every-request" && item.estimatedTokens > 0),
    );
    return {
      group,
      title: group === "system-prompt" ? t("system.inspection.prompt") : t("system.inspection.harnessToolDeclarations"),
      count: group === "tool-declarations" ? (total?.count ?? toolCount) : undefined,
      groupTokens: total?.estimatedTokens ?? (group === "system-prompt" ? promptTotal : toolTotal),
      rows,
    };
  }).filter((column) => column.rows.length > 0);

  const equationItems = (
    <>
      <span style={{ color: "var(--text-muted)", fontVariantNumeric: "tabular-nums" }}>
        {t("system.inspection.prompt")}{" "}
        <strong style={{ color: "var(--text)", fontFamily: "var(--font-mono)", fontWeight: 600 }}>{formatCompactCount(promptTotal, locale)}</strong>
      </span>
      {(toolTotal > 0 || (toolCount ?? 0) > 0) && (
        <>
          <span aria-hidden="true" style={{ color: "var(--text-dim)" }}>+</span>
          <span style={{ color: "var(--text-muted)", fontVariantNumeric: "tabular-nums" }}>
            {t("system.inspection.harnessToolDeclarations")}
            {toolCount !== undefined ? ` (${toolCount.toLocaleString(locale)})` : ""}{" "}
            <strong style={{ color: "var(--text)", fontFamily: "var(--font-mono)", fontWeight: 600 }}>{formatCompactCount(toolTotal, locale)}</strong>
          </span>
        </>
      )}
    </>
  );
  const requestEquation = (
    <>
      <span style={{ color: "var(--text)", fontWeight: 600 }}>{t("system.inspection.harnessEveryRequest")}</span>
      {equationItems}
      <span aria-hidden="true" style={{ color: "var(--text-dim)" }}>=</span>
      <strong style={{ color: "var(--text)", fontFamily: "var(--font-mono)", fontWeight: 600, whiteSpace: "nowrap" }}>{formatCompactCount(harnessTokens, locale)} tokens</strong>
    </>
  );

  return (
    <div
      data-harness-breakdown
      style={{
        marginTop: 7,
        padding: "8px 10px",
        border: "1px solid var(--border)",
        borderRadius: 6,
        background: "var(--bg)",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "4px 10px" }}>
        <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "3px 7px", minWidth: 0, fontSize: 11 }}>
          {requestEquation}
        </div>

        {columns.length > 0 && (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpandedOverride((prev) => !(prev ?? !isMobile))}
              style={{
                padding: "2px 7px",
                border: "1px solid var(--border)",
                borderRadius: 4,
                background: "var(--bg-panel)",
                color: "var(--text-muted)",
                cursor: "pointer",
                fontSize: 10,
                lineHeight: 1.4,
                whiteSpace: "nowrap",
              }}
            >
              {expanded ? `${t("system.inspection.harnessCollapse")} ▴` : `${t("system.inspection.harnessExpand")} ▾`}
            </button>
        )}
      </div>

      {shareDenominator > 0 && (
        <div
          style={{
            marginTop: 6,
            display: "flex",
            alignItems: "stretch",
            gap: promptTotal > 0 && toolTotal > 0 ? 3 : 0,
          }}
        >
          {promptTotal > 0 && (
            <div
              title={`${t("system.inspection.prompt")} · ${formatCompactCount(promptTotal, locale)} tokens (${harnessShareLabel(promptTotal, shareDenominator)})`}
              style={{
                width: `${(promptTotal / shareDenominator) * 100}%`,
                minWidth: 4,
                height: 20,
                padding: "0 7px",
                borderRadius: 4,
                border: "1px solid color-mix(in srgb, var(--accent) 36%, transparent)",
                background: "color-mix(in srgb, var(--accent) 13%, var(--bg-panel))",
                color: "var(--accent)",
                fontSize: 10,
                fontWeight: 600,
                fontVariantNumeric: "tabular-nums",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 4,
                overflow: "hidden",
                whiteSpace: "nowrap",
              }}
            >
              {promptPercentValue >= (isMobile ? 34 : 22) ? (
                <>
                  <span>{t("system.inspection.prompt")}</span>
                  <span style={{ fontFamily: "var(--font-mono)" }}>{harnessShareLabel(promptTotal, shareDenominator)}</span>
                </>
              ) : promptPercentValue >= 10 ? (
                <span style={{ fontFamily: "var(--font-mono)" }}>{harnessShareLabel(promptTotal, shareDenominator)}</span>
              ) : null}
            </div>
          )}
          {toolTotal > 0 && (
            <div
              title={`${t("system.inspection.harnessToolDeclarations")} · ${formatCompactCount(toolTotal, locale)} tokens (${harnessShareLabel(toolTotal, shareDenominator)})`}
              style={{
                flex: "1 1 0%",
                minWidth: 4,
                height: 20,
                padding: "0 7px",
                borderRadius: 4,
                border: "1px solid var(--border)",
                background: "color-mix(in srgb, var(--text-muted) 11%, var(--bg-panel))",
                color: "var(--text)",
                fontSize: 10,
                fontWeight: 600,
                fontVariantNumeric: "tabular-nums",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 4,
                overflow: "hidden",
                whiteSpace: "nowrap",
              }}
            >
              {toolPercentValue >= (isMobile ? 34 : 22) ? (
                <>
                  <span>{t("system.inspection.harnessToolDeclarations")}</span>
                  <span style={{ fontFamily: "var(--font-mono)", color: "var(--text-muted)" }}>{harnessShareLabel(toolTotal, shareDenominator)}</span>
                </>
              ) : toolPercentValue >= 10 ? (
                <span style={{ fontFamily: "var(--font-mono)", color: "var(--text-muted)" }}>{harnessShareLabel(toolTotal, shareDenominator)}</span>
              ) : null}
            </div>
          )}
        </div>
      )}

      {expanded && columns.length > 0 && (
        <div
          data-harness-columns
          style={{
            position: "relative",
            display: "grid",
            gridTemplateColumns: isMobile || columns.length === 1 ? "minmax(0, 1fr)" : "repeat(2, minmax(0, 1fr))",
            columnGap: isMobile ? 0 : "clamp(40px, 3.5vw, 68px)",
            rowGap: 10,
            marginTop: 8,
            paddingTop: 7,
            paddingRight: 4,
            borderTop: "1px solid var(--border)",
            maxHeight: "min(230px, 30vh)",
            overflowY: "auto",
          }}
        >
          {columns.map((column) => (
            <HarnessBreakdownColumn
              key={column.group}
              group={column.group}
              title={column.title}
              count={column.count}
              groupTokens={column.groupTokens}
              harnessTotalTokens={shareDenominator}
              rows={column.rows}
              duplicatedNames={duplicatedNames}
              t={t}
              locale={locale}
              expandedTail={Boolean(expandedTailGroups[column.group])}
              onToggleTail={() => setExpandedTailGroups((prev) => ({ ...prev, [column.group]: !prev[column.group] }))}
            />
          ))}
          {columns.length > 1 && (
            <span
              data-harness-divider
              aria-hidden="true"
              style={{
                display: isMobile ? "none" : "block",
                position: "absolute",
                top: 7,
                bottom: 0,
                left: "50%",
                width: 1,
                transform: "translateX(-50%)",
                background: "color-mix(in srgb, var(--border) 72%, var(--bg))",
                pointerEvents: "none",
              }}
            />
          )}
        </div>
      )}
    </div>
  );
}

function HarnessComposition({ inspection, t, locale }: { inspection: RuntimeInspection; t: (key: string, params?: Record<string, string | number>) => string; locale: string }) {
  const components = inspection.harnessContext?.components ?? [];
  if (!inspection.harnessContext || components.length === 0) return null;
  const duplicatedNames = duplicatedHarnessSourceNames(components, t);
  const orderedComponents = (["system-prompt", "tool-declarations"] as const).flatMap((group) => {
    const total = components.find((item) => item.id === group && item.additive);
    const children = sortHarnessChildren(components.filter((item) => item.group === group && !item.additive));
    return [...(total ? [total] : []), ...children];
  });
  const displayList = orderedComponents.length > 0 ? orderedComponents : components;
  return (
    <div style={{ padding: "10px 0 12px", borderBottom: "1px solid var(--border)" }}>
      <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
        <strong style={{ color: "var(--text)", fontSize: 12 }}>{t("system.inspection.compositionTitle")}</strong>
        <span style={{ color: "var(--text-dim)", fontFamily: "var(--font-mono)", fontSize: 10, fontVariantNumeric: "tabular-nums" }}>
          {formatCompactCount(inspection.harnessContext.estimatedTokens, locale)} tokens
        </span>
      </div>
      <div style={{ marginTop: 4, color: "var(--text-muted)", fontSize: 10, lineHeight: 1.4 }}>{t("system.inspection.compositionHint")}</div>
      <div style={{ marginTop: 7 }}>
        {displayList.map((item) => {
          const toolPreview = formatToolPreview(item.tools);
          const titleText = [item.source, item.tools?.join(", ")].filter(Boolean).join(" · ") || undefined;
          return (
            <div key={`${item.id}:${item.source ?? ""}:${item.delivery}`} title={titleText} style={{ display: "flex", alignItems: "baseline", gap: 8, padding: item.additive ? "5px 0" : "4px 0 4px 12px", borderTop: "1px solid color-mix(in srgb, var(--border) 55%, transparent)", fontSize: 10 }}>
              <div style={{ minWidth: 0, flex: "1 1 auto", color: item.additive ? "var(--text)" : "var(--text-muted)", fontWeight: item.additive ? 600 : 400, overflowWrap: "anywhere" }}>
                {harnessComponentLabel(item, t, duplicatedNames)}
                {item.count !== undefined && <span style={{ color: "var(--text-dim)", fontFamily: "var(--font-mono)", fontVariantNumeric: "tabular-nums" }}> · {item.count}</span>}
                <HarnessOriginTag item={item} t={t} />
                {toolPreview && <span style={{ marginLeft: 6, color: "var(--text-dim)", fontFamily: "var(--font-mono)" }}>{toolPreview}</span>}
              </div>
              <span style={{ flexShrink: 0, color: "var(--text-dim)" }}>{harnessDeliveryLabel(item.delivery, t)}</span>
              <span style={{ flexShrink: 0, color: "var(--text-dim)", fontFamily: "var(--font-mono)", fontVariantNumeric: "tabular-nums" }}>{formatCompactCount(item.estimatedTokens, locale)} tokens</span>
            </div>
          );
        })}
      </div>
      <div style={{ marginTop: 6, color: "var(--text-dim)", fontSize: 10 }}>{t("system.inspection.compositionNoDoubleCount")}</div>
    </div>
  );
}

function ContextSourceRow({ item, t, locale }: { item: RuntimeContextSource; t: (key: string, params?: Record<string, string | number>) => string; locale: string }) {
  const kindKey = item.kind === "agent-file"
    ? "system.inspection.agentFile"
    : item.kind === "system-prompt-file"
      ? "system.inspection.systemPromptFile"
      : "system.inspection.appendPrompt";
  const stateLabel = item.inSystemPrompt ? t("system.inspection.inPrompt") : t("system.inspection.notInPrompt");
  return (
    <div style={{ padding: "10px 0", borderBottom: "1px solid var(--border)" }}>
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10 }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 6, color: "var(--text)", fontSize: 12 }}>
            <strong>{t(kindKey)}</strong>
            <StatusPill tone={item.inSystemPrompt ? "good" : "muted"}>{stateLabel}</StatusPill>
          </div>
          <div style={{ marginTop: 4, color: "var(--text-muted)", fontFamily: "var(--font-mono)", fontSize: 11, overflowWrap: "anywhere" }}>{item.path}</div>
        </div>
        <div style={{ flexShrink: 0, color: "var(--text-dim)", fontFamily: "var(--font-mono)", fontSize: 10, textAlign: "right" }}>
          {item.inSystemPrompt && <div>{formatCompactCount(item.promptCharacters ?? item.characters ?? 0, locale)} {t("system.inspection.promptCharacters")} · {formatCompactCount(Math.ceil((item.promptCharacters ?? item.characters ?? 0) / 4), locale)} tokens</div>}
          {item.characters !== undefined && item.promptCharacters !== undefined && item.characters !== item.promptCharacters && <div>{t("system.inspection.sourceCharacters")}: {formatCompactCount(item.characters, locale)}</div>}
          {item.sha256 && <div title={item.sha256}>SHA {hashLabel(item.sha256)}</div>}
        </div>
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 5, fontSize: 10 }}>
        <PromptRangeMeta range={item.promptRange} t={t} />
        {!item.promptRange && <span style={{ color: "var(--text-dim)" }}>{t("system.inspection.noPromptRange")}</span>}
      </div>
    </div>
  );
}

function ToolDescription({
  description,
  expandLabel,
  collapseLabel,
}: {
  description: string;
  expandLabel: string;
  collapseLabel: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const isLong = description.length > 180;
  return (
    <div style={{ marginTop: 4, color: "var(--text-muted)", fontSize: 11, lineHeight: 1.45 }}>
      <div style={!expanded && isLong ? { display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden" } : undefined}>
        {description}
      </div>
      {isLong && (
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          style={{ background: "none", border: "none", padding: 0, color: "var(--accent)", fontSize: 10, cursor: "pointer", marginTop: 2 }}
        >
          {expanded ? collapseLabel : expandLabel}
        </button>
      )}
    </div>
  );
}

function ToolRow({ item, t }: { item: RuntimeToolInspection; t: (key: string, params?: Record<string, string | number>) => string }) {
  return (
    <div style={{ padding: "10px 0", borderBottom: "1px solid var(--border)" }}>
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10 }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
            <strong style={{ color: "var(--text)", fontFamily: "var(--font-mono)", fontSize: 12 }}>{item.name}</strong>
            <StatusPill tone={item.active ? "good" : "muted"}>{item.active ? t("system.inspection.active") : t("system.inspection.inactive")}</StatusPill>
            {item.promptGuidelines.length > 0 && (
              <StatusPill tone="muted">{t("system.inspection.hasGuidelines", { count: item.promptGuidelines.length })}</StatusPill>
            )}
          </div>
          <ToolDescription description={item.description} expandLabel={t("system.inspection.expandDesc")} collapseLabel={t("system.inspection.collapseDesc")} />
          <div style={{ marginTop: 4, fontSize: 10 }}><SourceMeta source={item.sourceInfo} unknownLabel={t("system.inspection.unknownSource")} /></div>
        </div>
      </div>
      <details style={{ marginTop: 7, color: "var(--text-muted)", fontSize: 10 }}>
        <summary style={{ cursor: "pointer", color: "var(--text-muted)" }}>{t("system.inspection.parameters")}</summary>
        <pre style={{ maxHeight: 220, margin: "7px 0 0", padding: 8, overflow: "auto", border: "1px solid var(--border)", borderRadius: 5, background: "var(--bg)", color: "var(--text-muted)", fontFamily: "var(--font-mono)", fontSize: 10, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{jsonText(item.parameters)}</pre>
      </details>
      {item.promptGuidelines.length > 0 && (
        <details style={{ marginTop: 5, color: "var(--text-muted)", fontSize: 10 }}>
          <summary style={{ cursor: "pointer" }}>{t("system.inspection.guidelines")}</summary>
          <ul style={{ margin: "5px 0 0 18px", padding: 0 }}>{item.promptGuidelines.map((guideline) => <li key={guideline}>{guideline}</li>)}</ul>
        </details>
      )}
    </div>
  );
}

function McpRow({ item, t }: { item: RuntimeMcpInspection; t: (key: string, params?: Record<string, string | number>) => string }) {
  const stateLabel = item.state === "ready"
    ? t("system.inspection.mcpStateReady")
    : item.state === "connecting"
      ? t("system.inspection.mcpStateConnecting")
      : item.state === "needs-auth"
        ? t("system.inspection.mcpStateNeedsAuth")
        : item.state === "failed"
          ? t("system.inspection.mcpStateFailed")
          : item.state === "disconnected"
            ? t("system.inspection.mcpStateDisconnected")
            : item.state === "not-trusted"
              ? t("system.inspection.mcpStateNotTrusted")
              : item.state === "not-registered"
                ? t("system.inspection.mcpStateNotRegistered")
                : t("system.inspection.mcpStateUnknown");
  const exposureLabel = item.exposure === "direct"
    ? t("system.inspection.mcpExposureDirect")
    : item.exposure === "codemode"
      ? t("system.inspection.mcpExposureCodemode")
      : item.exposure === "deferred"
        ? t("system.inspection.mcpExposureDeferred")
        : t("system.inspection.mcpExposureUnknown");
  const stateTone = item.state === "ready" ? "good" : item.state === "unknown" ? "muted" : "warn";
  return (
    <div style={{ padding: "10px 0", borderBottom: "1px solid var(--border)" }}>
      <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
        <strong style={{ color: "var(--text)", fontFamily: "var(--font-mono)", fontSize: 12 }}>{item.name}</strong>
        <StatusPill tone={stateTone}>{stateLabel}</StatusPill>
        <StatusPill>{exposureLabel}</StatusPill>
        <span style={{ color: "var(--text-dim)", fontFamily: "var(--font-mono)", fontSize: 10 }}>
          {item.tools.modelVisible}/{item.tools.total} {t("system.inspection.mcpTools")}
        </span>
      </div>
      <div style={{ marginTop: 4, color: "var(--text-muted)", fontFamily: "var(--font-mono)", fontSize: 10, overflowWrap: "anywhere" }}>{item.namespace}</div>
      {item.summary && <div style={{ marginTop: 4, color: "var(--text-muted)", fontSize: 11, lineHeight: 1.45 }}>{item.summary}</div>}
      {item.error && <div style={{ marginTop: 4, color: "#9a3412", fontSize: 10, overflowWrap: "anywhere" }}>{item.error}</div>}
    </div>
  );
}

function SkillRow({ item, t }: { item: RuntimeSkillInspection; t: (key: string, params?: Record<string, string | number>) => string }) {
  const invocationMode = item.invocationMode ?? (item.disableModelInvocation ? "explicit-only" : "automatic");
  const resourceState = item.resourceState ?? "enabled";
  const availability = item.availability ?? "available";
  return (
    <div style={{ padding: "10px 0", borderBottom: "1px solid var(--border)" }}>
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10 }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
            <strong style={{ color: "var(--text)", fontSize: 12 }}>{item.name}</strong>
            <StatusPill tone={item.promptVisible ? "good" : "muted"}>{item.promptVisible ? t("system.inspection.promptVisible") : t("system.inspection.loaderOnly")}</StatusPill>
            <StatusPill tone={resourceState === "enabled" ? "good" : "warn"}>Resource: {resourceState}</StatusPill>
            <StatusPill tone={invocationMode === "explicit-only" ? "warn" : "good"}>Invocation: {invocationMode}</StatusPill>
            {availability !== "available" && <StatusPill tone="warn">Availability: {availability}</StatusPill>}
            <RuntimeSourceTags source={item.sourceInfo} resourceKind="skill" t={t} />
          </div>
          <ToolDescription description={item.description} expandLabel={t("system.inspection.expandDesc")} collapseLabel={t("system.inspection.collapseDesc")} />
          <div style={{ marginTop: 4, color: "var(--text-muted)", fontFamily: "var(--font-mono)", fontSize: 10, overflowWrap: "anywhere" }}>{item.filePath}</div>
          <div style={{ marginTop: 4, fontSize: 10 }}><SourceMeta source={item.sourceInfo} unknownLabel={t("system.inspection.unknownSource")} /></div>
        </div>
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 5, fontSize: 10 }}>
        <PromptRangeMeta range={item.promptRange} t={t} />
        {!item.promptRange && <span style={{ color: "var(--text-dim)" }}>{t("system.inspection.noPromptRange")}</span>}
      </div>
    </div>
  );
}

function ExtensionRow({ item, t }: { item: RuntimeExtensionInspection; t: (key: string, params?: Record<string, string | number>) => string }) {
  return (
    <div style={{ padding: "10px 0", borderBottom: "1px solid var(--border)" }}>
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10 }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
            <strong style={{ color: "var(--text)", fontSize: 12 }} title={item.path}>{extensionDisplayName(item.path, item.sourceInfo, item.resolvedPath)}</strong>
            <StatusPill tone={item.status === "loaded" ? "good" : "warn"}>{item.status === "loaded" ? t("system.inspection.loaded") : t("system.inspection.failed")}</StatusPill>
            <RuntimeSourceTags source={item.sourceInfo} resourceKind="extension" t={t} />
          </div>
          <div style={{ marginTop: 4, color: "var(--text-muted)", fontFamily: "var(--font-mono)", fontSize: 10, overflowWrap: "anywhere" }}>{item.path}</div>
          {item.resolvedPath && item.resolvedPath !== item.path && <div style={{ marginTop: 4, color: "var(--text-muted)", fontFamily: "var(--font-mono)", fontSize: 10, overflowWrap: "anywhere" }}>{item.resolvedPath}</div>}
          <div style={{ marginTop: 4, fontSize: 10 }}><SourceMeta source={item.sourceInfo} unknownLabel={t("system.inspection.unknownSource")} /></div>
        </div>
      </div>
      {item.status === "loaded" ? (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 6, color: "var(--text-muted)", fontSize: 10 }}>
          <span>{t("system.inspection.registeredTools")}: {item.registeredTools.length ? item.registeredTools.join(", ") : t("system.inspection.none")}</span>
          <span>{t("system.inspection.registeredCommands")}: {item.registeredCommands.length ? item.registeredCommands.join(", ") : t("system.inspection.none")}</span>
        </div>
      ) : item.error ? (
        <div role="alert" style={{ marginTop: 6, color: "#b91c1c", fontSize: 11, overflowWrap: "anywhere" }}>{item.error}</div>
      ) : null}
    </div>
  );
}

function FilterBar<T extends string>({
  options,
  selected,
  onSelect,
}: {
  options: Array<{ id: T; label: string; count: number }>;
  selected: T;
  onSelect: (id: T) => void;
}) {
  return (
    <div
      role="group"
      aria-label="Filter"
      style={{
        position: "sticky",
        top: 0,
        zIndex: 2,
        background: "var(--bg-panel)",
        display: "flex",
        alignItems: "center",
        gap: 6,
        padding: "8px 0 6px",
        marginBottom: 6,
        borderBottom: "1px solid var(--border)",
        overflowX: "auto",
      }}
    >
      {options.map((opt) => {
        const isCurrent = opt.id === selected;
        return (
          <button
            key={opt.id}
            type="button"
            onClick={() => onSelect(opt.id)}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              padding: "2px 7px",
              borderRadius: 4,
              border: isCurrent ? "1px solid var(--accent)" : "1px solid var(--border)",
              background: isCurrent ? "rgba(37,99,235,0.12)" : "none",
              color: isCurrent ? "var(--accent)" : "var(--text-muted)",
              fontSize: 10,
              cursor: "pointer",
              whiteSpace: "nowrap",
            }}
          >
            <span>{opt.label}</span>
            <span style={{ fontFamily: "var(--font-mono)", opacity: 0.85 }}>({opt.count})</span>
          </button>
        );
      })}
    </div>
  );
}

export function SystemPromptInspector({ prompt, inspection, tools }: Props) {
  const { t, locale } = useI18n();
  const [tab, setTab] = useState<InspectorTab>("prompt");
  const [copied, setCopied] = useState(false);
  const copyPrompt = useCallback(() => {
    if (prompt === null) return;
    void copyText(prompt).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    }).catch(() => {});
  }, [prompt]);
  const displayInspection = useMemo(() => {
    if (!inspection || inspection.tools.length > 0 || !tools?.length) return inspection;
    return {
      ...inspection,
      tools: tools.map((tool): RuntimeToolInspection => ({
        name: tool.name,
        description: tool.description,
        active: tool.active,
        exposure: "direct",
        mentionedInSystemPrompt: false,
        parameters: tool.parameters ?? {},
        promptGuidelines: tool.promptGuidelines ?? [],
        sourceInfo: null,
      })),
    };
  }, [inspection, tools]);
  const activeTools = useMemo(() => displayInspection?.tools.filter((item) => item.active).length ?? 0, [displayInspection]);

  type SkillFilter = "all" | "in-prompt" | "explicit-only" | "not-in-prompt";
  type ToolFilter = "all" | "active" | "inactive";
  type ExtensionFilter = "all" | "loaded" | "failed";
  type ContextFilter = "all" | "in-prompt" | "not-in-prompt";

  const [skillFilter, setSkillFilter] = useState<SkillFilter>("all");
  const [toolFilter, setToolFilter] = useState<ToolFilter>("all");
  const [extensionFilter, setExtensionFilter] = useState<ExtensionFilter>("all");
  const [contextFilter, setContextFilter] = useState<ContextFilter>("all");

  const allSkills = useMemo(() => displayInspection?.skills ?? [], [displayInspection]);
  const skillOptions = useMemo(() => [
    { id: "all" as const, label: t("system.inspection.filterAll"), count: allSkills.length },
    { id: "in-prompt" as const, label: t("system.inspection.filterInPrompt"), count: allSkills.filter((s) => s.promptVisible).length },
    { id: "explicit-only" as const, label: t("system.inspection.filterExplicitOnly"), count: allSkills.filter((s) => (s.invocationMode ?? (s.disableModelInvocation ? "explicit-only" : "automatic")) === "explicit-only").length },
    { id: "not-in-prompt" as const, label: t("system.inspection.filterNotInPrompt"), count: allSkills.filter((s) => !s.promptVisible).length },
  ], [allSkills, t]);
  const filteredSkills = useMemo(() => {
    if (skillFilter === "in-prompt") return allSkills.filter((s) => s.promptVisible);
    if (skillFilter === "explicit-only") return allSkills.filter((s) => (s.invocationMode ?? (s.disableModelInvocation ? "explicit-only" : "automatic")) === "explicit-only");
    if (skillFilter === "not-in-prompt") return allSkills.filter((s) => !s.promptVisible);
    return allSkills;
  }, [allSkills, skillFilter]);

  const allTools = useMemo(() => displayInspection?.tools ?? [], [displayInspection]);
  const toolOptions = useMemo(() => [
    { id: "all" as const, label: t("system.inspection.filterAll"), count: allTools.length },
    { id: "active" as const, label: t("system.inspection.filterActive"), count: allTools.filter((item) => item.active).length },
    { id: "inactive" as const, label: t("system.inspection.filterInactive"), count: allTools.filter((item) => !item.active).length },
  ], [allTools, t]);
  const filteredTools = useMemo(() => {
    if (toolFilter === "active") return allTools.filter((item) => item.active);
    if (toolFilter === "inactive") return allTools.filter((item) => !item.active);
    return allTools;
  }, [allTools, toolFilter]);

  const allExtensions = useMemo(() => displayInspection?.extensions ?? [], [displayInspection]);
  const extensionOptions = useMemo(() => [
    { id: "all" as const, label: t("system.inspection.filterAll"), count: allExtensions.length },
    { id: "loaded" as const, label: t("system.inspection.filterLoaded"), count: allExtensions.filter((item) => item.status === "loaded").length },
    { id: "failed" as const, label: t("system.inspection.filterFailed"), count: allExtensions.filter((item) => item.status === "failed").length },
  ], [allExtensions, t]);
  const filteredExtensions = useMemo(() => {
    if (extensionFilter === "loaded") return allExtensions.filter((item) => item.status === "loaded");
    if (extensionFilter === "failed") return allExtensions.filter((item) => item.status === "failed");
    return allExtensions;
  }, [allExtensions, extensionFilter]);

  const allContextSources = useMemo(() => displayInspection?.contextSources ?? [], [displayInspection]);
  const contextOptions = useMemo(() => [
    { id: "all" as const, label: t("system.inspection.filterAll"), count: allContextSources.length },
    { id: "in-prompt" as const, label: t("system.inspection.filterLocated"), count: allContextSources.filter((item) => item.inSystemPrompt).length },
    { id: "not-in-prompt" as const, label: t("system.inspection.filterUnlocated"), count: allContextSources.filter((item) => !item.inSystemPrompt).length },
  ], [allContextSources, t]);
  const filteredContextSources = useMemo(() => {
    if (contextFilter === "in-prompt") return allContextSources.filter((item) => item.inSystemPrompt);
    if (contextFilter === "not-in-prompt") return allContextSources.filter((item) => !item.inSystemPrompt);
    return allContextSources;
  }, [allContextSources, contextFilter]);
  const promptVisibleSkills = useMemo(() => allSkills.filter((skill) => skill.promptVisible).length, [allSkills]);
  const allMcp = useMemo(() => displayInspection?.mcp ?? [], [displayInspection]);
  const promptTokens = inspection?.systemPrompt.estimatedTokens ?? Math.ceil((prompt ?? "").length / 4);
  const toolDefinitionTokens = inspection?.harnessContext?.toolDefinitions.estimatedTokens ?? 0;
  const harnessTokens = inspection?.harnessContext?.estimatedTokens ?? promptTokens;

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", maxHeight: "100%", background: "var(--bg-panel)" }}>
      <div style={{ flex: "0 0 auto", padding: "11px 14px 10px", borderBottom: "1px solid var(--border)" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", minWidth: 0 }}>
            <span style={{ color: "var(--text)", fontSize: 13, fontWeight: 650 }}>{t("system.inspection.title")}</span>
            {inspection && <StatusPill tone="good">{t("system.inspection.snapshot")}</StatusPill>}
            {inspection && (
              <span
                title={t("system.inspection.harnessBreakdown", {
                  prompt: formatCompactCount(promptTokens, locale),
                  tools: formatCompactCount(toolDefinitionTokens, locale),
                  harness: formatCompactCount(harnessTokens, locale),
                })}
                style={{ color: "var(--text-dim)", fontFamily: "var(--font-mono)", fontSize: 11 }}
              >
                {formatCompactCount(inspection.systemPrompt.characters, locale)} {t("system.inspection.characters")} · {inspection.systemPrompt.lines.toLocaleString(locale)} {t("system.inspection.lines")} · {t("system.inspection.harnessTokens", { count: formatCompactCount(harnessTokens, locale) })}
              </span>
            )}
          </div>
          {prompt !== null && (
            <button
              type="button"
              onClick={copyPrompt}
              title={t("system.inspection.copy")}
              style={{
                flexShrink: 0,
                padding: "3px 8px",
                border: "1px solid var(--border)",
                borderRadius: 5,
                background: "none",
                color: "var(--text-muted)",
                cursor: "pointer",
                fontSize: 10,
              }}
            >
              {copied ? t("system.inspection.copied") : t("system.inspection.copy")}
            </button>
          )}
        </div>
        {inspection && (
          <div style={{ marginTop: 6, color: "var(--text-muted)", fontSize: 11, lineHeight: 1.45 }}>
            <div>{t("system.inspection.sourceExplanation")}</div>
            {inspection.harnessContext && (
              <HarnessBreakdown
                inspection={inspection}
                promptTokens={promptTokens}
                toolDefinitionTokens={toolDefinitionTokens}
                harnessTokens={harnessTokens}
                t={t}
                locale={locale}
              />
            )}
          </div>
        )}
        {inspection && inspection.errors.length > 0 && (
          <div role="alert" style={{ marginTop: 7, padding: "6px 8px", border: "1px solid rgba(249,115,22,0.25)", borderRadius: 5, color: "#9a3412", background: "rgba(249,115,22,0.08)", fontSize: 10 }}>
            {t("system.inspection.partial")}: {inspection.errors.join("; ")}
          </div>
        )}
      </div>

      <div role="tablist" aria-label={t("system.inspection.title")} style={{ flex: "0 0 auto", display: "flex", gap: 2, padding: "7px 10px 0", overflowX: "auto", borderBottom: "1px solid var(--border)" }}>
        {TABS.map((item) => {
          const selected = item.id === tab;
          const count = item.id === "tools"
            ? `${activeTools}/${inspection?.tools.length ?? 0}`
            : item.id === "skills"
              ? `${promptVisibleSkills}/${allSkills.length}`
              : item.id === "extensions"
                ? `${allExtensions.length}`
                : item.id === "mcp"
                  ? `${allMcp.length}`
                  : null;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => setTab(item.id)}
              style={{ display: "inline-flex", alignItems: "center", gap: 5, minHeight: 28, padding: "4px 9px", border: 0, borderBottom: selected ? "2px solid var(--accent)" : "2px solid transparent", background: selected ? "var(--bg-selected)" : "none", color: selected ? "var(--text)" : "var(--text-muted)", cursor: "pointer", fontSize: 10, whiteSpace: "nowrap" }}
            >
              {t(item.key)}{count !== null && <span style={{ color: "var(--text-dim)", fontFamily: "var(--font-mono)" }}>{count}</span>}
            </button>
          );
        })}
      </div>

      <div role="tabpanel" style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto", padding: "0 14px 12px" }}>
        {tab === "prompt" && (
          prompt === null ? (
            <SectionEmpty>{t("system.load")}</SectionEmpty>
          ) : prompt === "" ? (
            <SectionEmpty>{t("system.empty")}</SectionEmpty>
          ) : (
            <pre style={{ margin: 0, padding: "12px 2px 4px", color: "var(--text-muted)", fontFamily: "var(--font-mono)", fontSize: 11, lineHeight: 1.6, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{prompt}</pre>
          )
        )}

        {tab === "context" && (
          <>
            {inspection && <HarnessComposition inspection={inspection} t={t} locale={locale} />}
            {!allContextSources.length ? (
              <SectionEmpty>{t("system.inspection.noContext")}</SectionEmpty>
            ) : (
              <>
                <FilterBar options={contextOptions} selected={contextFilter} onSelect={setContextFilter} />
                {filteredContextSources.length ? (
                  filteredContextSources.map((item) => <ContextSourceRow key={`${item.kind}:${item.path}`} item={item} t={t} locale={locale} />)
                ) : (
                  <SectionEmpty>{t("system.inspection.noFilteredItems")}</SectionEmpty>
                )}
              </>
            )}
          </>
        )}

        {tab === "tools" && (
          !allTools.length ? (
            <SectionEmpty>{t("system.inspection.noTools")}</SectionEmpty>
          ) : (
            <>
              <FilterBar options={toolOptions} selected={toolFilter} onSelect={setToolFilter} />
              {filteredTools.length ? (
                filteredTools.map((item) => <ToolRow key={item.name} item={item} t={t} />)
              ) : (
                <SectionEmpty>{t("system.inspection.noFilteredItems")}</SectionEmpty>
              )}
            </>
          )
        )}

        {tab === "skills" && (
          !allSkills.length ? (
            <SectionEmpty>{t("system.inspection.noSkills")}</SectionEmpty>
          ) : (
            <>
              <FilterBar options={skillOptions} selected={skillFilter} onSelect={setSkillFilter} />
              {filteredSkills.length ? (
                filteredSkills.map((item) => <SkillRow key={`${item.name}:${item.filePath}`} item={item} t={t} />)
              ) : (
                <SectionEmpty>{t("system.inspection.noFilteredItems")}</SectionEmpty>
              )}
            </>
          )
        )}

        {tab === "extensions" && (
          !allExtensions.length ? (
            <SectionEmpty>{t("system.inspection.noExtensions")}</SectionEmpty>
          ) : (
            <>
              <FilterBar options={extensionOptions} selected={extensionFilter} onSelect={setExtensionFilter} />
              {filteredExtensions.length ? (
                filteredExtensions.map((item) => <ExtensionRow key={`${item.status}:${item.path}`} item={item} t={t} />)
              ) : (
                <SectionEmpty>{t("system.inspection.noFilteredItems")}</SectionEmpty>
              )}
            </>
          )
        )}

        {tab === "mcp" && (
          !allMcp.length ? (
            <SectionEmpty>{t("system.inspection.noMcp")}</SectionEmpty>
          ) : (
            allMcp.map((item) => <McpRow key={item.namespace} item={item} t={t} />)
          )
        )}
      </div>
    </div>
  );
}
