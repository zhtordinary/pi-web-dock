// react-syntax-highlighter's `Prism` build imports refractor/all, which
// registers every Prism language (about 300) when its module is evaluated:
// ~650 ms of the first render at 4x CPU throttling on every page load, code on
// screen or not. Components use the core-only `PrismLight` instead, and the
// languages load in a chunk of their own the first time a highlighter needs
// them. The highlighter's full Prism entry registers into the same core
// instance PrismLight renders with, so every language and alias still works.

let loaded = false;
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

export function subscribePrismLanguages(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function prismLanguagesLoaded(): boolean {
  return loaded;
}

/** Loads every Prism language once; a failed chunk load may be retried. */
export function loadPrismLanguages(): Promise<void> {
  loading ??= import("react-syntax-highlighter/dist/esm/prism").then(
    () => {
      loaded = true;
      for (const listener of listeners) listener();
    },
    (error: unknown) => {
      loading = null;
      throw error;
    },
  );
  return loading;
}
