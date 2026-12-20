import { draftKeyIdentity, type ChatDraft, type DraftKey } from "./draft-store";
import { isBase64ImageWithinLimits } from "./image-attachments";

/** One user submission, committed before either session creation or prompt dispatch. */
export interface PendingPrompt {
  id: string;
  intentKey?: string;
  peer: string | null;
  sessionId?: string;
  expectedLeafId?: string | null;
  create?: Record<string, unknown>;
  command: Record<string, unknown>;
  draftKey?: DraftKey;
  draft?: Omit<ChatDraft, "images">;
  handled?: boolean;
  subprojectId?: string;
  subprojectAssigned?: boolean;
  phase: "saved" | "creating" | "sending" | "unknown" | "rejected" | "admitted";
  cancelRequested?: boolean;
  error?: string;
  createdAt: number;
}

export type PendingPromptSummary = Pick<PendingPrompt, "id" | "peer" | "sessionId" | "draftKey" | "phase" | "error" | "cancelRequested" | "subprojectId" | "subprojectAssigned"> & {
  draftIntentId?: string;
  preview: string;
};

function summarize(prompt: PendingPrompt): PendingPromptSummary {
  return { id: prompt.id, peer: prompt.peer, phase: prompt.phase,
    ...(prompt.sessionId ? { sessionId: prompt.sessionId } : {}), ...(prompt.draftKey ? { draftKey: prompt.draftKey } : {}),
    ...(prompt.draft?.intentId ? { draftIntentId: prompt.draft.intentId } : {}),
    ...(prompt.subprojectId ? { subprojectId: prompt.subprojectId } : {}),
    ...(prompt.subprojectAssigned ? { subprojectAssigned: true } : {}), ...(prompt.cancelRequested ? { cancelRequested: true } : {}),
    ...(prompt.error ? { error: prompt.error } : {}),
    preview: typeof prompt.command.message === "string" ? prompt.command.message.slice(0, 120) : "" };
}

function hasDraftContent(draft: ChatDraft | null | undefined): boolean {
  return Boolean(draft && (draft.value || draft.images.length || draft.quotes?.length || draft.pendingSubmission));
}

export interface PendingPromptDraftMatchOptions {
  /** Explicit recovery may open an unowned entry only in an empty composer. */
  allowEmptyCurrentDraft?: boolean;
}

export function pendingPromptMatchesDraft(
  prompt: Pick<PendingPrompt, "draftKey" | "draft"> | Pick<PendingPromptSummary, "draftKey" | "draftIntentId">,
  currentDraftKey: DraftKey | null | undefined,
  currentDraft: ChatDraft | null | undefined,
  options: PendingPromptDraftMatchOptions = {},
): boolean {
  if (prompt.draftKey && (!currentDraftKey || draftKeyIdentity(prompt.draftKey) !== draftKeyIdentity(currentDraftKey))) return false;
  if (options.allowEmptyCurrentDraft && !hasDraftContent(currentDraft)) return true;
  const promptIntent = "draftIntentId" in prompt
    ? prompt.draftIntentId
    : (prompt as Pick<PendingPrompt, "draftKey" | "draft">).draft?.intentId;
  // A stable workspace key locates a draft but does not own a submission.
  // Automatic recovery therefore requires the exact current intent; entries
  // without one are legacy data and stay manual-only.
  return Boolean(promptIntent && currentDraft?.intentId && promptIntent === currentDraft.intentId);
}

const DATABASE = "pi-web-prompt-outbox";
const STORE = "submissions";
const SUMMARIES = "summaries";

function openOutbox(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") return reject(new Error("IndexedDB is unavailable"));
    let blocked = false;
    const request = indexedDB.open(DATABASE, 4);
    request.onupgradeneeded = () => {
      const upgrade = request.transaction;
      if (!upgrade) throw new Error("Prompt outbox upgrade is unavailable");
      const store = request.result.objectStoreNames.contains(STORE)
        ? upgrade.objectStore(STORE)
        : request.result.createObjectStore(STORE, { keyPath: "id" });
      if (!store.indexNames.contains("intent")) store.createIndex("intent", "intentKey", { unique: true });
      const summaries = request.result.objectStoreNames.contains(SUMMARIES)
        ? upgrade.objectStore(SUMMARIES)
        : request.result.createObjectStore(SUMMARIES, { keyPath: "id" });
      const cursor = store.openCursor();
      cursor.onsuccess = () => {
        const current = cursor.result;
        if (current) { summaries.put(summarize(current.value as PendingPrompt)); current.continue(); }
      };
    };
    request.onsuccess = () => { if (blocked) request.result.close(); else resolve(request.result); };
    request.onerror = () => reject(request.error ?? new Error("Prompt outbox could not be opened"));
    request.onblocked = () => { blocked = true; reject(new Error("Prompt outbox is blocked by another page")); };
  });
}

async function transaction<T>(mode: IDBTransactionMode, perform: (store: IDBObjectStore, setResult: (value: T) => void, fail: (error: Error) => void, summaries: IDBObjectStore) => void): Promise<T> {
  const db = await openOutbox();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction([STORE, SUMMARIES], mode);
      let result = undefined as T;
      let failure: Error | undefined;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(failure ?? tx.error ?? new Error("Prompt outbox transaction was aborted"));
      tx.onerror = () => reject(failure ?? tx.error ?? new Error("Prompt outbox transaction failed"));
      try { perform(tx.objectStore(STORE), (value) => { result = value; }, (error) => { failure = error; tx.abort(); }, tx.objectStore(SUMMARIES)); }
      catch (error) { tx.abort(); reject(error); }
    });
  } finally {
    db.close();
  }
}

export function pendingPromptDraft(prompt: PendingPrompt): ChatDraft | undefined {
  if (!prompt.draft) return undefined;
  if (prompt.command.images !== undefined && !Array.isArray(prompt.command.images)) throw new Error("The saved image attachments are invalid");
  const images = Array.isArray(prompt.command.images) ? prompt.command.images.map((image) => {
    if (!isBase64ImageWithinLimits(image)) throw new Error("The saved image attachments are invalid");
    return { data: image.data, mimeType: image.mimeType };
  }) : [];
  return { ...prompt.draft, images };
}

export async function promptIntentKey(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function savePendingPrompt(prompt: PendingPrompt): Promise<void> {
  return transaction("readwrite", (store, _done, _fail, summaries) => { store.add(prompt); summaries.add(summarize(prompt)); });
}

export function reservePendingPrompt(prompt: PendingPrompt): Promise<PendingPrompt> {
  const intentKey = prompt.intentKey;
  if (!intentKey) return Promise.reject(new Error("Prompt intent identity is required"));
  return transaction("readwrite", (store, done, fail, summaries) => {
    const request = store.index("intent").get(intentKey);
    request.onsuccess = () => {
      const existing = request.result as PendingPrompt | undefined;
      if (!existing) { store.add(prompt); summaries.add(summarize(prompt)); done(prompt); return; }
      const identity = (value: PendingPrompt) => {
        const { clientMessageId: _clientMessageId, ...command } = value.command;
        return JSON.stringify([value.peer, value.draft?.intentId, command]);
      };
      const targetConflict = prompt.sessionId && prompt.sessionId !== existing.sessionId;
      const creationConflict = !existing.sessionId && !prompt.sessionId && JSON.stringify(existing.create) !== JSON.stringify(prompt.create);
      const subprojectConflict = existing.subprojectId && prompt.subprojectId && existing.subprojectId !== prompt.subprojectId;
      if (identity(existing) !== identity(prompt) || targetConflict || creationConflict || subprojectConflict) {
        fail(new Error("Prompt intent identity conflicts with a different submission")); return;
      }
      if (existing.phase === "rejected") {
        store.delete(existing.id); summaries.delete(existing.id);
        store.add(prompt); summaries.add(summarize(prompt)); done(prompt);
        return;
      }
      done(existing);
    };
  });
}

export function readPendingPrompt(id: string): Promise<PendingPrompt | undefined> {
  return transaction("readonly", (store, done) => {
    const request = store.get(id);
    request.onsuccess = () => done(request.result as PendingPrompt | undefined);
  });
}

export function listPendingPromptSummaries(): Promise<PendingPromptSummary[]> {
  return transaction("readonly", (_store, done, _fail, summaries) => {
    const request = summaries.getAll();
    request.onsuccess = () => done(request.result as PendingPromptSummary[]);
  });
}

/** Update within one IDB transaction so a concurrent recovery cannot overwrite another phase. */
export function updatePendingPrompt(id: string, update: (prompt: PendingPrompt) => PendingPrompt): Promise<boolean> {
  return transaction("readwrite", (store, done, _fail, summaries) => {
    const request = store.get(id);
    request.onsuccess = () => {
      if (!request.result) { done(false); return; }
      const next = update(request.result as PendingPrompt);
      store.put(next);
      summaries.put(summarize(next));
      done(true);
    };
  });
}

export function removePendingPrompt(id: string): Promise<void> {
  return transaction("readwrite", (store, _done, _fail, summaries) => { store.delete(id); summaries.delete(id); });
}

/** Remove a terminal rejection without deleting a newer admitted/reconciled attempt. */
export function removeRejectedPendingPrompt(id: string): Promise<boolean> {
  return transaction("readwrite", (store, done, _fail, summaries) => {
    const request = store.get(id);
    request.onsuccess = () => {
      const prompt = request.result as PendingPrompt | undefined;
      if (!prompt || prompt.phase !== "rejected") { done(false); return; }
      store.delete(id);
      summaries.delete(id);
      done(true);
    };
  });
}
