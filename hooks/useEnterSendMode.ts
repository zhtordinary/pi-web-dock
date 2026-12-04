import { useSyncExternalStore } from "react";

export type EnterSendMode = "enter" | "ctrlEnter";

export const ENTER_SEND_MODE_STORAGE_KEY = "pi-enter-send-mode";
export const ENTER_SEND_MODE_DEFAULT: EnterSendMode = "enter";

function readStoredMode(): EnterSendMode {
  try {
    const raw = window.localStorage.getItem(ENTER_SEND_MODE_STORAGE_KEY);
    return raw === "ctrlEnter" ? "ctrlEnter" : "enter";
  } catch {
    return ENTER_SEND_MODE_DEFAULT;
  }
}

let mode: EnterSendMode | null = null;
let unsaved = false;
const listeners = new Set<() => void>();

function getSnapshot(): EnterSendMode {
  if (mode === null) mode = readStoredMode();
  return mode;
}

function onStorage(event: StorageEvent): void {
  if (event.key !== null && event.key !== ENTER_SEND_MODE_STORAGE_KEY) return;
  unsaved = false;
  const next = readStoredMode();
  if (next === mode) return;
  mode = next;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) {
    window.addEventListener("storage", onStorage);
    if (!unsaved) mode = readStoredMode();
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener("storage", onStorage);
  };
}

export function setEnterSendMode(next: EnterSendMode): void {
  if (next === getSnapshot()) return;
  mode = next;
  try {
    window.localStorage.setItem(ENTER_SEND_MODE_STORAGE_KEY, next);
    unsaved = false;
  } catch {
    unsaved = true;
  }
  listeners.forEach((listener) => listener());
}

export function useEnterSendMode(): EnterSendMode {
  return useSyncExternalStore(subscribe, getSnapshot, () => ENTER_SEND_MODE_DEFAULT);
}
