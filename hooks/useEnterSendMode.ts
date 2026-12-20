import { useSyncExternalStore } from "react";
import { useIsMobile } from "./useIsMobile";

export type EnterSendMode = "enter" | "ctrlEnter";
export type EnterSendChoice = EnterSendMode | "unset";

export const ENTER_SEND_MODE_STORAGE_KEY = "pi-enter-send-mode";

function readStoredChoice(): EnterSendChoice {
  try {
    const raw = window.localStorage.getItem(ENTER_SEND_MODE_STORAGE_KEY);
    return raw === "enter" || raw === "ctrlEnter" ? raw : "unset";
  } catch {
    return "unset";
  }
}

let choice: EnterSendChoice | null = null;
let unsaved = false;
const listeners = new Set<() => void>();

function getSnapshot(): EnterSendChoice {
  if (choice === null) choice = readStoredChoice();
  return choice;
}

function onStorage(event: StorageEvent): void {
  if (event.key !== null && event.key !== ENTER_SEND_MODE_STORAGE_KEY) return;
  unsaved = false;
  const next = readStoredChoice();
  if (next === choice) return;
  choice = next;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) {
    window.addEventListener("storage", onStorage);
    if (!unsaved) choice = readStoredChoice();
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener("storage", onStorage);
  };
}

export function effectiveEnterSendMode(stored: EnterSendChoice, isMobile: boolean): EnterSendMode {
  if (stored !== "unset") return stored;
  return isMobile ? "ctrlEnter" : "enter";
}

export function setEnterSendMode(next: EnterSendMode): void {
  if (next === getSnapshot()) return;
  choice = next;
  try {
    window.localStorage.setItem(ENTER_SEND_MODE_STORAGE_KEY, next);
    unsaved = false;
  } catch {
    unsaved = true;
  }
  listeners.forEach((listener) => listener());
}

export function useEnterSendMode(): EnterSendMode {
  const stored = useSyncExternalStore(subscribe, getSnapshot, () => "unset" as const);
  return effectiveEnterSendMode(stored, useIsMobile());
}
