import { isBase64ImageWithinLimits } from "./image-attachments";
import type { QuoteContextItem } from "./quote-context";

export interface ChatDraftImage {
  data: string;
  mimeType: string;
}

export interface HistoryEditDraft {
  entryId: string;
  clientMessageId?: string;
}

export interface PendingSubmissionDraft {
  clientMessageId: string;
  value: string;
  images: ChatDraftImage[];
}

export interface ChatDraft {
  value: string;
  images: ChatDraftImage[];
  intentId?: string;
  quotes?: QuoteContextItem[];
  autoCompactionEnabled?: boolean;
  /** The historical user entry this draft must not be sent as an ordinary prompt. */
  historyEdit?: HistoryEditDraft | null;
  /** The last prompt identity awaiting a durable acknowledgement. */
  pendingSubmission?: PendingSubmissionDraft | null;
  /** Deduplication for this draft content lifecycle, including unacknowledged recalls. */
  recalledQueueOperations?: string[];
}

export function sameDraftContent(draft: ChatDraft, current: ChatDraft): boolean {
  return draft.value === current.value && JSON.stringify(draft.quotes ?? []) === JSON.stringify(current.quotes ?? [])
    && draft.images.length === current.images.length
    && draft.images.every((image, index) => image.data === current.images[index]?.data
      && image.mimeType === current.images[index]?.mimeType);
}

export function samePromptDraft(draft: ChatDraft, current: ChatDraft): boolean {
  return Boolean(draft.intentId) && draft.intentId === current.intentId && sameDraftContent(draft, current);
}

export function sameSubmittedDraft(draft: ChatDraft | null | undefined, text: string, images: ChatDraftImage[] | undefined, quotes: QuoteContextItem[] | undefined, intentId: string): boolean {
  return Boolean(draft && samePromptDraft(draft, { value: text, images: images ?? [], quotes, intentId }));
}

export type DraftKey = string | { kind: "session" | "history"; sessionId: string; peer: string | null };

export const DRAFT_PERSISTENCE_EVENT = "pi-web:draft-persistence";

type DraftPersistenceIssue = "conflict" | "unavailable";

const durableDraftRaw = new Map<string, string | null>();
const draftPersistenceIssues = new Map<string, DraftPersistenceIssue>();

export function getDraftPersistenceIssue(key: DraftKey): DraftPersistenceIssue | undefined {
  return draftPersistenceIssues.get(draftKeyIdentity(key));
}

function reportDraftPersistenceIssue(key: DraftKey, issue: DraftPersistenceIssue): void {
  const identity = draftKeyIdentity(key);
  draftPersistenceIssues.set(identity, issue);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(DRAFT_PERSISTENCE_EVENT, { detail: { key: identity, issue } }));
  }
}

export function sessionDraftKey(sessionId: string, peer?: string | null): DraftKey {
  return { kind: "session", sessionId, peer: peer ?? null };
}

export function historyDraftKey(sessionId: string, peer?: string | null): DraftKey {
  return { kind: "history", sessionId, peer: peer ?? null };
}

export function legacyHistoryDraftKey(sessionId: string, peer?: string | null): string {
  return [peer ?? "local", sessionId].map(encodeURIComponent).join(":");
}

const drafts = new Map<string, ChatDraft>();

export function hasMemoryDraftContent(): boolean {
  return Array.from(drafts.values()).some((draft) => Boolean(draft.value || draft.images.length || draft.quotes?.length || draft.historyEdit || draft.pendingSubmission));
}

// 草稿按会话持久化到 localStorage：聚合页切会话会重载 iframe（内存 Map 随之清空），
// 持久化后同源重载可读回；图片 data URL 可能超 5MB 配额，写失败时静默回退内存。
const STORAGE_PREFIX = "pi-web-draft:";
const SESSION_STORAGE_PREFIX = "pi-web-owned-draft:";

export function draftKeyIdentity(key: DraftKey): string {
  return typeof key === "string"
    ? STORAGE_PREFIX + key
    : SESSION_STORAGE_PREFIX + JSON.stringify([key.kind, key.peer, key.sessionId]);
}

export function sameDraftKey(a: DraftKey | undefined, b: DraftKey | undefined): boolean {
  return a === undefined || b === undefined ? a === b : draftKeyIdentity(a) === draftKeyIdentity(b);
}

export function releaseSubmittedDraft(submitted: ChatDraft, current: ChatDraft, submittedKey: DraftKey | undefined, currentKey: DraftKey | undefined, ready: boolean, clear: () => boolean, released: () => void): boolean {
  if (!ready || !sameDraftKey(currentKey, submittedKey) || !samePromptDraft(submitted, current)) return true;
  if (clear() === false) return false;
  released(); return true;
}

function cloneDraft(draft: ChatDraft): ChatDraft {
  return {
    value: draft.value,
    images: draft.images.map((image) => ({ ...image })),
    ...(draft.intentId ? { intentId: draft.intentId } : {}),
    ...(draft.recalledQueueOperations ? { recalledQueueOperations: [...draft.recalledQueueOperations] } : {}),
    ...(Array.isArray(draft.quotes) ? { quotes: draft.quotes.map((q) => ({ ...q })) } : {}),
    ...(draft.historyEdit ? { historyEdit: { ...draft.historyEdit } } : {}),
    ...(draft.pendingSubmission ? {
      pendingSubmission: {
        ...draft.pendingSubmission,
        images: draft.pendingSubmission.images.map((image) => ({ ...image })),
      },
    } : {}),
    ...(typeof draft.autoCompactionEnabled === "boolean" ? { autoCompactionEnabled: draft.autoCompactionEnabled } : {}),
  };
}

function isEmptyDraft(draft: ChatDraft): boolean {
  return (
    !draft.value &&
    draft.images.length === 0 &&
    (!draft.quotes || draft.quotes.length === 0) &&
    !draft.historyEdit &&
    !draft.pendingSubmission &&
    typeof draft.autoCompactionEnabled !== "boolean"
  );
}

function parseStoredDraft(raw: string | null): ChatDraft | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as ChatDraft;
    if (!Array.isArray(parsed.images) || typeof parsed.value !== "string") return null;
    if (parsed.quotes && !Array.isArray(parsed.quotes)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function readStorage(key: DraftKey): ChatDraft | null {
  const identity = draftKeyIdentity(key);
  try {
    const raw = localStorage.getItem(identity);
    durableDraftRaw.set(identity, raw);
    const stored = parseStoredDraft(raw);
    if (stored) return stored;
    // Keep the pre-Reader draft as a read-only migration source. Do not delete
    // it until the user has seen and replaced it with the current format.
    if (!raw && typeof key !== "string" && key.kind === "session" && !key.peer) {
      const legacy = localStorage.getItem(`pi-web:draft:${key.sessionId}`);
      if (legacy) {
        const parsed = JSON.parse(legacy) as { text?: unknown };
        if (typeof parsed.text === "string") return { value: parsed.text, images: [] };
      }
    }
    return null;
  } catch {
    return null;
  }
}

function readLegacyNewSessionDraft(key: string): { storageKey: string; draft: ChatDraft } | null {
  const prefix = `${STORAGE_PREFIX}${key}:instance:`;
  const candidates: Array<{ storageKey: string; draft: ChatDraft }> = [];
  try {
    if (typeof localStorage.length !== "number" || typeof localStorage.key !== "function") return null;
    for (let index = 0; index < localStorage.length; index += 1) {
      const storageKey = localStorage.key(index);
      if (!storageKey?.startsWith(prefix) || !/^\d+$/.test(storageKey.slice(prefix.length))) continue;
      const draft = parseStoredDraft(localStorage.getItem(storageKey));
      if (draft) candidates.push({ storageKey, draft });
    }
  } catch {
    return null;
  }
  return candidates.length === 1 ? candidates[0] : null;
}

function writeStorage(key: DraftKey, draft: ChatDraft | null): boolean {
  const identity = draftKeyIdentity(key);
  try {
    const currentRaw = localStorage.getItem(identity);
    // localStorage has no atomic compare-and-set; re-read to catch a synchronous cross-tab interleave before committing.
    const stableRaw = localStorage.getItem(identity);
    const expectedRaw = durableDraftRaw.get(identity);
    if (stableRaw !== currentRaw || currentRaw !== expectedRaw) {
      reportDraftPersistenceIssue(key, "conflict");
      return false;
    }
    if (draft) {
      const raw = JSON.stringify(draft);
      localStorage.setItem(identity, raw);
      durableDraftRaw.set(identity, raw);
    } else {
      localStorage.removeItem(identity);
      durableDraftRaw.set(identity, null);
    }
    draftPersistenceIssues.delete(identity);
    return true;
  } catch {
    // Keep the last durable copy. The in-memory draft remains available for this view.
    reportDraftPersistenceIssue(key, "unavailable");
    return false;
  }
}

export function getDraft(key: DraftKey): ChatDraft | null {
  const identity = draftKeyIdentity(key);
  const mem = drafts.get(identity);
  if (mem) return cloneDraft(mem);
  if (typeof localStorage !== "undefined") {
    if (durableDraftRaw.has(identity)) {
      try {
        if (localStorage.getItem(identity) !== durableDraftRaw.get(identity)) {
          reportDraftPersistenceIssue(key, "conflict");
          return null;
        }
      } catch {
        reportDraftPersistenceIssue(key, "unavailable");
        return null;
      }
    }
    const stored = readStorage(key);
    if (stored) {
      drafts.set(identity, cloneDraft(stored));
      return cloneDraft(stored);
    }
    if (typeof key === "string" && key.startsWith("new:")) {
      const migrated = readLegacyNewSessionDraft(key);
      if (migrated) {
        const draft = cloneDraft(migrated.draft);
        drafts.set(identity, draft);
        if (writeStorage(key, draft)) {
          try { localStorage.removeItem(migrated.storageKey); } catch { /* best effort */ }
        }
        return cloneDraft(draft);
      }
    }
  }
  return null;
}

export function setDraft(key: DraftKey, draft: ChatDraft): boolean {
  const previous = getDraft(key);
  const preference = draft.autoCompactionEnabled ?? previous?.autoCompactionEnabled;
  const recalledQueueOperations = draft.recalledQueueOperations ?? previous?.recalledQueueOperations;
  const historyEdit = draft.historyEdit === undefined ? previous?.historyEdit : draft.historyEdit;
  const pendingSubmission = draft.pendingSubmission === undefined ? previous?.pendingSubmission : draft.pendingSubmission;
  const intentId = draft.intentId ?? previous?.intentId;
  if (historyEdit === null) {
    const { historyEdit: _historyEdit, ...withoutHistoryEdit } = draft;
    draft = withoutHistoryEdit;
  } else if (historyEdit) {
    draft = { ...draft, historyEdit: { ...historyEdit } };
  }
  draft = {
    ...draft,
    ...(recalledQueueOperations ? { recalledQueueOperations } : {}),
    ...(typeof preference === "boolean" ? { autoCompactionEnabled: preference } : {}),
    ...(pendingSubmission ? { pendingSubmission } : {}),
    ...(intentId ? { intentId } : {}),
  };
  if (isEmptyDraft(draft)) {
    drafts.delete(draftKeyIdentity(key));
    if (typeof localStorage !== "undefined") return writeStorage(key, null);
    return true;
  }
  drafts.set(draftKeyIdentity(key), cloneDraft(draft));
  return typeof localStorage !== "undefined" ? writeStorage(key, draft) : true;
}

/** Always restore the visible input. Only a successful durable write permits automatic ACK. */
export function setRecalledDraft(key: DraftKey, draft: ChatDraft, operationId: string): { durable: boolean } {
  const previous = getDraft(key);
  // A count limit can evict an unresolved operation while its text is still
  // present. Keep the set for this draft's lifecycle; explicit clear/consume
  // retires it along with the draft, and rekey merges it with the content.
  const operations = [...new Set([...(previous?.recalledQueueOperations ?? []), operationId])];
  const saved = cloneDraft({ ...draft,
    ...(draft.intentId === undefined && previous?.intentId ? { intentId: previous.intentId } : {}),
    ...(draft.historyEdit === undefined && previous?.historyEdit ? { historyEdit: previous.historyEdit } : {}),
    ...(draft.pendingSubmission === undefined && previous?.pendingSubmission ? { pendingSubmission: previous.pendingSubmission } : {}),
    ...(typeof previous?.autoCompactionEnabled === "boolean" ? { autoCompactionEnabled: previous.autoCompactionEnabled } : {}),
    recalledQueueOperations: operations,
  });
  const durable = typeof localStorage !== "undefined" ? writeStorage(key, saved) : false;
  drafts.set(draftKeyIdentity(key), saved);
  return { durable };
}

export function isRecalledDraftDurable(key: DraftKey, operationId: string): boolean {
  return readStorage(key)?.recalledQueueOperations?.includes(operationId) === true;
}

export function clearDraft(key: DraftKey): boolean {
  const identity = draftKeyIdentity(key);
  if (typeof localStorage !== "undefined") {
    if (draftPersistenceIssues.get(identity) === "unavailable" && durableDraftRaw.get(identity)) return false;
    if (!durableDraftRaw.has(identity)) readStorage(key);
    if (!writeStorage(key, null)) return false;
  }
  drafts.delete(draftKeyIdentity(key));
  return true;
}

export function consumeSubmittedDraft(key: DraftKey, submitted: ChatDraft): boolean {
  const identity = draftKeyIdentity(key);
  const memory = drafts.get(identity);
  if (typeof localStorage !== "undefined") {
    try {
      const raw = localStorage.getItem(identity);
      const stored = parseStoredDraft(raw);
      if (raw && !stored) return false;
      if (stored && !samePromptDraft(stored, submitted)) return false;
      if (stored && !writeStorage(key, null)) return false;
    } catch {
      reportDraftPersistenceIssue(key, "unavailable");
      return false;
    }
  }
  if (memory && !samePromptDraft(memory, submitted)) return false;
  if (memory) drafts.delete(identity);
  return true;
}

export function mergeRestoredSubmissionText(submitted: string, current: string): string {
  if (!submitted.trim()) return current;
  if (!current.trim()) return submitted;
  return `${submitted}\n\n${current}`;
}

export function mergeRestoredSubmissionDraft(
  submittedText: string,
  submittedImages: ChatDraftImage[] | undefined,
  currentText: string,
  currentImages: ChatDraftImage[],
  submittedQuotes?: QuoteContextItem[],
  currentQuotes?: QuoteContextItem[],
): ChatDraft {
  // Keep every valid image in the recovery draft. The composer may only display
  // its configured attachment limit, but recovery must not silently discard a
  // submitted image while composing an unconfirmed or rejected operation.
  const images = [...(submittedImages ?? []), ...currentImages]
    .filter(isBase64ImageWithinLimits)
    .map(({ data, mimeType }) => ({ data, mimeType }));

  const existingQuotes = currentQuotes ?? [];
  const restoredQuotes = submittedQuotes ?? [];
  const mergedQuotesMap = new Map<string, QuoteContextItem>();
  for (const q of existingQuotes) {
    if (q && typeof q.text === "string" && q.text.trim()) {
      mergedQuotesMap.set(q.id || q.text, q);
    }
  }
  for (const q of restoredQuotes) {
    if (q && typeof q.text === "string" && q.text.trim()) {
      mergedQuotesMap.set(q.id || q.text, q);
    }
  }
  const quotes = Array.from(mergedQuotesMap.values());

  return {
    value: mergeRestoredSubmissionText(submittedText, currentText),
    images,
    ...(quotes.length > 0 ? { quotes } : {}),
  };
}

export function restoreDraftSubmission(
  key: DraftKey,
  text: string,
  images?: ChatDraftImage[],
  quotes?: QuoteContextItem[],
  intentId?: string,
): ChatDraft | null {
  const stored = getDraft(key);
  if (intentId) {
    return stored && samePromptDraft(stored, { value: text, images: images ?? [], quotes, intentId }) ? stored : null;
  }
  const current = stored ?? { value: "", images: [] };
  const restored = mergeRestoredSubmissionDraft(
    text,
    images,
    current.value,
    current.images,
    quotes,
    current.quotes,
  );
  setDraft(key, restored);
  return restored;
}

export function rekeyDraft(
  previousKey: DraftKey,
  nextKey: DraftKey,
  currentDraft?: ChatDraft,
): ChatDraft | null {
  if (sameDraftKey(previousKey, nextKey)) return currentDraft ? cloneDraft(currentDraft) : getDraft(nextKey);

  const storedPrevious = getDraft(previousKey);
  const previous = currentDraft && !isEmptyDraft(currentDraft)
    ? cloneDraft(currentDraft)
    : (storedPrevious ?? (currentDraft ? cloneDraft(currentDraft) : null));
  const next = getDraft(nextKey);
  if (!previous) return next;

  const merged = next
    ? mergeRestoredSubmissionDraft(next.value, next.images, previous.value, previous.images, next.quotes, previous.quotes)
    : previous;
  const operations = [...new Set([...(next?.recalledQueueOperations ?? []), ...(storedPrevious?.recalledQueueOperations ?? []), ...(previous.recalledQueueOperations ?? [])])];
  if (operations.length) merged.recalledQueueOperations = operations;
  if (previous.pendingSubmission ?? next?.pendingSubmission) merged.pendingSubmission = previous.pendingSubmission ?? next?.pendingSubmission;
  if (previous.intentId ?? next?.intentId) merged.intentId = previous.intentId ?? next?.intentId;
  const preference = previous.autoCompactionEnabled ?? next?.autoCompactionEnabled;
  if (typeof preference === "boolean") merged.autoCompactionEnabled = preference;
  if (setDraft(nextKey, merged)) clearDraft(previousKey);
  return cloneDraft(merged);
}
