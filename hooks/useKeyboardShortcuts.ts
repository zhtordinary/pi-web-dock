"use client";

import { useEffect } from "react";

export function isNewSessionShortcut(event: {
  key: string; code?: string | null; ctrlKey: boolean; altKey: boolean;
  defaultPrevented?: boolean; isComposing?: boolean; keyCode?: number;
}): boolean {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || !event.ctrlKey || !event.altKey) return false;
  // Option+N is a dead key on macOS; character-producing AltGr keys stay text.
  return event.key.toLowerCase() === "n" || (event.key === "Dead" && event.code === "KeyN");
}

// ---------------------------------------------------------------------------
// Hook: global keyboard shortcuts
// ---------------------------------------------------------------------------

interface UseGlobalKeyboardShortcutsOptions {
  /** Called when Ctrl+Alt+N is pressed. Receives current cwd. */
  onNewSession?: (cwd: string) => void;
  /** The currently selected project directory (sidebar cwd). */
  activeCwd?: string | null;
  /** Called when Cmd+P or Ctrl+P is pressed for file search. */
  onFileSearch?: () => void;
}

/**
 * Register global keyboard shortcuts for the application.
 *
 * Shortcuts handled here:
 *   Ctrl+Alt+N   – create a new session in the active project directory
 *   Cmd+P/Ctrl+P – quick file search in explorer
 */
export function useGlobalKeyboardShortcuts(
  options: UseGlobalKeyboardShortcutsOptions,
): void {
  const { onNewSession, activeCwd, onFileSearch } = options;

  useEffect(() => {
    const handler = (e: KeyboardEvent): void => {
      // ---- Cmd+P / Ctrl+P: quick file search ----
      if ((e.metaKey || e.ctrlKey) && (e.key === "p" || e.key === "P" || e.code === "KeyP") && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        onFileSearch?.();
        return;
      }

      // ---- Ctrl+Alt+N: new session ----
      if (isNewSessionShortcut(e)) {
        if (!activeCwd || !onNewSession) return;
        e.preventDefault();
        onNewSession(activeCwd);
      }
    };

    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [activeCwd, onFileSearch, onNewSession]);
}
