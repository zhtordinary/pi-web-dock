import { existsSync, lstatSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { acquireSettingsLease, settingsTarget, settingsUnchanged } from "../bin/reader-settings-lease.cjs";
import { writePrivateFileAtomicSync } from "./atomic-file";

export function getGlobalSettingsPath(agentDir = getAgentDir()): string {
  return join(agentDir, "settings.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function lockSettings(path: string): Promise<{ target: string; release: () => void }> {
  const target = settingsTarget(path);
  const deadline = performance.now() + 5_000;
  for (;;) {
    try {
      const lease = acquireSettingsLease(path);
      if (lease.target === target) return lease;
      lease.release();
      throw new Error("Settings target changed while waiting");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ELOCKED" || performance.now() >= deadline) throw error;
      await delay(10);
    }
  }
}

function parseSettings(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  // Match Pi's SettingsManager: a leading BOM is ignored and an empty file is
  // an empty settings object, so read-modify-write does not reject Pi-valid files.
  const content = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  if (!content) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(content); }
  catch { throw new SyntaxError(`Invalid settings.json at ${path}: not valid JSON`); }
  if (!isRecord(parsed)) throw new Error(`Invalid settings.json at ${path}: expected an object`);
  return parsed;
}

/** The raw `defaultTools` entries, `+name` / `-name` modifiers included; undefined when unset. */
export function defaultToolEntries(settings: Record<string, unknown>): string[] | undefined {
  if (settings.defaultTools === undefined) return undefined;
  if (
    !Array.isArray(settings.defaultTools)
    || settings.defaultTools.some((name) => typeof name !== "string")
  ) {
    throw new Error("Invalid settings.json: defaultTools must be an array of strings");
  }
  return [...settings.defaultTools as string[]];
}

/** Read the settings under the lock; a missing file reads as `{}` without being created. */
export async function readGlobalSettings<T>(
  settingsPath: string,
  read: (settings: Record<string, unknown>) => T,
): Promise<T> {
  if (!existsSync(settingsPath)) {
    try { lstatSync(settingsPath); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return read({});
      throw error;
    }
    throw new Error("Settings path exists but cannot be resolved");
  }
  const { target, release } = await lockSettings(settingsPath);
  try {
    const result = read(parseSettings(target));
    if (settingsTarget(settingsPath) !== target) throw new Error("Settings target changed during read");
    return result;
  } finally {
    await release();
  }
}

/** Mutate the latest settings while holding the same physical lock as Pi writers. */
export async function updateGlobalSettings<T>(
  settingsPath: string,
  update: (settings: Record<string, unknown>) => T | Promise<T>,
  validateTarget?: () => string | void,
  preserveMode = false,
): Promise<T> {
  mkdirSync(dirname(settingsPath), { recursive: true });
  const { target, release } = await lockSettings(settingsPath);
  try {
    const pinned = validateTarget?.();
    if (pinned && settingsTarget(pinned) !== target) throw new Error("Settings target changed before write");
    const identity = statSync(target, { throwIfNoEntry: false, bigint: true });
    const settings = parseSettings(target);
    const before = JSON.stringify(settings);
    const result = await update(settings);
    const validated = validateTarget?.();
    if ((validated && settingsTarget(validated) !== target) || !settingsUnchanged(settingsPath, target, identity)) {
      throw new Error("Settings target changed before write");
    }
    if (JSON.stringify(settings) !== before) {
      const mode = preserveMode && identity ? Number(identity.mode) & 0o777 : 0o600;
      writePrivateFileAtomicSync(target, `${JSON.stringify(settings, null, 2)}\n`, mode);
    }
    return result;
  } finally {
    release();
  }
}
