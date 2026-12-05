import { realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import type {
  PureResolvedSkillPolicy,
  SkillOverrideState,
  SkillPolicyAvailability,
  SkillPolicyScope,
  SkillPolicySource,
  SkillPolicyStaleReason,
  SkillResourceState,
  SkillInvocationMode,
} from "./api-types";
import { getPluginPackageIdentity } from "./plugin-project-status";
import {
  getGlobalSettingsPath,
  updateGlobalSettings,
} from "./global-settings-file";
import { getProjectTrustStatus } from "./project-trust";
import { skillInvocationOverrideKey } from "./skill-invocation-overrides";

export const GLOBAL_SKILL_INVOCATION_MODES_SETTING = "piWebGlobalSkillInvocationModes";
export const PROJECT_SKILL_INVOCATION_MODES_SETTING = "piWebProjectSkillInvocationModes";

type SettingsRecord = Record<string, unknown>;

export interface SkillPolicyInput {
  policyKey: string;
  scope: SkillPolicyScope;
  resourceState: SkillResourceState;
  globalResourceState?: SkillResourceState;
  projectResourceState?: SkillResourceState;
  globalInvocationMode?: SkillInvocationMode;
  projectInvocationMode?: SkillInvocationMode;
  legacyGlobalInvocationOverride?: SkillOverrideState;
  declaresManualInvocation?: boolean;
  triggerMode?: "automatic" | "manual";
  availability?: SkillPolicyAvailability;
  packageIdentity?: string;
  pluginResourceKey?: string;
  staleReason?: SkillPolicyStaleReason;
}

function isRecord(value: unknown): value is SettingsRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalPath(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

function projectRelativePath(cwd: string, path: string): string | undefined {
  const rel = relative(canonicalPath(cwd), canonicalPath(path));
  return rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
    ? rel.split(sep).join("/")
    : undefined;
}

function windowsHomePackageModeKey(key: string): { localKey: string; portableKey: string; home: string; source: string; resource: string } | undefined {
  const prefix = "package:local:";
  if (process.platform !== "win32" || !key.startsWith(prefix)) return undefined;
  const rest = key.slice(prefix.length);
  const delimiter = rest.indexOf(":", /^[a-z]:[\\/]/i.test(rest) ? 2 : 0);
  if (delimiter < 0) return undefined;
  const source = rest.slice(0, delimiter);
  const resource = rest.slice(delimiter + 1);
  if (!resource || source.includes("\0") || /^[\\/]{2}[?.][\\/]/.test(source)) return undefined;
  if (source !== "~" && !/^~[\\/]/.test(source)
    && !/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+(?:[\\/]|$))/i.test(source)) return undefined;
  try {
    const identity = getPluginPackageIdentity(source, { scope: "user" });
    const homeIdentity = getPluginPackageIdentity("~", { scope: "user" });
    if (!identity.startsWith("local:") || !homeIdentity.startsWith("local:")) return undefined;
    const sourcePath = identity.slice("local:".length);
    const home = homeIdentity.slice("local:".length);
    const rel = relative(home, sourcePath);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
    const portablePath = rel ? `/${rel.split(sep).join("/")}` : "";
    return { localKey: `package:${identity}:${resource}`, portableKey: `${prefix}~${portablePath}:${resource}`, home, source, resource };
  } catch {
    return undefined;
  }
}

// Persist project-local and home-local identities portably; resolve them for the SDK in memory.
function portableModeKey(key: string, cwd?: string): string {
  const windowsHome = windowsHomePackageModeKey(key);
  if (windowsHome) return windowsHome.portableKey;
  const topLevel = "top-level:";
  if (cwd && key.startsWith(topLevel)) {
    const path = key.slice(topLevel.length);
    const expanded = path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
    if (isAbsolute(expanded)) {
      const rel = projectRelativePath(cwd, expanded);
      if (rel) return `${topLevel}project:${rel}`;
    }
  }
  const prefix = `package:local:${homedir()}`;
  return key.startsWith(`${prefix}/`) || key.startsWith(`${prefix}:`)
    ? `package:local:~${key.slice(prefix.length)}`
    : key;
}

function localModeKey(key: string, cwd?: string): string {
  const projectPrefix = "top-level:project:";
  if (cwd && key.startsWith(projectPrefix)) {
    const path = key.slice(projectPrefix.length);
    const root = canonicalPath(cwd);
    const target = resolve(root, path);
    if (path && !isAbsolute(path) && !path.split(/[\\/]/).includes("..") && projectRelativePath(root, target)) {
      return skillInvocationOverrideKey(target);
    }
    return key;
  }
  const windowsHome = windowsHomePackageModeKey(key);
  if (windowsHome) return windowsHome.localKey;
  const prefix = "package:local:~";
  return key.startsWith(`${prefix}/`) || key.startsWith(`${prefix}:`)
    ? `package:local:${homedir()}${key.slice(prefix.length)}`
    : key;
}

function readModeMap(settings: unknown, setting: string, cwd?: string): Record<string, SkillInvocationMode> {
  if (!isRecord(settings)) return {};
  const raw = settings[setting];
  if (!isRecord(raw)) return {};
  const result: Record<string, SkillInvocationMode> = {};
  const windowsPortable = new Map<string, SkillInvocationMode>();
  if (process.platform === "win32") {
    for (const [key, value] of Object.entries(raw)) {
      if (!/^package:local:~(?:[\\/]|:)/.test(key) || (value !== "automatic" && value !== "explicit-only")) continue;
      const identity = windowsHomePackageModeKey(key);
      if (identity) windowsPortable.set(identity.localKey, value);
    }
  }
  for (const [key, value] of Object.entries(raw)) {
    if (key.trim() && (value === "automatic" || value === "explicit-only")) {
      const localKey = localModeKey(key, cwd);
      const portableValue = windowsPortable.get(localKey) ?? raw[portableModeKey(localKey, cwd)];
      result[localKey] = portableValue === "automatic" || portableValue === "explicit-only"
        ? portableValue
        : value;
    }
  }
  return result;
}

export function getSkillInvocationModes(
  settings: unknown,
  scope: SkillPolicyScope,
  cwd?: string,
): Record<string, SkillInvocationMode> {
  return readModeMap(
    settings,
    scope === "global"
      ? GLOBAL_SKILL_INVOCATION_MODES_SETTING
      : PROJECT_SKILL_INVOCATION_MODES_SETTING,
    scope === "project" ? cwd : undefined,
  );
}

export function getConfiguredSkillInvocationMode(
  settings: unknown,
  scope: SkillPolicyScope,
  policyKey: string,
  cwd?: string,
): SkillInvocationMode | undefined {
  return getSkillInvocationModes(settings, scope, cwd)[policyKey];
}

/**
 * Produce the stable Reader key for a discovered skill. Package keys use the
 * Pi package identity and the resource-relative path, so an update or ref
 * change does not silently move an invocation policy. Top-level keys retain
 * the existing canonical home-relative path form.
 */
export function getSkillPolicyKey(input: {
  filePath: string;
  sourceInfo?: {
    source?: string;
    scope?: string;
    origin?: "package" | "top-level";
    baseDir?: string;
  };
  pluginResourceKey?: string;
  cwd?: string;
  agentDir?: string;
}): string {
  const source = input.sourceInfo?.source;
  const resourceKey = input.pluginResourceKey;
  if (input.sourceInfo?.origin === "package" && source && resourceKey) {
    const packageIdentity = getPluginPackageIdentity(source, {
      cwd: input.cwd,
      agentDir: input.agentDir,
      // Reader policy keys deliberately use one package identity namespace so
      // a project view can inherit a global package's mode without rewriting
      // the key when the package is updated or moved between views.
      scope: "user",
    });
    return `package:${packageIdentity}:${resourceKey.replaceAll("\\", "/")}`;
  }
  return skillInvocationOverrideKey(input.filePath);
}

function configuredMode(input: SkillPolicyInput): {
  mode: SkillInvocationMode;
  source: SkillPolicySource;
} {
  if (input.projectInvocationMode) {
    return { mode: input.projectInvocationMode, source: "explicit" };
  }
  if (input.globalInvocationMode) {
    return {
      mode: input.globalInvocationMode,
      source: input.scope === "project" ? "inherited" : "explicit",
    };
  }
  if (input.legacyGlobalInvocationOverride) {
    return {
      mode: input.legacyGlobalInvocationOverride === "enabled" ? "automatic" : "explicit-only",
      source: "legacy",
    };
  }
  if (input.declaresManualInvocation) {
    return { mode: "explicit-only", source: "frontmatter" };
  }
  if (input.triggerMode === "manual") {
    return { mode: "explicit-only", source: "trigger-analysis" };
  }
  return { mode: "automatic", source: "default" };
}

/**
 * Pure two-dimensional policy resolver. Resource state controls loading;
 * invocation mode controls prompt discovery. An unavailable or disabled
 * resource never becomes runtime loaded, prompt visible, or command usable.
 */
export function resolveSkillPolicy(input: SkillPolicyInput): PureResolvedSkillPolicy {
  const availability = input.availability ?? "available";
  const { mode, source } = configuredMode(input);
  const usable = availability === "available" && input.resourceState === "enabled";
  return {
    policyKey: input.policyKey,
    scope: input.scope,
    resourceState: input.resourceState,
    invocationMode: mode,
    invocationModeSource: source,
    availability,
    runtimeLoaded: usable,
    promptVisible: usable && mode === "automatic",
    commandUsable: usable,
    ...(input.scope === "project" && !input.projectInvocationMode && input.globalInvocationMode
      ? { projectInherited: true }
      : {}),
    ...(input.globalResourceState ? { globalResourceState: input.globalResourceState } : {}),
    ...(input.projectResourceState ? { projectResourceState: input.projectResourceState } : {}),
    ...(input.globalInvocationMode ? { globalInvocationMode: input.globalInvocationMode } : {}),
    ...(input.projectInvocationMode ? { projectInvocationMode: input.projectInvocationMode } : {}),
    ...(input.packageIdentity ? { packageIdentity: input.packageIdentity } : {}),
    ...(input.pluginResourceKey ? { pluginResourceKey: input.pluginResourceKey } : {}),
    ...(input.staleReason ? { staleReason: input.staleReason } : {}),
  };
}

export function updateModeMap(
  settings: SettingsRecord,
  setting: string,
  policyKey: string,
  mode: SkillInvocationMode | null,
  cwd?: string,
  sourcePath?: string,
): boolean {
  const raw = settings[setting];
  const current = isRecord(raw) ? structuredClone(raw) as SettingsRecord : {};
  const projectCwd = setting === PROJECT_SKILL_INVOCATION_MODES_SETTING ? cwd : undefined;
  const localKey = localModeKey(policyKey, projectCwd);
  const windowsHome = windowsHomePackageModeKey(localKey);
  const matching = windowsHome
    ? Object.keys(current).filter((key) => windowsHomePackageModeKey(key)?.localKey === localKey)
    : [];
  const inputPortable = windowsHome && /^package:local:~(?:[\\/]|:)/.test(policyKey) ? policyKey : undefined;
  let portableKey = matching.find((key) => /^package:local:~(?:[\\/]|:)/.test(key))
    ?? inputPortable ?? portableModeKey(localKey, projectCwd);
  if (windowsHome && mode !== null && !matching.includes(portableKey) && !inputPortable) {
    const original = sourcePath ?? (policyKey !== localKey ? windowsHomePackageModeKey(policyKey)?.source : undefined);
    const hinted = original && isAbsolute(original)
      ? windowsHomePackageModeKey(`package:local:${original}:${windowsHome.resource}`)
      : undefined;
    if (!hinted || hinted.localKey !== localKey || !original) throw new Error("Cannot safely save a portable Windows package mode without its original source path");
    const rel = relative(windowsHome.home, original);
    portableKey = `package:local:~${rel ? `/${rel.split(sep).join("/")}` : ""}:${windowsHome.resource}`;
  }
  const aliases = windowsHome
    ? matching.filter((key) => key !== portableKey)
    : localKey !== portableKey && Object.hasOwn(current, localKey) ? [localKey] : [];
  if (mode === null) {
    if (!Object.hasOwn(current, portableKey) && aliases.length === 0) return false;
    delete current[portableKey];
  } else {
    if (current[portableKey] === mode && aliases.length === 0) return false;
    current[portableKey] = mode;
  }
  for (const key of aliases) delete current[key];
  if (Object.keys(current).length > 0) settings[setting] = current;
  else delete settings[setting];
  return true;
}

export function updateSkillInvocationModeSettings(settings: SettingsRecord, scope: SkillPolicyScope, policyKey: string, mode: SkillInvocationMode | null, cwd?: string, sourcePath?: string): void {
  if (!policyKey.trim()) throw new Error("A stable Skill policy key is required");
  updateModeMap(settings, scope === "global" ? GLOBAL_SKILL_INVOCATION_MODES_SETTING : PROJECT_SKILL_INVOCATION_MODES_SETTING, policyKey, mode, cwd, sourcePath);
}

export async function setGlobalSkillInvocationMode(
  agentDir: string,
  policyKey: string,
  mode: SkillInvocationMode | null,
  sourcePath?: string,
): Promise<void> {
  if (!policyKey.trim()) throw new Error("A stable Skill policy key is required");
  await updateGlobalSettings(getGlobalSettingsPath(agentDir), (settings) => {
    updateSkillInvocationModeSettings(settings, "global", policyKey, mode, undefined, sourcePath);
  });
}

/** Remove only exact global invocation modes for package resources that disappeared during an update. */
export async function clearGlobalSkillInvocationModes(
  agentDir: string,
  policyKeys: Iterable<string>,
): Promise<string[]> {
  const keys = [...new Set([...policyKeys].filter((key) => key.trim()))];
  if (keys.length === 0) return [];
  return updateGlobalSettings(getGlobalSettingsPath(agentDir), (settings) => {
    if (!isRecord(settings[GLOBAL_SKILL_INVOCATION_MODES_SETTING])) return [];
    const removed: string[] = [];
    for (const policyKey of keys) {
      if (updateModeMap(settings, GLOBAL_SKILL_INVOCATION_MODES_SETTING, policyKey, null)) removed.push(policyKey);
    }
    return removed;
  });
}

export async function setProjectSkillInvocationMode(
  cwd: string,
  agentDir: string,
  policyKey: string,
  mode: SkillInvocationMode | null,
  sourcePath?: string,
): Promise<void> {
  if (!policyKey.trim()) throw new Error("A stable Skill policy key is required");
  if (!cwd.trim()) throw new Error("A project cwd is required");
  if (!agentDir.trim()) throw new Error("A project agent directory is required");
  if (!getProjectTrustStatus(cwd, agentDir).trusted) {
    throw new Error("Project settings updates are not supported for an untrusted project");
  }
  // Use Reader's existing locked read-modify-write path instead of the SDK's
  // snapshot-based updateProjectSettings. The path is deliberately fixed to
  // the project's .pi settings file so independent SDK managers cannot lose
  // each other's nested mode keys or unrelated fields.
  await updateGlobalSettings(join(cwd, ".pi", "settings.json"), (settings) => {
    updateSkillInvocationModeSettings(settings, "project", policyKey, mode, cwd, sourcePath);
  });
}
