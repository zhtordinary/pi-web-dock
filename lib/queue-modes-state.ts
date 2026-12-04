import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { getGlobalSettingsPath } from "./global-settings-file";
import { acquireStateWriteLock } from "./state-file-transaction";

export type QueueModeReservation =
  | { state: "idle" }
  | { state: "reserved"; id: string; expiresAt: number }
  | { state: "running"; id: string };

function physicalSettingsPath(): string {
  const settingsPath = getGlobalSettingsPath();
  let physical: string;
  try {
    physical = realpathSync(settingsPath);
    if (statSync(physical).nlink > 1) throw new Error("Hard-linked settings are not supported for queue mode changes");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    try {
      lstatSync(settingsPath);
      throw new Error("Settings path exists but cannot be resolved");
    } catch (statError) {
      if ((statError as NodeJS.ErrnoException).code !== "ENOENT") throw statError;
    }
    physical = join(realpathSync(dirname(resolve(settingsPath))), "settings.json");
  }
  return physical;
}

export function acquireQueueModesState() {
  const settingsTarget = physicalSettingsPath();
  const identity = createHash("sha256").update(settingsTarget).digest("hex");
  const root = process.env.PI_WEB_QUEUE_MODES_STATE_ROOT?.trim() || join(homedir(), ".local", "state", "pi-web-reader", "queue-modes");
  const path = join(root, `${identity}.json`);
  const release = acquireStateWriteLock(path);
  return {
    release,
    settingsTarget,
    validateTarget(): string {
      if (physicalSettingsPath() !== settingsTarget) throw new Error("Queue mode settings target changed");
      return settingsTarget;
    },
    read(): QueueModeReservation {
      let raw: string;
      try { raw = readFileSync(path, "utf8"); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "idle" };
        throw error;
      }
      const value: unknown = JSON.parse(raw);
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid queue mode state");
      const record = value as Record<string, unknown>;
      if (record.state === "idle") return { state: "idle" };
      if (record.state === "running" && typeof record.id === "string") return { state: "running", id: record.id };
      if (record.state === "reserved" && typeof record.id === "string" && typeof record.expiresAt === "number" && Number.isFinite(record.expiresAt)) {
        return { state: "reserved", id: record.id, expiresAt: record.expiresAt };
      }
      throw new Error("Invalid queue mode state");
    },
    write(state: QueueModeReservation): void {
      writePrivateFileAtomicSync(path, `${JSON.stringify(state)}\n`);
    },
  };
}
