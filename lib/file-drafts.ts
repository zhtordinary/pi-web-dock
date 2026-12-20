import { useCallback, useSyncExternalStore } from "react";
import type { FileViewerDisplayMode } from "./file-viewer-state";

/** Page-lived drafts shared by file viewers so remounts and tab/workspace switches do not lose edits. */
export interface FileDraft {
  text: string;
  original: string;
  /** SHA-256 of the bytes the editor started from. */
  base: string;
  returnMode: FileViewerDisplayMode;
  revision: number;
  conflict: boolean;
}

const drafts = new Map<string, FileDraft>();
const listeners = new Set<() => void>();
let revision = 0;

function notify(): void { for (const listener of listeners) listener(); }
function subscribe(listener: () => void): () => void { listeners.add(listener); return () => listeners.delete(listener); }

export function isFileDraftDirty(draft: FileDraft | undefined): boolean { return draft !== undefined && draft.text !== draft.original; }
export function getFileDraft(filePath: string): FileDraft | undefined { return drafts.get(filePath); }
export function hasUnsavedFileDraft(filePath: string): boolean { return isFileDraftDirty(drafts.get(filePath)); }

export function startFileDraft(filePath: string, draft: Pick<FileDraft, "text" | "base" | "returnMode"> & { original?: string }): void {
  drafts.set(filePath, { ...draft, original: draft.original ?? draft.text, revision: ++revision, conflict: false });
  notify();
}

export function endFileDraft(filePath: string): void { if (drafts.delete(filePath)) notify(); }

/** Update text in place; listeners are notified only when clean/dirty changes. */
export function setFileDraftText(filePath: string, text: string): void {
  const draft = drafts.get(filePath);
  if (!draft || draft.text === text) return;
  const wasDirty = isFileDraftDirty(draft);
  draft.text = text;
  if (wasDirty !== isFileDraftDirty(draft)) { drafts.set(filePath, { ...draft }); notify(); }
}

export function findFileDraft(revisionId: number): { filePath: string; draft: FileDraft } | undefined {
  for (const [filePath, draft] of drafts) if (draft.revision === revisionId) return { filePath, draft };
  return undefined;
}

export function getFileDraftRevision(filePath: string, revisionId: number): FileDraft | undefined {
  const draft = drafts.get(filePath);
  return draft?.revision === revisionId ? draft : undefined;
}

export function fileDraftAfterSave(revisionId: number, text: string):
  | { kind: "gone" }
  | { kind: "done" | "typed"; filePath: string } {
  const sent = findFileDraft(revisionId);
  if (!sent) return { kind: "gone" };
  return { kind: sent.draft.text === text ? "done" : "typed", filePath: sent.filePath };
}

export function rebaseFileDraft(revisionId: number, original: string, base: string): void {
  const sent = findFileDraft(revisionId);
  if (!sent) return;
  drafts.set(sent.filePath, { ...sent.draft, original, base, conflict: false });
  notify();
}

export function markFileDraftConflict(revisionId: number): void {
  const sent = findFileDraft(revisionId);
  if (!sent || sent.draft.conflict) return;
  drafts.set(sent.filePath, { ...sent.draft, conflict: true });
  notify();
}

export function moveFileDrafts(target: (filePath: string) => string | null): void {
  let changed = false;
  for (const [filePath, draft] of [...drafts]) {
    const next = target(filePath);
    if (next === null || next === filePath) continue;
    drafts.delete(filePath);
    drafts.set(next, draft);
    changed = true;
  }
  if (changed) notify();
}

export function dropFileDrafts(matches: (filePath: string) => boolean): void {
  let changed = false;
  for (const filePath of [...drafts.keys()]) {
    if (!matches(filePath)) continue;
    drafts.delete(filePath);
    changed = true;
  }
  if (changed) notify();
}

export function useFileDraft(filePath: string): FileDraft | undefined {
  const read = useCallback(() => drafts.get(filePath), [filePath]);
  return useSyncExternalStore(subscribe, read, () => undefined);
}

export function resetFileDraftsForTests(): void { drafts.clear(); revision = 0; notify(); }

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", (event) => {
    for (const draft of drafts.values()) {
      if (!isFileDraftDirty(draft)) continue;
      event.preventDefault();
      event.returnValue = "";
      return;
    }
  });
}
