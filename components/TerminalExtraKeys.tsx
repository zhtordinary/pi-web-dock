"use client";

import { useCallback, useRef, useState, useSyncExternalStore } from "react";
import { useI18n } from "@/hooks/useI18n";
import { NO_TERMINAL_MODIFIERS, TERMINAL_EXTRA_KEYS, type TerminalExtraKey, type TerminalModifier, type TerminalModifiers } from "@/lib/terminal-extra-keys";

function isTouchPortrait(): boolean {
  if (typeof window === "undefined") return false;
  const orientation = window.screen.orientation?.type;
  if (orientation) return window.matchMedia("(pointer: coarse)").matches && orientation.startsWith("portrait");
  return window.matchMedia("(pointer: coarse)").matches && window.innerHeight >= window.innerWidth;
}

function subscribeTouchPortrait(callback: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const media = window.matchMedia("(pointer: coarse)");
  media.addEventListener("change", callback);
  window.addEventListener("resize", callback);
  window.screen.orientation?.addEventListener("change", callback);
  return () => {
    media.removeEventListener("change", callback);
    window.removeEventListener("resize", callback);
    window.screen.orientation?.removeEventListener("change", callback);
  };
}

export function useTerminalExtraKeysVisible(): boolean {
  return useSyncExternalStore(subscribeTouchPortrait, isTouchPortrait, () => false);
}

/** One-shot CTRL/ALT state shared by terminal-like extension panels. */
export function useTerminalModifiers() {
  const [modifiers, setModifiers] = useState<TerminalModifiers>(NO_TERMINAL_MODIFIERS);
  const modifiersRef = useRef(modifiers);
  const consumeModifiers = useCallback(() => {
    const current = modifiersRef.current;
    if (current.ctrl || current.alt) {
      modifiersRef.current = NO_TERMINAL_MODIFIERS;
      setModifiers(NO_TERMINAL_MODIFIERS);
    }
    return current;
  }, []);
  const toggleModifier = useCallback((modifier: TerminalModifier) => {
    const next = { ...modifiersRef.current, [modifier]: !modifiersRef.current[modifier] };
    modifiersRef.current = next;
    setModifiers(next);
  }, []);
  return { modifiers, consumeModifiers, toggleModifier };
}

const LABELS: Record<TerminalExtraKey | TerminalModifier, string> = {
  Escape: "ESC", Tab: "TAB", Enter: "ENTER", "/": "/", "-": "-", Home: "HOME", End: "END",
  ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→", PageUp: "PGUP", PageDown: "PGDN", ctrl: "CTRL", alt: "ALT",
};

export function TerminalExtraKeys({ modifiers, disabled, onKey, onToggleModifier, onPaste }: {
  modifiers: TerminalModifiers;
  disabled: boolean;
  onKey: (key: TerminalExtraKey) => void;
  onToggleModifier: (modifier: TerminalModifier) => void;
  onPaste?: () => void;
}) {
  const { t } = useI18n();
  const press = (key: TerminalExtraKey | TerminalModifier) => {
    if (disabled) return;
    if (key === "ctrl" || key === "alt") onToggleModifier(key);
    else onKey(key);
  };
  return <div className={onPaste ? "terminal-extra-keys has-paste" : "terminal-extra-keys"} role="toolbar" aria-label={`${t("terminal.title")} · ESC / CTRL / ALT`}>
    {TERMINAL_EXTRA_KEYS.map((key) => <button
      key={key} type="button" disabled={disabled}
      aria-label={key} aria-pressed={key === "ctrl" || key === "alt" ? modifiers[key] : undefined}
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => press(key)}
      onContextMenu={(event) => event.preventDefault()}
    >{LABELS[key]}</button>)}
    {onPaste && <button
      type="button"
      tabIndex={-1}
      className="terminal-extra-keys-paste"
      aria-label={t("terminal.paste")}
      onClick={onPaste}
      onContextMenu={(event) => event.preventDefault()}
      disabled={disabled}
    >PASTE</button>}
  </div>;
}
