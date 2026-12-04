"use client";

import { useEffect, useSyncExternalStore } from "react";
import { loadPrismLanguages, prismLanguagesLoaded, subscribePrismLanguages } from "@/lib/prism-languages";

/**
 * True once every Prism language is registered (lib/prism-languages.ts). While
 * `enabled`, a highlighter mounting before that starts the load and renders
 * again when it is done; until then it should render its code as plain text.
 */
export function usePrismLanguages(enabled = true): boolean {
  const ready = useSyncExternalStore(subscribePrismLanguages, prismLanguagesLoaded, () => false);
  useEffect(() => {
    if (ready || !enabled) return;
    let active = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    void loadPrismLanguages().catch(() => {
      if (active) retry = setTimeout(() => { void loadPrismLanguages().catch(() => {}); }, 1_000);
    });
    return () => { active = false; if (retry !== undefined) clearTimeout(retry); };
  }, [enabled, ready]);
  return ready;
}
