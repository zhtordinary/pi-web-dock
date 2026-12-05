import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { SkillOverrideState } from "./api-types";
import { updateGlobalSettings } from "./global-settings-file";

export const GLOBAL_SKILL_INVOCATION_OVERRIDES_SETTING = "piWebGlobalSkillInvocationOverrides";

type SettingsRecord = Record<string, unknown>;

function isRecord(value: unknown): value is SettingsRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalPathOrResolve(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

export function skillInvocationOverrideKey(filePath: string, homeDir = homedir()): string {
  // Canonicalize the home too, so macOS /var and /private/var aliases share one key.
  const home = canonicalPathOrResolve(homeDir);
  const apparentHome = resolve(homeDir);
  const apparentPath = resolve(filePath);
  const canonicalPath = canonicalPathOrResolve(filePath);
  const withinHome = (base: string, candidate: string): string | undefined => {
    const relativeHomePath = relative(base, candidate);
    return relativeHomePath && relativeHomePath !== ".."
      && !relativeHomePath.startsWith(`..${sep}`) && !isAbsolute(relativeHomePath)
      ? `top-level:~/${relativeHomePath.split(sep).join("/")}`
      : undefined;
  };
  // Prefer the real home-relative identity, but keep discovered home paths
  // portable when a global Skill symlink resolves outside the home directory.
  return withinHome(home, canonicalPath) ?? withinHome(apparentHome, apparentPath)
    ?? `top-level:${canonicalPath.replaceAll("\\", "/")}`;
}

export function getGlobalSkillInvocationOverride(
  globalSettings: unknown,
  filePath: string,
  homeDir = homedir(),
): SkillOverrideState | undefined {
  if (!isRecord(globalSettings)) return undefined;
  const overrides = globalSettings[GLOBAL_SKILL_INVOCATION_OVERRIDES_SETTING];
  if (!isRecord(overrides)) return undefined;
  const state = overrides[skillInvocationOverrideKey(filePath, homeDir)];
  return state === "enabled" || state === "disabled" ? state : undefined;
}

export async function setGlobalSkillInvocationOverride(
  agentDir: string,
  filePath: string,
  state: SkillOverrideState,
): Promise<void> {
  if (!isAbsolute(filePath) || basename(filePath) !== "SKILL.md") {
    throw new Error("A discovered absolute SKILL.md path is required");
  }
  if (state !== "enabled" && state !== "disabled") throw new Error("Invalid Skill invocation state");

  await updateGlobalSettings(join(agentDir, "settings.json"), (settings) => {
    const existing = settings[GLOBAL_SKILL_INVOCATION_OVERRIDES_SETTING];
    if (existing !== undefined && (!isRecord(existing)
      || Object.values(existing).some((value) => value !== "enabled" && value !== "disabled"))) {
      throw new Error("Global Skill invocation settings are invalid");
    }
    const overrides = (existing ?? {}) as SettingsRecord;
    overrides[skillInvocationOverrideKey(filePath)] = state;
    settings[GLOBAL_SKILL_INVOCATION_OVERRIDES_SETTING] = overrides;
  });
}
