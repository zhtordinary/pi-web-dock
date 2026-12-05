import type {
  ProjectTrustStatus,
  SkillPolicyAvailability,
  SkillPolicyScope,
  SkillPolicyStaleReason,
} from "@/lib/api-types";
import type { TranslationParams } from "@/lib/i18n/types";

/**
 * The page's trust status for a settings panel's folder, as one string that
 * changes whenever the decision does. Settings keeps every section it has shown
 * mounted, so trusting from Settings › MCP leaves Skills, Agents and Plugins
 * describing the folder as it was; each panel whose answer depends on trust
 * loads again, in place, when this changes. Empty without a status.
 */
export function projectTrustReloadKey(trust: ProjectTrustStatus | null | undefined): string {
  if (!trust) return "";
  return JSON.stringify([trust.requiresTrust, trust.trusted, trust.decision, trust.decisionPath ?? null, trust.inherited]);
}

type Translate = (key: string, params?: TranslationParams) => string;
type StaleSkillPolicyAvailability = Extract<SkillPolicyAvailability, "stale" | "unavailable">;

export function staleSkillPolicyScopeLabel(scope: SkillPolicyScope, t: Translate): string {
  return t(scope === "global" ? "skills.scope.global" : "skills.scope.project");
}

export function staleSkillPolicyStatusLabel(availability: StaleSkillPolicyAvailability, t: Translate): string {
  return t(availability === "stale" ? "i18n.stalePolicyStatusStale" : "i18n.stalePolicyStatusUnavailable");
}

export function staleSkillPolicyReasonLabel(reason: SkillPolicyStaleReason, t: Translate): string {
  const keys = {
    "resource-renamed": "i18n.stalePolicyReasonResourceRenamed",
    "resource-deleted": "i18n.stalePolicyReasonResourceDeleted",
    "package-removed": "i18n.stalePolicyReasonPackageRemoved",
    "package-unavailable": "i18n.stalePolicyReasonPackageUnavailable",
  } satisfies Record<SkillPolicyStaleReason, string>;
  return t(keys[reason] ?? "i18n.stalePolicyReasonUnknown");
}
