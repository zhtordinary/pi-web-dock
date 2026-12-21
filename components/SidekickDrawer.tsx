"use client";

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Bot, Brain, Check, ChevronDown, GitBranch, GitFork, Maximize2, MessageSquare, Minimize2, Paperclip, Plus, Send, Sparkles, Trash2, X, Zap } from "lucide-react";
import { ImagePreview, RetryableImage } from "./ImagePreview";
import { imageSource } from "./MessageView";
import { MarkdownBody } from "./MarkdownBody";
import { SelectorRow } from "./SelectorRow";
import { ChatResponseSpeedMenu } from "./ChatResponseSpeed";
import { allowsResponseSpeed, fastModeStatusForCapabilities, parseFastModeSelection, type FastModeSelection, type FastModeStatus, type ResponseSpeed, type ResponseSpeedCapabilities } from "@/lib/fast-mode";
import { copyText } from "@/lib/clipboard";
import {
  compressImageFile,
  isBase64ImageWithinLimits,
  MAX_ATTACHED_IMAGE_BYTES,
  MAX_ATTACHED_IMAGES,
  isSupportedImageMime,
  type Base64ImageAttachment,
} from "@/lib/image-attachments";
import { EMBEDDED_SIDEKICK_DISMISS_EVENT, notifyEmbeddedModalState } from "@/lib/embedded-modal";
import {
  getExtensionDialogInputCompositionEndAtOnBlur,
  handleExtensionDialogInputKeyDown,
} from "@/lib/extension-dialog-keyboard";
import { useHiddenModelProviders } from "@/hooks/useHiddenModelProviders";
import { useI18n } from "@/hooks/useI18n";
import {
  useAgentSession,
  type AttachedImage,
  type SessionForkResult,
  type ThinkingLevelOption,
} from "@/hooks/useAgentSession";
import type { ChatInputHandle } from "./ChatInput";
import { useStreamingSelector, selectIsStreaming, selectStreamingMessage } from "@/hooks/useStreamingSelector";
import { turnCacheHitRate } from "@/lib/turn-resources";
import { isSyntheticAgyBridgeUsage } from "@/lib/turn-usage";
import { imageModelInputFailureForSelection, imageModelMaxImagesForSelection, type ImageModelInputFailure } from "@/lib/model-image-limits";
import { formatMessageTime } from "@/lib/i18n/format";
import { clearDraft as clearStoredSessionDraft, getDraft as getStoredSessionDraft, sessionDraftKey, setDraft as setStoredSessionDraft } from "@/lib/draft-store";
import type { AgentMessage, AssistantMessage, SessionInfo, UserMessage } from "@/lib/types";

export const SIDEKICK_RIGHT_PANEL_TARGET_ID = "reader-right-panel-sidekick";
export const SIDEKICK_TOPBAR_PORTAL_ID = "reader-session-topbar-sidekick";

const SIDEKICK_WIDTH = 410;
// The proxy accepts 128 MiB JSON bodies. Keep the server's 10 MiB/image limit
// and reject requests whose serialized image payload crosses this boundary.
const SIDE_PROXY_BODY_LIMIT_BYTES = 128 * 1024 * 1024;

type Translate = ReturnType<typeof useI18n>["t"];
type ModelOption = { id: string; name: string; provider: string; input?: string[]; inputLimits?: unknown; responseSpeedDefault?: ResponseSpeed } & ResponseSpeedCapabilities;
type SidekickDisplayImage = { previewUrl: string };
type SidekickImage = Base64ImageAttachment & SidekickDisplayImage;
type SideSessionInfo = SessionInfo & {
  sideFirstEntryId?: string | null;
  sideMessageCount?: number;
};

type SideThread = {
  id: string;
  label: string;
  sessionId: string | null;
  info: SideSessionInfo | null;
  draft: string;
  images: SidekickImage[];
  count: number;
  storageUnavailable?: boolean;
  operationKey?: string;
  operationFingerprint?: string;
  draftRevision?: string;
  safeToRetry?: boolean;
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
  fastMode?: FastModeSelection;
  imageStoreKey?: string;
  composerError?: string;
  pendingQuestion?: string;
  pendingQuestionTimestamp?: number;
  pendingImages?: SidekickImage[];
};

type SavedSideDraft = {
  draft: string;
  images: Array<{ data: string; mimeType: string }>;
  error?: string;
  operationKey?: string;
  operationFingerprint?: string;
  draftRevision?: string;
  safeToRetry?: boolean;
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
  fastMode?: FastModeSelection;
  imageStoreKey?: string;
};

type SavedSideDraftStore = { schemaVersion: 1 | 2; drafts: Record<string, SavedSideDraft> };
type StoredSideDraft = { threadId: string; draft: SavedSideDraft; storageUnavailable?: boolean };
type SideDraftWriteStatus = "committed" | "conflict" | "storage-error";
type SideDraftClearStatus = "matched-cleared" | "absent" | "conflict" | "storage-error";
type QueuedSideDraftResult = { ok: boolean; draftRevision: string | null; operationKey?: string; status?: SideDraftWriteStatus | SideDraftClearStatus };

const SIDE_DRAFT_DB_NAME = "pi-web-side-drafts";
const SIDE_DRAFT_DB_VERSION = 1;
const SIDE_DRAFT_DB_STORE = "attachments";
const SIDE_DRAFT_LOCK_PREFIX = "pi-web:side-drafts-lock:";
const sideDraftWriteQueues = new WeakMap<object, Map<string, Promise<unknown>>>();

type Props = {
  sessionId: string;
  open: boolean;
  /** Kept for the branch-aware caller; ordinary Side sessions are keyed by session id. */
  historyRevision?: number;
  onClose: () => void;
  onQuoteToComposer?: (text: string) => boolean | undefined;
  mainBusy?: boolean;
  activeBranchId?: string;
  activeParentId?: string | null;
  remotePeer?: string | null;
  onSessionForked?: (result: SessionForkResult) => void;
  onCountChange?: (count: number) => void;
  placement?: "sidebar" | "right-panel";
  rightPanelTargetId?: string;
  modelList?: ModelOption[];
  modelNames?: Record<string, string>;
  defaultModel?: { provider: string; modelId: string } | null;
  modelThinkingLevels?: Record<string, string[]>;
  modelThinkingLevelMaps?: Record<string, Record<string, string | null>>;
  defaultThinkingLevel?: string | null;
  defaultFastMode?: FastModeStatus;
};

function sidekickImageFailureBody(failure: ImageModelInputFailure, t: Translate, selection = false): string {
  return failure.kind === "unsupported"
    ? t(selection ? "chat.imageSelectionNotSupportedBody" : "chat.imageNotSupportedBody", { model: failure.model })
    : t(selection ? "chat.imageSelectionLimitBody" : "chat.imageLimitBody", { model: failure.model, max: failure.maxImages, count: failure.count });
}

const sidekickActionButtonStyle: React.CSSProperties = {
  background: "var(--sidekick-action-background, transparent)",
  border: "none",
  color: "var(--text-muted)",
  cursor: "pointer",
  fontSize: 11,
  lineHeight: "14px",
  padding: "2px 5px",
  borderRadius: 3,
  display: "inline-flex",
  alignItems: "center",
};

function sideSessionListUrl(sessionId: string, remotePeer?: string | null): string {
  const encoded = encodeURIComponent(sessionId);
  return remotePeer
    ? `/api/remote/sessions/${encoded}/side?peer=${encodeURIComponent(remotePeer)}`
    : `/api/sessions/${encoded}/side`;
}

function sideSessionUrl(sessionId: string, remotePeer?: string | null): string {
  const encoded = encodeURIComponent(sessionId);
  return remotePeer
    ? `/api/remote/sessions/${encoded}?peer=${encodeURIComponent(remotePeer)}`
    : `/api/sessions/${encoded}`;
}

function sideSessionCreateUrl(sessionId: string, remotePeer?: string | null): string {
  const encoded = encodeURIComponent(sessionId);
  return remotePeer
    ? `/api/remote/sessions/${encoded}/side?peer=${encodeURIComponent(remotePeer)}`
    : `/api/sessions/${encoded}/side`;
}

function sideSessionDeleteUrl(sessionId: string, remotePeer?: string | null): string {
  return sideSessionUrl(sessionId, remotePeer);
}

function sideSessionForkUrl(sessionId: string, remotePeer?: string | null): string {
  const encoded = encodeURIComponent(sessionId);
  return remotePeer
    ? `/api/remote/sessions/${encoded}/fork?peer=${encodeURIComponent(remotePeer)}`
    : `/api/sessions/${encoded}/fork`;
}

function sidekickPortalDocument(): Document | null {
  if (typeof document === "undefined") return null;
  if (typeof window === "undefined" || window.parent === window) return document;
  try {
    return window.parent.document.body ? window.parent.document : document;
  } catch {
    return document;
  }
}

function imageDataUrl(image: Base64ImageAttachment): string {
  return `data:${image.mimeType};base64,${image.data}`;
}

function messageText(message: UserMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

export function messageImages(message: UserMessage, remotePeer?: string | null, sessionId?: string): SidekickDisplayImage[] {
  if (typeof message.content === "string") return [];
  return message.content.flatMap((block) => {
    if (block.type !== "image") return [];
    // Live SDK events may use the flat { data, mimeType } image shape while
    // history projection uses { source }. Never dereference source blindly.
    const candidate = block as unknown as {
      source?: { type?: unknown; data?: unknown; media_type?: unknown; url?: unknown };
      data?: unknown;
      mimeType?: unknown;
    };
    if (candidate.source?.type === "base64") {
      if (typeof candidate.source.data !== "string" || typeof candidate.source.media_type !== "string") return [];
      if (!isBase64ImageWithinLimits({ data: candidate.source.data, mimeType: candidate.source.media_type })) return [];
    } else if (!candidate.source && !isBase64ImageWithinLimits(candidate)) {
      return [];
    }
    const previewUrl = imageSource(block, remotePeer ?? undefined, sessionId);
    return previewUrl ? [{ previewUrl }] : [];
  });
}

function sameSideImages(left: readonly Pick<SidekickImage, "data" | "mimeType">[], right: readonly Pick<SidekickImage, "data" | "mimeType">[]): boolean {
  return left.length === right.length && left.every((image, index) => {
    const other = right[index];
    return other?.mimeType === image.mimeType && other.data === image.data;
  });
}

function assistantText(messages: readonly AssistantMessage[]): string {
  return messages.flatMap((message) => message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)).join("\n\n");
}

function assistantThinking(messages: readonly AssistantMessage[]): string {
  return messages.flatMap((message) => message.content
    .filter((block) => block.type === "thinking")
    .map((block) => block.thinking)).filter(Boolean).join("\n\n");
}

function assistantToolNames(messages: readonly AssistantMessage[]): string[] {
  return messages.flatMap((message) => message.content
    .filter((block) => block.type === "toolCall")
    .map((block) => block.toolName));
}

function filterSidekickModelOptionsByProvider(
  options: { provider: string; modelId: string; name: string }[],
  hiddenProviders: ReadonlySet<string>,
  selectedModel?: { provider: string; modelId: string } | null,
): { provider: string; modelId: string; name: string }[] {
  return options.filter((option) => !hiddenProviders.has(option.provider)
    || (selectedModel?.provider === option.provider && selectedModel.modelId === option.modelId));
}

function filterSidekickModelOptions(
  options: { provider: string; modelId: string; name: string }[],
  query: string,
): { provider: string; modelId: string; name: string }[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return options;
  return options.filter((option) => `${option.name} ${option.modelId}`.toLocaleLowerCase().includes(normalizedQuery));
}

export function getSidekickThinkingLevels(
  activeModel: { provider: string; modelId: string } | null | undefined,
  modelThinkingLevels?: Record<string, string[]>,
): string[] {
  const levels = activeModel ? modelThinkingLevels?.[`${activeModel.provider}:${activeModel.modelId}`] : undefined;
  return levels ? ["auto", ...levels] : ["auto", "off", "low", "medium", "high"];
}

export function resolveSidekickThinkingLevel(
  current: string | null,
  available: readonly string[],
  preferred?: string | null,
): string {
  if (current && available.includes(current)) return current;
  if (preferred && available.includes(preferred)) return preferred;
  return [...available].reverse().find((level) => level !== "auto") ?? "auto";
}

function makeDraftThread(label: string): SideThread {
  return {
    id: `draft-${crypto.randomUUID()}`,
    label,
    sessionId: null,
    info: null,
    draft: "",
    images: [],
    count: 0,
  };
}

function appendSideQuote(current: string, text: string): string {
  return current ? `${current}\n\n${text}` : text;
}

function sideDraftStorageKey(sessionId: string, remotePeer?: string | null): string {
  const scope = remotePeer == null ? "local" : `remote:${encodeURIComponent(remotePeer)}`;
  return `pi-web:side-drafts:${encodeURIComponent(sessionId)}:${scope}`;
}

function fixedStringDigest(value: string): string {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ (code + index), 0x85ebca6b);
  }
  return `${(first >>> 0).toString(16).padStart(8, "0")}${(second >>> 0).toString(16).padStart(8, "0")}`;
}

function serializedBodyBytes(value: unknown): number {
  const json = JSON.stringify(value) ?? "";
  return typeof TextEncoder === "function" ? new TextEncoder().encode(json).byteLength : json.length;
}

function sideOperationFingerprint(body: Record<string, unknown>): string {
  const images = Array.isArray(body.images)
    ? body.images.map((image) => {
      const value = image as { type?: unknown; mimeType?: unknown; data?: unknown };
      const data = typeof value.data === "string" ? value.data : "";
      return {
        type: typeof value.type === "string" ? value.type : "image",
        mimeType: typeof value.mimeType === "string" ? value.mimeType : "",
        bytes: data.length,
        dataDigest: fixedStringDigest(data),
      };
    })
    : undefined;
  return JSON.stringify({ ...body, ...(images ? { images } : {}) });
}

function sideDraftRevision(draft: SavedSideDraft): string {
  return fixedStringDigest(JSON.stringify({
    draft: draft.draft,
    images: draft.images.map(({ data, mimeType }) => ({ data, mimeType })),
    error: draft.error ?? null,
    operationKey: draft.operationKey ?? null,
    operationFingerprint: draft.operationFingerprint ?? null,
    provider: draft.provider ?? null,
    modelId: draft.modelId ?? null,
    thinkingLevel: draft.thinkingLevel ?? null,
    ...(draft.fastMode ? { fastMode: draft.fastMode } : {}),
  }));
}

function sideDraftContentRevision(draft: SavedSideDraft): string {
  // The operation fingerprint carries image identity; the durable metadata may hold those bytes behind imageStoreKey.
  return fixedStringDigest(JSON.stringify({
    draft: draft.draft,
    operationFingerprint: draft.operationFingerprint ?? null,
    provider: draft.provider ?? null,
    modelId: draft.modelId ?? null,
    thinkingLevel: draft.thinkingLevel ?? null,
    ...(draft.fastMode ? { fastMode: draft.fastMode } : {}),
  }));
}

function withSideDraftRevision(draft: SavedSideDraft): SavedSideDraft {
  return { ...draft, draftRevision: sideDraftRevision(draft) };
}

function persistedSideDraftRevision(draft: SavedSideDraft): string | null {
  return !draft.draft.trim() && !draft.images.length && !draft.operationKey ? null : sideDraftRevision(draft);
}

function storedSideImages(value: unknown): SidekickImage[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((image) => {
    if (!image || typeof image !== "object") return [];
    const data = (image as { data?: unknown }).data;
    const mimeType = (image as { mimeType?: unknown }).mimeType;
    if (typeof data !== "string" || typeof mimeType !== "string") return [];
    const candidate = { data, mimeType };
    return isBase64ImageWithinLimits(candidate) ? [{ ...candidate, previewUrl: imageDataUrl(candidate) }] : [];
  });
}

function sideDraftImageKey(storageKey: string, threadId: string, version = crypto.randomUUID()): string {
  return `${storageKey}:${encodeURIComponent(threadId)}:${version}`;
}

function hasIndexedDb(ownerWindow: Window): boolean {
  return typeof ownerWindow.indexedDB !== "undefined";
}

function openSideDraftDb(ownerWindow: Window): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!hasIndexedDb(ownerWindow)) {
      reject(new Error("IndexedDB is unavailable"));
      return;
    }
    const request = ownerWindow.indexedDB.open(SIDE_DRAFT_DB_NAME, SIDE_DRAFT_DB_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(SIDE_DRAFT_DB_STORE)) request.result.createObjectStore(SIDE_DRAFT_DB_STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB could not be opened"));
  });
}

async function readSideDraftImages(key: string, ownerWindow: Window): Promise<Array<{ data: string; mimeType: string }> | null> {
  try {
    const db = await openSideDraftDb(ownerWindow);
    return await new Promise((resolve) => {
      let settled = false;
      const finish = (value: Array<{ data: string; mimeType: string }> | null) => {
        if (settled) return;
        settled = true;
        db.close();
        resolve(value);
      };
      const request = db.transaction(SIDE_DRAFT_DB_STORE, "readonly").objectStore(SIDE_DRAFT_DB_STORE).get(key);
      request.onsuccess = () => {
        if (request.result === undefined || !Array.isArray(request.result)) { finish(null); return; }
        const images = storedSideImages(request.result);
        finish(images.length ? images.map(({ data, mimeType }) => ({ data, mimeType })) : null);
      };
      request.onerror = () => finish(null);
    });
  } catch {
    return null;
  }
}

async function writeSideDraftImages(ownerWindow: Window, key: string, images: Array<{ data: string; mimeType: string }>): Promise<boolean> {
  try {
    const db = await openSideDraftDb(ownerWindow);
    return await new Promise((resolve) => {
      let settled = false;
      const finish = (value: boolean) => {
        if (settled) return;
        settled = true;
        db.close();
        resolve(value);
      };
      const transaction = db.transaction(SIDE_DRAFT_DB_STORE, "readwrite");
      transaction.oncomplete = () => finish(true);
      transaction.onerror = () => finish(false);
      transaction.onabort = () => finish(false);
      transaction.objectStore(SIDE_DRAFT_DB_STORE).put(images, key);
    });
  } catch {
    return false;
  }
}

async function deleteSideDraftImages(ownerWindow: Window, key: string): Promise<boolean> {
  try {
    const db = await openSideDraftDb(ownerWindow);
    return await new Promise((resolve) => {
      let settled = false;
      const finish = (value: boolean) => {
        if (settled) return;
        settled = true;
        db.close();
        resolve(value);
      };
      const transaction = db.transaction(SIDE_DRAFT_DB_STORE, "readwrite");
      transaction.oncomplete = () => finish(true);
      transaction.onerror = () => finish(false);
      transaction.onabort = () => finish(false);
      transaction.objectStore(SIDE_DRAFT_DB_STORE).delete(key);
    });
  } catch {
    // An orphaned attachment is harmless without its localStorage identity.
    return false;
  }
}

type StoredSideDraftRead = { entries: StoredSideDraft[]; storageUnavailable: boolean };

async function withSideDraftStoreLock<T>(ownerWindow: Window, key: string, operation: () => Promise<T>): Promise<T | null> {
  // Keep the origin lock through IDB and metadata commit; unmount leaves this durable attempt running, while document termination releases the lock. Unsupported or failed lock requests never write.
  const locks = ownerWindow.navigator?.locks;
  if (!locks || typeof locks.request !== "function") return null;
  try {
    return await locks.request(`${SIDE_DRAFT_LOCK_PREFIX}${key}`, { mode: "exclusive" }, async (lock) => {
      if (!lock) return null;
      return operation();
    });
  } catch {
    return null;
  }
}

function enqueueSideDraftOperation<T>(ownerWindow: Window, key: string, operation: () => Promise<T>): Promise<T> {
  const queues = sideDraftWriteQueues.get(ownerWindow) ?? new Map<string, Promise<unknown>>();
  sideDraftWriteQueues.set(ownerWindow, queues);
  const previous = queues.get(key);
  const next = (previous ? previous.catch(() => undefined) : Promise.resolve(undefined)).then(operation);
  queues.set(key, next);
  next.then(() => {
    if (queues.get(key) === next) queues.delete(key);
  }, () => {
    if (queues.get(key) === next) queues.delete(key);
  });
  return next;
}

function readStoredSideDraftStore(sessionId: string, remotePeer?: string | null, ownerWindow: Window | null = typeof window === "undefined" ? null : window): StoredSideDraftRead {
  if (!ownerWindow) return { entries: [], storageUnavailable: false };
  try {
    const storage = ownerWindow.localStorage;
    if (!storage) return { entries: [], storageUnavailable: true };
    const raw = storage.getItem(sideDraftStorageKey(sessionId, remotePeer));
    if (!raw) return { entries: [], storageUnavailable: false };
    const parsed = JSON.parse(raw) as Partial<SavedSideDraftStore>;
    if ((parsed.schemaVersion !== 1 && parsed.schemaVersion !== 2) || !parsed.drafts || typeof parsed.drafts !== "object") {
      return { entries: [], storageUnavailable: true };
    }
    const entries = Object.entries(parsed.drafts).flatMap(([threadId, value]) => {
      if (!value || typeof value !== "object") return [];
      const draft = value as Partial<SavedSideDraft>;
      const images = storedSideImages(draft.images);
      const fastMode = parseFastModeSelection(draft.fastMode);
      const imageStoreKey = typeof draft.imageStoreKey === "string" ? draft.imageStoreKey : undefined;
      if (typeof draft.draft !== "string" || (!draft.draft.trim() && !images.length && typeof draft.operationKey !== "string" && !imageStoreKey)) return [];
      const storedDraft: SavedSideDraft = {
        draft: draft.draft,
        images: images.map(({ data, mimeType }) => ({ data, mimeType })),
        ...(typeof draft.error === "string" ? { error: draft.error } : {}),
        ...(typeof draft.operationKey === "string" ? { operationKey: draft.operationKey } : {}),
        ...(typeof draft.operationFingerprint === "string" ? { operationFingerprint: draft.operationFingerprint } : {}),
        ...(typeof draft.safeToRetry === "boolean" ? { safeToRetry: draft.safeToRetry } : {}),
        ...(typeof draft.provider === "string" ? { provider: draft.provider } : {}),
        ...(typeof draft.modelId === "string" ? { modelId: draft.modelId } : {}),
        ...(typeof draft.thinkingLevel === "string" ? { thinkingLevel: draft.thinkingLevel } : {}),
        ...(fastMode ? { fastMode } : {}),
        ...(imageStoreKey ? { imageStoreKey } : {}),
      };
      return [{ threadId, draft: {
        ...storedDraft,
        draftRevision: typeof draft.draftRevision === "string" ? draft.draftRevision : sideDraftRevision(storedDraft),
      } }];
    });
    return { entries, storageUnavailable: false };
  } catch {
    // A blocked getter/read is not an empty store. Callers must fail closed.
    return { entries: [], storageUnavailable: true };
  }
}

function readStoredSideDrafts(sessionId: string, remotePeer?: string | null): StoredSideDraft[] {
  return readStoredSideDraftStore(sessionId, remotePeer).entries;
}

async function hydrateStoredSideDrafts(sessionId: string, remotePeer?: string | null): Promise<StoredSideDraftRead> {
  const ownerWindow = typeof window === "undefined" ? null : window;
  const saved = readStoredSideDraftStore(sessionId, remotePeer, ownerWindow);
  if (saved.storageUnavailable || !ownerWindow) return saved;
  const entries = await Promise.all(saved.entries.map(async (entry) => {
    if (!entry.draft.imageStoreKey) return entry;
    const images = await readSideDraftImages(entry.draft.imageStoreKey, ownerWindow);
    if (!images) return { ...entry, storageUnavailable: true };
    return { ...entry, draft: { ...entry.draft, images } };
  }));
  return { entries, storageUnavailable: false };
}

type SideDraftWriteOptions = { expectedOperationKey?: string; expectedOperationFingerprint?: string; expectedDraftRevision?: string | null; preserveImageStoreKey?: boolean };
type SideDraftOperationReservation = { operationKey: string; draftRevision: string };

async function writeStoredSideDraftLocked(
  sessionId: string,
  remotePeer: string | null | undefined,
  threadId: string,
  draft: SavedSideDraft,
  options: SideDraftWriteOptions,
  ownerWindow: Window,
  key: string,
): Promise<SideDraftWriteStatus> {
  const preparedDraft = withSideDraftRevision(draft);
  const createdKeys = new Set<string>();
  const discardCreated = async () => {
    for (const createdKey of createdKeys) await deleteSideDraftImages(ownerWindow, createdKey);
  };
  try {
    let storage: Storage;
    try {
      storage = ownerWindow.localStorage;
    } catch {
      return "storage-error";
    }
    if (!storage) return "storage-error";
    const snapshot = readStoredSideDraftStore(sessionId, remotePeer, ownerWindow);
    if (snapshot.storageUnavailable) return "storage-error";
    const existing = snapshot.entries.find((entry) => entry.threadId === threadId);
    const matchesExpected = (entry: StoredSideDraft | undefined) => (options.expectedOperationKey === undefined
      || entry?.draft.operationKey === options.expectedOperationKey)
      && (options.expectedOperationFingerprint === undefined
        || entry?.draft.operationFingerprint === options.expectedOperationFingerprint)
      && (options.expectedDraftRevision === undefined
        ? true
        : options.expectedDraftRevision === null
          ? entry === undefined
          : entry?.draft.draftRevision === options.expectedDraftRevision);
    if (!matchesExpected(existing)) return "conflict";
    const empty = !preparedDraft.draft.trim() && !preparedDraft.images.length && !preparedDraft.operationKey;
    if (!empty && existing?.draft.operationKey && !preparedDraft.operationKey && preparedDraft.safeToRetry !== true && options.expectedOperationKey === undefined) return "conflict";
    const oldImageKeys = new Set<string>();
    if (existing?.draft.imageStoreKey) oldImageKeys.add(existing.draft.imageStoreKey);
    const drafts: Record<string, SavedSideDraft> = {};
    for (const { threadId: id, draft: value } of snapshot.entries) {
      if (id === threadId) continue;
      let nextValue = value;
      if (value.images.length && !value.imageStoreKey) {
        const migratedKey = sideDraftImageKey(key, id);
        if (await writeSideDraftImages(ownerWindow, migratedKey, value.images)) {
          createdKeys.add(migratedKey);
          nextValue = { ...value, images: [], imageStoreKey: migratedKey };
        }
      }
      drafts[id] = nextValue;
    }
    if (empty) {
      delete drafts[threadId];
    } else if (preparedDraft.images.length) {
      let imageKey: string | undefined;
      if (options.preserveImageStoreKey && existing?.draft.imageStoreKey) {
        const storedImages = await readSideDraftImages(existing.draft.imageStoreKey, ownerWindow);
        const unchanged = Boolean(storedImages && storedImages.length === preparedDraft.images.length
          && storedImages.every((image, index) => image.data === preparedDraft.images[index]?.data && image.mimeType === preparedDraft.images[index]?.mimeType));
        if (unchanged) imageKey = existing.draft.imageStoreKey;
      }
      if (!imageKey) {
        const nextImageKey = sideDraftImageKey(key, threadId);
        if (await writeSideDraftImages(ownerWindow, nextImageKey, preparedDraft.images)) {
          createdKeys.add(nextImageKey);
          imageKey = nextImageKey;
        }
      }
      if (imageKey) {
        drafts[threadId] = { ...preparedDraft, images: [], imageStoreKey: imageKey };
      } else {
        // The inline fallback is safe only if the metadata commit succeeds.
        drafts[threadId] = { ...preparedDraft, imageStoreKey: undefined };
      }
    } else {
      // Removing images commits the pointer removal before deleting its old value.
      drafts[threadId] = { ...preparedDraft, images: [], imageStoreKey: undefined };
    }
    const latest = readStoredSideDraftStore(sessionId, remotePeer, ownerWindow);
    const latestEntry = latest.entries.find((entry) => entry.threadId === threadId);
    if (latest.storageUnavailable) {
      await discardCreated();
      return "storage-error";
    }
    if (!matchesExpected(latestEntry)) {
      await discardCreated();
      return "conflict";
    }
    const serialized = JSON.stringify({ schemaVersion: 2, drafts } satisfies SavedSideDraftStore);
    try {
      if (Object.keys(drafts).length === 0) storage.removeItem(key);
      else storage.setItem(key, serialized);
    } catch {
      await discardCreated();
      return "storage-error";
    }
    const retainedImageKeys = new Set(Object.values(drafts).flatMap((value) => value.imageStoreKey ? [value.imageStoreKey] : []));
    for (const oldImageKey of oldImageKeys) {
      if (!retainedImageKeys.has(oldImageKey)) await deleteSideDraftImages(ownerWindow, oldImageKey);
    }
    return "committed";
  } catch {
    await discardCreated();
    return "storage-error";
  }
}

export async function writeStoredSideDraft(
  sessionId: string,
  remotePeer: string | null | undefined,
  threadId: string,
  draft: SavedSideDraft,
  options: SideDraftWriteOptions = {},
): Promise<boolean> {
  if (typeof window === "undefined") return false;
  const key = sideDraftStorageKey(sessionId, remotePeer);
  const queueOwner = window;
  return enqueueSideDraftOperation(queueOwner, key, async () => {
    const committed = await withSideDraftStoreLock(queueOwner, key, () => writeStoredSideDraftLocked(
      sessionId,
      remotePeer,
      threadId,
      draft,
      options,
      queueOwner,
      key,
    ));
    return committed === "committed";
  });
}

export async function reserveStoredSideDraftOperation(
  sessionId: string,
  remotePeer: string | null | undefined,
  threadId: string,
  draft: SavedSideDraft,
  candidateOperationKey: string,
  options: SideDraftWriteOptions & { forceNew?: boolean } = {},
): Promise<SideDraftOperationReservation | null> {
  if (typeof window === "undefined") return null;
  const key = sideDraftStorageKey(sessionId, remotePeer);
  const queueOwner = window;
  return enqueueSideDraftOperation(queueOwner, key, async () => {
    const result = await withSideDraftStoreLock(queueOwner, key, async () => {
      let storage: Storage;
      try {
        storage = queueOwner.localStorage;
      } catch {
        return null;
      }
      if (!storage) return null;
      const snapshot = readStoredSideDraftStore(sessionId, remotePeer, queueOwner);
      if (snapshot.storageUnavailable) return null;
      const existing = snapshot.entries.find((entry) => entry.threadId === threadId);
      const requested = withSideDraftRevision({ ...draft, operationKey: candidateOperationKey });
      const sameContent = Boolean(existing
        && existing.draft.operationKey
        && existing.draft.operationFingerprint === requested.operationFingerprint
        && sideDraftContentRevision(existing.draft) === sideDraftContentRevision(requested));
      if (!options.forceNew && existing?.draft.operationKey) {
        return sameContent
          ? { operationKey: existing.draft.operationKey, draftRevision: existing.draft.draftRevision ?? sideDraftRevision(existing.draft) }
          : null;
      }
      if (options.forceNew && options.expectedDraftRevision === undefined) return null;
      const committed = await writeStoredSideDraftLocked(
        sessionId,
        remotePeer,
        threadId,
        requested,
        options,
        queueOwner,
        key,
      );
      return committed === "committed" ? { operationKey: candidateOperationKey, draftRevision: sideDraftRevision(requested) } : null;
    });
    return result ?? null;
  });
}

async function clearStoredSideDraft(
  sessionId: string,
  remotePeer: string | null | undefined,
  threadId: string,
  options: SideDraftWriteOptions = {},
): Promise<SideDraftClearStatus> {
  if (typeof window === "undefined") return "storage-error";
  const key = sideDraftStorageKey(sessionId, remotePeer);
  const queueOwner = window;
  return enqueueSideDraftOperation(queueOwner, key, async () => {
    const result = await withSideDraftStoreLock(queueOwner, key, async (): Promise<SideDraftClearStatus> => {
      let storage: Storage;
      try {
        storage = queueOwner.localStorage;
      } catch {
        return "storage-error";
      }
      if (!storage) return "storage-error";
      const snapshot = readStoredSideDraftStore(sessionId, remotePeer, queueOwner);
      if (snapshot.storageUnavailable) return "storage-error";
      const existing = snapshot.entries.find((entry) => entry.threadId === threadId);
      if (!existing) return "absent";
      const matchesExpected = (entry: StoredSideDraft | undefined) => (options.expectedOperationKey === undefined
        || entry?.draft.operationKey === options.expectedOperationKey)
        && (options.expectedOperationFingerprint === undefined
          || entry?.draft.operationFingerprint === options.expectedOperationFingerprint)
        && (options.expectedDraftRevision === undefined
          ? true
          : options.expectedDraftRevision === null
            ? entry === undefined
            : entry?.draft.draftRevision === options.expectedDraftRevision);
      if (!matchesExpected(existing)) return "conflict";
      const committed = await writeStoredSideDraftLocked(
        sessionId,
        remotePeer,
        threadId,
        { draft: "", images: [] },
        options,
        queueOwner,
        key,
      );
      return committed === "committed" ? "matched-cleared" : committed;
    });
    return result ?? "storage-error";
  });
}

function storedSessionComposerDraft(sessionId: string, remotePeer?: string | null): { draft: string; images: SidekickImage[] } {
  const saved = getStoredSessionDraft(sessionDraftKey(sessionId, remotePeer));
  return {
    draft: saved?.value ?? "",
    images: storedSideImages(saved?.images),
  };
}

function ImageAttachments({
  images,
  onRemove,
}: {
  images?: SidekickDisplayImage[];
  onRemove?: (index: number) => void;
}) {
  const { t } = useI18n();
  if (!images?.length) return null;
  const sources = images.map((image) => image.previewUrl);
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 5, marginTop: 6 }}>
      {images.map((image, index) => (
        <div key={`${image.previewUrl}-${index}`} style={{ position: "relative", width: 52, height: 52, flexShrink: 0 }}>
          <ImagePreview src={sources[index]} alt={t("sidekick.imageAttachment", { index: index + 1 })} images={sources} initialIndex={index} style={{ width: "100%", height: "100%" }}>
            <RetryableImage src={sources[index]} alt={t("sidekick.imageAttachment", { index: index + 1 })} draggable={false} style={{ width: "100%", height: "100%", objectFit: "cover", borderRadius: 5, border: "1px solid var(--border)", display: "block" }} />
          </ImagePreview>
          {onRemove && (
            <button type="button" onClick={() => onRemove(index)} aria-label={t("sidekick.removeImageAttachment", { index: index + 1 })} title={t("sidekick.removeImage")} style={{ position: "absolute", top: -5, right: -5, width: 17, height: 17, padding: 0, display: "grid", placeItems: "center", border: "1px solid var(--border)", borderRadius: "50%", background: "var(--bg-panel)", color: "var(--text-muted)", cursor: "pointer" }}>
              <X size={11} aria-hidden="true" />
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

export function SidekickActionButton({ kind, title, onAction }: {
  kind: "copy" | "quote";
  title: string;
  onAction: () => boolean | Promise<boolean>;
}) {
  const { t } = useI18n();
  const [feedback, setFeedback] = useState<"success" | "failed" | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const attempt = useRef(0);
  useEffect(() => () => {
    attempt.current += 1;
    if (timer.current !== null) clearTimeout(timer.current);
  }, []);
  const activate = async () => {
    const current = ++attempt.current;
    if (timer.current !== null) clearTimeout(timer.current);
    setFeedback(null);
    let success = false;
    try { success = await onAction(); } catch { success = false; }
    if (current !== attempt.current) return;
    setFeedback(success ? "success" : "failed");
    timer.current = setTimeout(() => { setFeedback(null); timer.current = null; }, 1500);
  };
  const label = feedback === "success"
    ? t(kind === "copy" ? "i18n.copied" : "sidekick.quoted")
    : feedback === "failed"
      ? t(kind === "copy" ? "sidekick.copyFailed" : "sidekick.quoteFailed")
      : t(kind === "copy" ? "i18n.copy" : "sidekick.quote");
  return (
    <button type="button" className="sidekick-message-action" data-feedback={feedback ?? undefined}
      onClick={() => void activate()} aria-label={feedback ? `${title}: ${label}` : title}
      title={feedback === "failed" && kind === "quote" ? t("sidekick.quoteFailedHint") : title}
      style={{ ...sidekickActionButtonStyle, color: feedback === "failed" ? "var(--danger, #dc2626)" : feedback === "success" || kind === "quote" ? "var(--accent)" : "var(--text-muted)" }}>
      <span aria-live="polite">{label}</span>
    </button>
  );
}

export function SidekickQuestion({ question, timestamp, images, onQuote }: { question: string; timestamp?: number; images?: SidekickDisplayImage[]; onQuote?: () => boolean }) {
  const { locale, t } = useI18n();
  const time = formatMessageTime(timestamp, locale);
  return (
    <div style={{ alignSelf: "flex-end", display: "flex", flexDirection: "column", alignItems: "flex-end", maxWidth: "100%", minWidth: 0 }}>
      <div className="sidekick-question" style={{ maxWidth: "100%", minWidth: 0, background: "rgba(59,130,246,0.08)", border: "1px solid rgba(59,130,246,0.25)", borderRadius: "8px 8px 2px 8px", padding: "8px 10px", fontSize: "var(--chat-content-font-size, 14px)", lineHeight: 1.7, color: "var(--text)" }}>
        <MarkdownBody className="markdown-user-message" keepLineBreaks literalHtml>{question}</MarkdownBody>
        <ImageAttachments images={images} />
      </div>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 4, marginTop: 4 }}>
        <SidekickActionButton kind="copy" title={t("sidekick.copyQuestion")} onAction={() => copyText(question)} />
        {onQuote && <SidekickActionButton kind="quote" title={t("sidekick.quoteQuestion")} onAction={onQuote} />}
        {time && <time dateTime={timestamp ? new Date(timestamp).toISOString() : undefined} style={{ fontSize: 10, color: "var(--text-dim)", whiteSpace: "nowrap" }}>{time}</time>}
      </div>
    </div>
  );
}

function PendingSideQuestion({ question, timestamp, images }: { question: string; timestamp?: number; images: SidekickImage[] }) {
  const { t } = useI18n();
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <SidekickQuestion question={question} timestamp={timestamp} images={images} />
      <div role="status" aria-live="polite" style={{ alignSelf: "flex-start", width: "100%", boxSizing: "border-box", background: "var(--bg)", border: "1px dashed rgba(59,130,246,0.4)", borderRadius: 8, padding: "10px 12px", color: "var(--text-muted)", fontSize: 12 }}>
        {t("sidekick.starting")}
      </div>
    </div>
  );
}

function SidekickAnswer({ messages }: { messages: readonly AssistantMessage[] }) {
  const { t } = useI18n();
  const text = assistantText(messages);
  const thinking = assistantThinking(messages);
  const tools = assistantToolNames(messages);
  return (
    <>
      {tools.length > 0 && <details style={{ marginBottom: 8, color: "var(--text-muted)", fontSize: 11 }}><summary>{t("sidekick.toolCalls", { count: tools.length })}</summary><ul>{tools.map((tool, index) => <li key={`${tool}-${index}`}>{tool}</li>)}</ul></details>}
      {text ? <MarkdownBody>{text}</MarkdownBody> : <>
        <p role="status" style={{ color: "var(--text-dim)", fontStyle: "italic" }}>{t("sidekick.noAnswerBody")}</p>
        {thinking.trim() && <MarkdownBody>{t("sidekick.thinkingBlock", { thinking })}</MarkdownBody>}
      </>}
    </>
  );
}

export function SidekickHeader({ threads, activeThreadId, busyThreads, pendingThreadIds = new Set(), mainBusy, expanded, rightPanel, canFork, isForking, isPortal = false, onSelect, onCloseThread, onDelete, onCreate, onFork, onExpand, onClose }: {
  threads: { id: string; label: string; count: number }[];
  activeThreadId: string;
  busyThreads: Set<string>;
  pendingThreadIds?: Set<string>;
  mainBusy: boolean;
  expanded: boolean;
  rightPanel: boolean;
  canFork: boolean;
  isForking: boolean;
  isPortal?: boolean;
  onSelect: (id: string) => void;
  onCloseThread: (event: React.MouseEvent, id: string) => void;
  onDelete: (event: React.MouseEvent, id: string) => void;
  onCreate: () => void;
  onFork: () => void;
  onExpand: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [contextMenu, setContextMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const contextThread = contextMenu ? threads.find((thread) => thread.id === contextMenu.id) : null;

  useEffect(() => {
    if (!contextMenu) return;
    const close = (event?: Event) => {
      if (event?.target instanceof Element && event.target.closest("[data-sidekick-context-menu]")) return;
      setContextMenu(null);
    };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); setContextMenu(null); } };
    document.addEventListener("pointerdown", close, true);
    document.addEventListener("contextmenu", close, true);
    document.addEventListener("keydown", key);
    window.addEventListener("blur", close);
    return () => { document.removeEventListener("pointerdown", close, true); document.removeEventListener("contextmenu", close, true); document.removeEventListener("keydown", key); window.removeEventListener("blur", close); };
  }, [contextMenu]);

  const openContextMenu = (event: React.MouseEvent, id: string) => {
    event.preventDefault();
    event.stopPropagation();
    setContextMenu({ id, x: event.clientX, y: event.clientY });
  };

  const contextMenuElement = contextMenu && contextThread && (
    <div role="menu" aria-label={t("sidekick.threadActions", { label: contextThread.label })} data-sidekick-context-menu="true" data-sidekick-interaction="true" onContextMenu={(event) => event.preventDefault()} style={{ position: "fixed", left: Math.max(8, Math.min(contextMenu.x, window.innerWidth - 180)), top: Math.max(8, Math.min(contextMenu.y, window.innerHeight - 48)), minWidth: 172, padding: 4, border: "1px solid var(--border)", borderRadius: 5, background: "var(--bg-panel)", boxShadow: "0 8px 24px rgba(0,0,0,0.18)", zIndex: 10001 }}>
      <button type="button" role="menuitem" data-sidekick-context-menu="true" data-sidekick-interaction="true" onClick={(event) => { const id = contextThread.id; setContextMenu(null); onDelete(event, id); }} style={{ display: "flex", alignItems: "center", gap: 8, width: "100%", padding: "7px 8px", border: 0, borderRadius: 4, background: "transparent", color: "#dc2626", font: "inherit", fontSize: 12, textAlign: "left", cursor: "pointer" }}>
        <Trash2 size={14} strokeWidth={1.8} aria-hidden="true" />
        <span>{t("sidekick.deleteThreadForever")}</span>
      </button>
    </div>
  );

  return (
    <div data-sidekick-header="true" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%", height: isPortal ? "100%" : 36, minHeight: 36, boxSizing: "border-box", padding: "0 10px", borderBottom: isPortal ? "none" : "1px solid var(--border)", background: isPortal ? "transparent" : "var(--bg)", flexShrink: 0 }}>
      <div role="tablist" aria-label={t("sidekick.threadTabs")} style={{ display: "flex", alignItems: "center", gap: 4, flex: 1, minWidth: 0, height: "100%", overflowX: "auto" }}>
        {threads.map((thread, index) => {
          const pending = pendingThreadIds.has(thread.id);
          const busy = busyThreads.has(thread.id) || pending;
          return (
            <div key={thread.id} onContextMenu={(event) => openContextMenu(event, thread.id)} style={{ display: "inline-flex", alignItems: "center", flexShrink: 0, height: 24, borderRadius: 4, background: thread.id === activeThreadId ? "var(--bg-selected)" : "transparent" }}>
              <button type="button" role="tab" data-sidekick-thread-id={thread.id} aria-selected={thread.id === activeThreadId} aria-busy={busy || undefined} tabIndex={thread.id === activeThreadId ? 0 : -1} onClick={() => { setContextMenu(null); onSelect(thread.id); }} onKeyDown={(event) => { let next: number; if (event.key === "ArrowRight") next = (index + 1) % threads.length; else if (event.key === "ArrowLeft") next = (index + threads.length - 1) % threads.length; else if (event.key === "Home") next = 0; else if (event.key === "End") next = threads.length - 1; else return; event.preventDefault(); onSelect(threads[next].id); }} title={`${t("sidekick.threadTabTitle", { label: thread.label, count: thread.count })}${busy ? t("sidekick.threadGeneratingSuffix") : ""}`} style={{ border: 0, background: "none", color: thread.id === activeThreadId ? "var(--accent)" : "var(--text-muted)", font: "inherit", fontSize: 12, padding: "0 6px", height: "100%", cursor: "pointer", whiteSpace: "nowrap", display: "inline-flex", alignItems: "center" }}>
                {busy ? <span className="sidekick-stream-label">{thread.label}</span> : thread.label}
              </button>
              {threads.length > 1 && <button type="button" aria-label={t("sidekick.closeThread", { label: thread.label })} title={t("sidekick.closeThreadTitle")} onClick={(event) => onCloseThread(event, thread.id)} disabled={pending} style={{ border: 0, background: "none", color: "var(--text-muted)", cursor: pending ? "not-allowed" : "pointer", opacity: pending ? 0.45 : 1, display: "inline-flex", alignItems: "center", justifyContent: "center", width: 16, height: 20, padding: 0, marginRight: 2, borderRadius: 2 }}><X size={10} aria-hidden="true" /></button>}
            </div>
          );
        })}
      </div>
      {contextMenuElement}
      <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
        <button type="button" onClick={onCreate} aria-label={t("sidekick.newThread")} title={t("sidekick.newThread")} data-sidekick-interaction="true" style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0, width: 24, height: 24, boxSizing: "border-box", border: "1px solid var(--border)", borderRadius: 5, padding: 0, background: "var(--bg)", color: "var(--text-muted)", cursor: "pointer" }}><Plus size={14} strokeWidth={1.8} aria-hidden="true" /></button>
        {canFork && <button type="button" onClick={onFork} disabled={isForking} aria-label={t("sidekick.fork")} title={t("sidekick.forkThreadTitle")} data-sidekick-interaction="true" style={{ border: 0, background: "transparent", color: "var(--text-muted)", cursor: isForking ? "wait" : "pointer", width: 24, height: 24, padding: 0 }}>{isForking ? "…" : <GitBranch size={14} strokeWidth={1.8} aria-hidden="true" />}</button>}
        {!rightPanel && <button type="button" onClick={onExpand} aria-expanded={expanded} aria-label={expanded ? t("sidekick.restoreSidebar") : t("sidekick.openCentered")} title={expanded ? t("sidekick.restoreSidebar") : t("sidekick.openCentered")} data-sidekick-interaction="true" style={{ border: 0, background: "transparent", color: "var(--text-muted)", cursor: "pointer", width: 24, height: 24, padding: 0 }}>{expanded ? <Minimize2 size={14} strokeWidth={1.8} /> : <Maximize2 size={14} strokeWidth={1.8} />}</button>}
        <button type="button" onClick={onClose} aria-label={t("sidekick.close")} title={t("sidekick.close")} data-sidekick-interaction="true" style={{ border: 0, background: "transparent", color: "var(--text-muted)", cursor: "pointer", width: 24, height: 24, padding: 0 }}><X size={14} strokeWidth={1.8} /></button>
      </div>
    </div>
  );
}

function SidekickComposer({
  draft,
  setDraft,
  images,
  setImages,
  error,
  onError,
  onSend,
  disabled = false,
  modelList,
  modelNames,
  currentModel,
  sessionId,
  remotePeer,
  thinkingLevels,
  thinkingLevel,
  fastMode,
  onFastModeChange,
  onModelChange,
  onThinkingChange,
  onStop,
  focusRequest = null,
}: {
  draft: string;
  setDraft: (value: string) => void;
  images: SidekickImage[];
  setImages: (images: SidekickImage[]) => void;
  error: string | null;
  onError: (error: string | null) => void;
  onSend: () => void;
  disabled?: boolean;
  modelList?: ModelOption[];
  modelNames?: Record<string, string>;
  currentModel?: { provider: string; modelId: string } | null;
  sessionId?: string | null;
  remotePeer?: string | null;
  thinkingLevels?: Record<string, string[]>;
  thinkingLevel?: string | null;
  fastMode?: FastModeStatus;
  onFastModeChange?: (mode: FastModeSelection) => void;
  onModelChange?: (provider: string, modelId: string) => void;
  onThinkingChange?: (level: ThinkingLevelOption) => void;
  onStop?: () => void;
  focusRequest?: string | null;
}) {
  const { t } = useI18n();
  const hiddenProviders = useHiddenModelProviders();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const modelSelectorRef = useRef<HTMLDivElement>(null);
  const thinkingSelectorRef = useRef<HTMLDivElement>(null);
  const modelPanelRef = useRef<HTMLDivElement>(null);
  const thinkingPanelRef = useRef<HTMLDivElement>(null);
  const compositionActiveRef = useRef(false);
  const compositionEndAtRef = useRef(0);
  const appliedFocusRequestRef = useRef<string | null>(null);
  const [processingImages, setProcessingImages] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const [modelFilter, setModelFilter] = useState("");
  const [modelMenuPos, setModelMenuPos] = useState<{ bottom: number; left: number } | null>(null);
  const [thinkingMenuPos, setThinkingMenuPos] = useState<{ bottom: number; left: number } | null>(null);

  const modelOptions = useMemo(() => {
    const source = modelList?.length ? modelList : Object.entries(modelNames ?? {}).map(([id, name]) => ({ id, name, provider: currentModel?.provider ?? "unknown" }));
    return source.map((model) => ({ provider: model.provider, modelId: model.id, name: model.name }));
  }, [currentModel?.provider, modelList, modelNames]);
  const visibleModels = useMemo(() => filterSidekickModelOptionsByProvider(modelOptions, hiddenProviders, currentModel), [currentModel, hiddenProviders, modelOptions]);
  const filteredModels = useMemo(() => filterSidekickModelOptions(visibleModels, modelFilter), [modelFilter, visibleModels]);
  const modelGroups = useMemo(() => {
    const groups: { provider: string; options: typeof filteredModels }[] = [];
    for (const option of filteredModels) {
      const group = groups.find((item) => item.provider === option.provider);
      if (group) group.options.push(option);
      else groups.push({ provider: option.provider, options: [option] });
    }
    return groups;
  }, [filteredModels]);
  const availableThinkingLevels = useMemo(() => getSidekickThinkingLevels(currentModel, thinkingLevels), [currentModel, thinkingLevels]);
  const selectedThinkingLevel = resolveSidekickThinkingLevel(thinkingLevel ?? null, availableThinkingLevels, thinkingLevel ?? "auto");
  const imageModelFailure = imageModelInputFailureForSelection(currentModel, modelList, images.length);
  const imageModelError = imageModelFailure ? sidekickImageFailureBody(imageModelFailure, t) : null;
  const displayModelName = currentModel
    ? modelOptions.find((option) => option.provider === currentModel.provider && option.modelId === currentModel.modelId)?.name ?? currentModel.modelId
    : t("sidekick.selectModel");

  const resize = useCallback((keepCaretVisible = false) => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = "auto";
    textarea.style.height = `${Math.max(56, Math.min(textarea.scrollHeight, 220))}px`;
    if (keepCaretVisible && textarea.selectionStart === textarea.value.length) textarea.scrollTop = textarea.scrollHeight;
  }, []);
  useLayoutEffect(() => { resize(); }, [draft, resize]);
  useLayoutEffect(() => {
    if (!focusRequest || focusRequest === appliedFocusRequestRef.current || disabled) return;
    const textarea = textareaRef.current;
    if (!textarea) return;
    appliedFocusRequestRef.current = focusRequest;
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    resize(true);
  }, [disabled, draft, focusRequest, resize]);
  useEffect(() => { const handler = () => resize(); window.addEventListener("resize", handler); return () => window.removeEventListener("resize", handler); }, [resize]);
  useEffect(() => {
    if (!modelOpen && !thinkingOpen) return;
    const close = (event: MouseEvent) => {
      const target = event.target as Node;
      if (modelOpen && !modelSelectorRef.current?.contains(target) && !modelPanelRef.current?.contains(target)) { setModelOpen(false); setModelFilter(""); }
      if (thinkingOpen && !thinkingSelectorRef.current?.contains(target) && !thinkingPanelRef.current?.contains(target)) setThinkingOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [modelOpen, thinkingOpen]);

  const addFiles = async (files: File[]) => {
    if (!files.length || processingImages || disabled) return;
    if (files.some((file) => !file.type.startsWith("image/"))) {
      onError(t("chat.imageSelectionInvalid"));
      return;
    }
    if (files.some((file) => !isSupportedImageMime(file.type))) {
      onError(t("chat.imageSelectionUnsupported"));
      return;
    }
    if (files.some((file) => file.size > MAX_ATTACHED_IMAGE_BYTES)) {
      onError(t("chat.imageSelectionTooLarge", { size: MAX_ATTACHED_IMAGE_BYTES / (1024 * 1024) }));
      return;
    }
    const nextCount = images.length + files.length;
    const modelFailure = imageModelInputFailureForSelection(currentModel, modelList, nextCount);
    if (modelFailure) {
      onError(sidekickImageFailureBody(modelFailure, t, true));
      return;
    }
    const maxImages = imageModelMaxImagesForSelection(currentModel, modelList) ?? MAX_ATTACHED_IMAGES;
    if (nextCount > maxImages) {
      onError(t("chat.imageReaderLimitBody", { max: maxImages, count: nextCount }));
      return;
    }
    setProcessingImages(true);
    try {
      const next = [...images];
      for (const file of files) {
        const image = await compressImageFile(file);
        if (!isBase64ImageWithinLimits(image)) throw new Error("image exceeds limit");
        next.push({ ...image, previewUrl: imageDataUrl(image) });
      }
      setImages(next);
      onError(null);
    } catch {
      onError(t("chat.imageReadFailed"));
    } finally {
      setProcessingImages(false);
    }
  };

  const openModelMenu = () => {
    if (disabled) return;
    setThinkingOpen(false);
    if (!modelOpen && modelSelectorRef.current) {
      const rect = modelSelectorRef.current.getBoundingClientRect();
      setModelMenuPos({ bottom: window.innerHeight - rect.top + 6, left: Math.max(8, rect.left) });
    }
    setModelOpen((value) => !value);
  };
  const openThinkingMenu = () => {
    if (disabled) return;
    setModelOpen(false);
    if (!thinkingOpen && thinkingSelectorRef.current) {
      const rect = thinkingSelectorRef.current.getBoundingClientRect();
      setThinkingMenuPos({ bottom: window.innerHeight - rect.top + 6, left: Math.max(8, rect.left) });
    }
    setThinkingOpen((value) => !value);
  };

  const modelPortal = modelOpen && modelMenuPos && typeof document !== "undefined" ? createPortal(
    <div ref={modelPanelRef} data-sidekick-interaction="true" style={{ position: "fixed", bottom: modelMenuPos.bottom, left: Math.min(modelMenuPos.left, window.innerWidth - 270), width: "max-content", minWidth: 240, maxWidth: 320, maxHeight: Math.min(360, window.innerHeight * 0.6), overflow: "hidden", display: "flex", flexDirection: "column", background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 8, boxShadow: "0 -4px 16px rgba(0,0,0,0.15)", zIndex: 10000 }}>
      {visibleModels.length > 8 && <div style={{ padding: "6px 8px", borderBottom: "1px solid var(--border)" }}><input value={modelFilter} onChange={(event) => setModelFilter(event.target.value)} placeholder={t("chat.filterModels")} aria-label={t("chat.filterModels")} autoFocus style={{ width: "100%", boxSizing: "border-box", padding: "5px 8px", border: "1px solid var(--border)", borderRadius: 5, background: "var(--bg)", color: "var(--text)", fontSize: 11 }} /></div>}
      <div role="listbox" aria-label={t("sidekick.selectModel")} style={{ minHeight: 0, overflowY: "auto" }}>
        {modelGroups.map((group, index) => <div key={group.provider} role="group" aria-label={group.provider}>
          {modelGroups.length > 1 && <div style={{ padding: "6px 12px 4px", fontSize: 10, color: "var(--text-dim)", textTransform: "uppercase", borderTop: index ? "1px solid var(--border)" : "none" }}>{group.provider}</div>}
          {group.options.map((option) => <SelectorRow key={`${option.provider}:${option.modelId}`} active={option.provider === currentModel?.provider && option.modelId === currentModel.modelId} onSelect={() => { onModelChange?.(option.provider, option.modelId); setModelOpen(false); setModelFilter(""); }}>{option.name}</SelectorRow>)}
        </div>)}
      </div>
    </div>, document.body,
  ) : null;
  const speedAvailable = fastMode && (currentModel?.provider === "openai-codex" || fastMode.supported || fastMode.mode !== "default") && onFastModeChange;
  const thinkingWidth = speedAvailable ? 248 : 124;
  const thinkingPortal = thinkingOpen && thinkingMenuPos && typeof document !== "undefined" ? createPortal(
    <div ref={thinkingPanelRef} data-sidekick-interaction="true" style={{ position: "fixed", bottom: thinkingMenuPos.bottom, left: Math.max(4, Math.min(thinkingMenuPos.left, window.innerWidth - thinkingWidth - 8)), width: thinkingWidth, maxWidth: "calc(100vw - 8px)", boxSizing: "border-box", maxHeight: "55dvh", overflowY: "auto", background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 6, boxShadow: "0 -4px 16px rgba(0,0,0,0.15)", zIndex: 10000, padding: 4 }}>
      {speedAvailable && fastMode && <ChatResponseSpeedMenu status={fastMode} model={currentModel} sessionId={sessionId} remotePeer={remotePeer} onChange={(mode) => { onFastModeChange(mode); setThinkingOpen(false); }} />}
      <div role="listbox" aria-label={t("sidekick.selectThinkingLevel")}>
      {availableThinkingLevels.map((level) => <button key={level} type="button" role="option" aria-selected={selectedThinkingLevel === level} data-sidekick-interaction="true" onClick={() => { onThinkingChange?.(level as ThinkingLevelOption); setThinkingOpen(false); }} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%", padding: "5px 8px", fontSize: 11, textAlign: "left", border: 0, borderRadius: 4, background: selectedThinkingLevel === level ? "var(--bg-selected)" : "transparent", color: selectedThinkingLevel === level ? "var(--accent)" : "var(--text)", cursor: "pointer" }}>{level}{selectedThinkingLevel === level && <Check size={11} />}</button>)}
      </div>
    </div>, document.body,
  ) : null;

  return (
    <>
      {modelPortal}{thinkingPortal}
      <div data-sidekick-composer="true" style={{ padding: "6px 8px 8px", background: "var(--bg)", display: "flex", flexDirection: "column", flex: "0 1 auto", minHeight: 0, maxHeight: "min(44%, 50dvh)", overflow: "hidden" }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 6, flex: "1 1 auto", minHeight: 64, overflow: "hidden", background: "var(--bg-panel)", border: "1px solid var(--border)", borderRadius: 6, padding: "8px 8px 6px", position: "relative" }}>
          <textarea className="chat-input-textarea" ref={textareaRef} value={draft} onChange={(event) => { setDraft(event.target.value); onError(null); }} onInput={() => resize()} onPaste={(event) => { const files = Array.from(event.clipboardData?.items ?? []).filter((item) => item.type.startsWith("image/")).map((item) => item.getAsFile()).filter((file): file is File => Boolean(file)); if (!files.length) return; event.preventDefault(); void addFiles(files); }} onKeyDown={(event) => { if (event.key !== "Enter" || event.shiftKey) return; handleExtensionDialogInputKeyDown(event.nativeEvent, compositionActiveRef.current, compositionEndAtRef.current, onSend); }} onCompositionStart={() => { compositionActiveRef.current = true; }} onCompositionEnd={() => { compositionActiveRef.current = false; compositionEndAtRef.current = Date.now(); }} onBlur={() => { compositionEndAtRef.current = getExtensionDialogInputCompositionEndAtOnBlur(compositionActiveRef.current, compositionEndAtRef.current); compositionActiveRef.current = false; }} placeholder="" rows={2} disabled={disabled} style={{ display: "block", flex: "1 1 auto", width: "100%", minWidth: 0, background: "transparent", border: 0, outline: 0, resize: "none", boxSizing: "border-box", minHeight: 56, maxHeight: 220, overflowY: "auto", overflowWrap: "anywhere", whiteSpace: "pre-wrap", fontSize: "var(--chat-content-font-size, 14px)", color: "var(--text)", lineHeight: 1.7 }} />
          <ImageAttachments images={images} onRemove={disabled ? undefined : (index) => setImages(images.filter((_, imageIndex) => imageIndex !== index))} />
          {(imageModelError || error) && <div role="alert" style={{ color: "#ef4444", fontSize: 10 }}>{imageModelError || error}</div>}
          <input ref={fileInputRef} type="file" accept="image/*" multiple tabIndex={-1} aria-hidden="true" style={{ display: "none" }} onChange={(event) => { const files = Array.from(event.target.files ?? []); event.target.value = ""; void addFiles(files); }} />
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, marginTop: 4 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1 }}>
              <div ref={modelSelectorRef} style={{ position: "relative" }}><button type="button" onClick={openModelMenu} disabled={disabled} aria-label={t("sidekick.selectModel")}  title={t("sidekick.currentModel", { model: displayModelName })} style={{ display: "inline-flex", alignItems: "center", gap: 3, height: 22, padding: "0 6px", fontSize: 11, color: modelOpen ? "var(--text)" : "var(--text-muted)", background: modelOpen ? "var(--bg-hover)" : "transparent", border: "1px solid var(--border)", borderRadius: 4, cursor: "pointer", maxWidth: 150, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}><Bot size={11} strokeWidth={1.8} /><span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{displayModelName}</span><ChevronDown size={10} /></button></div>
              <div ref={thinkingSelectorRef} style={{ position: "relative" }}><button type="button" onClick={openThinkingMenu} disabled={disabled} aria-label={t("sidekick.thinkingLevel")}  title={t("sidekick.thinkingLevelTitle", { level: selectedThinkingLevel })} style={{ display: "inline-flex", alignItems: "center", gap: 3, height: 22, padding: "0 6px", fontSize: 11, color: thinkingOpen ? "var(--text)" : "var(--text-muted)", background: thinkingOpen ? "var(--bg-hover)" : "transparent", border: "1px solid var(--border)", borderRadius: 4, cursor: "pointer" }}><Brain size={11} strokeWidth={1.8} /><span>{selectedThinkingLevel}</span><ChevronDown size={10} /></button></div>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
              <button type="button" onClick={() => fileInputRef.current?.click()} disabled={disabled || processingImages} aria-label={t("sidekick.addImage")} title={t("sidekick.addImage")} style={{ display: "grid", placeItems: "center", width: 25, height: 23, padding: 0, background: "transparent", color: "var(--text-muted)", border: "1px solid var(--border)", borderRadius: 4, cursor: disabled || processingImages ? "not-allowed" : "pointer", opacity: disabled || processingImages ? 0.45 : 1 }}><Paperclip size={13} /></button>
              {disabled && onStop && <button type="button" onClick={onStop} style={{ ...sidekickActionButtonStyle, color: "#ef4444" }}>{t("chat.stop")}</button>}
              <button type="button" onClick={onSend} aria-label={t("chat.send")} title={t("chat.send")} disabled={disabled || processingImages || (!draft.trim() && images.length === 0)} style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 25, height: 23, padding: 0, background: "var(--accent)", color: "#fff", border: 0, borderRadius: 4, cursor: "pointer", opacity: disabled || processingImages || (!draft.trim() && images.length === 0) ? 0.45 : 1 }}><Send size={13} /></button>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

type SideTurn = { user: UserMessage; answers: AssistantMessage[] };

function sideMessagesAfterBoundary(info: SideSessionInfo, messages: AgentMessage[], entryIds: string[]): AgentMessage[] {
  const first = info.sideFirstEntryId ? entryIds.indexOf(info.sideFirstEntryId) : -1;
  if (first >= 0) return messages.slice(first);
  const expectedUsers = info.sideMessageCount ?? 0;
  if (!expectedUsers) return [];
  const userIndices = messages.flatMap((message, index) => message.role === "user" ? [index] : []);
  const start = userIndices[Math.max(0, userIndices.length - expectedUsers)];
  return start === undefined ? [] : messages.slice(start);
}

function sideTurns(messages: readonly AgentMessage[]): SideTurn[] {
  const turns: SideTurn[] = [];
  let current: SideTurn | null = null;
  for (const message of messages) {
    if (message.role === "user") {
      current = { user: message, answers: [] };
      turns.push(current);
    } else if (message.role === "assistant" && current) {
      current.answers.push(message);
    }
  }
  return turns;
}

function SideSessionThread({
  isCurrent,
  info,
  onInfoChange,
  draft,
  setDraft,
  images,
  setImages,
  composerError,
  setComposerError,
  remotePeer,
  onQuoteToComposer,
  onBusyChange,
  focusRequest,
}: {
  isCurrent: () => boolean;
  info: SideSessionInfo;
  onInfoChange: (info: SideSessionInfo) => void;
  draft: string;
  setDraft: (value: string) => void;
  images: SidekickImage[];
  setImages: (images: SidekickImage[]) => void;
  composerError: string | null;
  setComposerError: (value: string | null) => void;
  remotePeer?: string | null;
  onQuoteToComposer?: (text: string) => boolean | undefined;
  onBusyChange: (busy: boolean) => void;
  focusRequest?: string | null;
}) {
  const { locale, t } = useI18n();
  const chatInputRef = useRef<ChatInputHandle | null>(null);
  if (!chatInputRef.current) {
    chatInputRef.current = {
      hasRefreshRisk: () => false,
      insertText: (text) => setDraft(text),
      insertIfEmpty: (text, nextImages) => {
        if (draft.trim() || images.length) return false;
        setDraft(text);
        setImages((nextImages ?? []).map((image) => ({ ...image, previewUrl: imageDataUrl(image) })));
        return true;
      },
      replaceMessage: () => false,
      prependText: (text, nextImages) => {
        setDraft(draft ? `${text}\n\n${draft}` : text);
        if (nextImages?.length) setImages([...nextImages.map((image) => ({ ...image, previewUrl: imageDataUrl(image) })), ...images]);
      },
      availableImageSlots: () => Math.max(0, MAX_ATTACHED_IMAGES - images.length),
      hasQueuedDraft: () => false,
      isQueuedDraftDurable: () => false,
      prependQueuedDraft: (text, nextImages) => {
        setDraft(draft ? `${text}\n\n${draft}` : text);
        setImages([...nextImages.map((image) => ({ ...image, previewUrl: imageDataUrl(image) })), ...images]);
        return true;
      },
      addImages: () => {},
      rekeyDraft: () => {},
      restoreSubmission: (text, nextImages) => {
        setDraft(text);
        setImages((nextImages ?? []).map((image) => ({ ...image, previewUrl: imageDataUrl(image) })));
        return true;
      },
    };
  }
  const scrollRef = useRef<HTMLDivElement>(null);
  const [localOwnStartIndex, setLocalOwnStartIndex] = useState<number | null>(null);
  const mountedRef = useRef(true);
  const draftRef = useRef(draft);
  const imagesRef = useRef(images);
  const submissionGenerationRef = useRef(0);
  const submittingRef = useRef(false);
  draftRef.current = draft;
  imagesRef.current = images;
  chatInputRef.current.restorePendingDraft = (saved) => {
    if (saved.quotes?.length) return false;
    const key = sessionDraftKey(info.id, remotePeer);
    const same = getStoredSessionDraft(key)?.intentId === saved.intentId
      && draftRef.current === saved.value && sameSideImages(imagesRef.current, saved.images);
    if (!same && (draftRef.current || imagesRef.current.length)) return false;
    if (!same) {
      const nextImages = saved.images.map((image) => ({ ...image, previewUrl: imageDataUrl(image) }));
      draftRef.current = saved.value;
      imagesRef.current = nextImages;
      setDraft(saved.value);
      setImages(nextImages);
    }
    return setStoredSessionDraft(key, saved);
  };
  chatInputRef.current.confirmPendingDraft = (saved) => {
    if (!mountedRef.current || !submissionGenerationRef.current) return false;
    const current = getStoredSessionDraft(sessionDraftKey(info.id, remotePeer));
    const matchesComposer = draftRef.current === saved.value && sameSideImages(imagesRef.current, saved.images);
    if (!saved.intentId || current?.intentId !== saved.intentId
      || (!matchesComposer && (draftRef.current || imagesRef.current.length))) return false;
    draftRef.current = "";
    imagesRef.current = [];
    clearStoredSessionDraft(sessionDraftKey(info.id, remotePeer));
    if (matchesComposer) {
      setDraft("");
      setImages([]);
    }
    return true;
  };
  const agent = useAgentSession({ session: info, sessionRunning: true, newSessionCwd: null, newSessionDraftKey: null, remotePeer: remotePeer ?? undefined, chatInputRef });
  const sideModelMaxImages = imageModelMaxImagesForSelection(agent.currentModel, agent.modelList) ?? MAX_ATTACHED_IMAGES;
  chatInputRef.current.availableImageSlots = () => Math.max(0, sideModelMaxImages - images.length);
  chatInputRef.current.prependQueuedDraft = (text, nextImages) => {
    const totalImages = images.length + nextImages.length;
    if (totalImages > sideModelMaxImages
      || imageModelInputFailureForSelection(agent.currentModel, agent.modelList, totalImages)
      || !nextImages.every(isBase64ImageWithinLimits)) return false;
    setDraft(draft ? `${text}\n\n${draft}` : text);
    setImages([...nextImages.map((image) => ({ ...image, previewUrl: imageDataUrl(image) })), ...images]);
    return true;
  };
  const streamingMessage = useStreamingSelector(agent.streamingStore, selectStreamingMessage);
  const isStreaming = useStreamingSelector(agent.streamingStore, selectIsStreaming);
  const busy = Boolean(agent.agentRunning || agent.sessionStatePending || agent.bashRunning || isStreaming);
  const ownMessages = useMemo(() => {
    const first = info.sideFirstEntryId ? agent.entryIds.indexOf(info.sideFirstEntryId) : -1;
    if (first >= 0) return agent.messages.slice(first);
    if (localOwnStartIndex !== null) return agent.messages.slice(localOwnStartIndex);
    return sideMessagesAfterBoundary(info, agent.messages, agent.entryIds);
  }, [agent.entryIds, agent.messages, info, localOwnStartIndex]);
  const turns = useMemo(() => sideTurns(ownMessages), [ownMessages]);

  useEffect(() => { onBusyChange(busy); }, [busy, onBusyChange]);
  useEffect(() => () => {
    mountedRef.current = false;
    onBusyChange(false);
  }, [onBusyChange]);

  useEffect(() => {
    const container = scrollRef.current;
    if (container) container.scrollTop = container.scrollHeight;
  }, [turns, streamingMessage, isStreaming]);

  const send = async () => {
    const text = draft.trim();
    const submittedDraft = draft;
    const submittedImages = images;
    if ((!text && !submittedImages.length) || busy || submittingRef.current) return;
    const imageFailure = imageModelInputFailureForSelection(agent.currentModel, agent.modelList, submittedImages.length);
    if (imageFailure) {
      setComposerError(sidekickImageFailureBody(imageFailure, t));
      return;
    }
    const maxImages = imageModelMaxImagesForSelection(agent.currentModel, agent.modelList) ?? MAX_ATTACHED_IMAGES;
    if (submittedImages.length > maxImages) {
      setComposerError(t("chat.imageReaderLimitBody", { max: maxImages, count: submittedImages.length }));
      return;
    }
    submittingRef.current = true;
    const submissionGeneration = submissionGenerationRef.current + 1;
    submissionGenerationRef.current = submissionGeneration;
    const draftKey = sessionDraftKey(info.id, remotePeer);
    const submissionDraft = {
      value: submittedDraft,
      images: submittedImages.map(({ data, mimeType }) => ({ data, mimeType })),
      intentId: getStoredSessionDraft(draftKey)?.intentId ?? crypto.randomUUID(),
    };
    setStoredSessionDraft(draftKey, submissionDraft);
    setComposerError(null);
    if (!info.sideFirstEntryId && localOwnStartIndex === null) setLocalOwnStartIndex(agent.messages.length);
    // Match the main composer: the optimistic user row owns the submitted
    // text, while the durable draft remains available for an uncertain result
    // or an unmounted recovery.
    onBusyChange(true);
    draftRef.current = "";
    imagesRef.current = [];
    setDraft("");
    setImages([]);
    try {
      const result = await agent.handleSend(
        text,
        submittedImages,
        undefined,
        submissionDraft,
        () => true,
        () => mountedRef.current && isCurrent() && submissionGenerationRef.current === submissionGeneration,
      );
      if (result.status !== "confirmed") return;
      if (!mountedRef.current || !isCurrent() || submissionGenerationRef.current !== submissionGeneration
        || draftRef.current || imagesRef.current.length) return;
      clearStoredSessionDraft(draftKey);
      try {
        const response = await globalThis.fetch(sideSessionUrl(info.id, remotePeer), { cache: "no-store" });
        const data = await response.json().catch(() => ({})) as { info?: SideSessionInfo };
        if (response.ok && data.info && mountedRef.current && isCurrent()) onInfoChange(data.info);
      } catch {
        // The transcript is durable; the next list refresh retries metadata.
      }
    } catch (error) {
      if (!mountedRef.current || !isCurrent()) return;
      draftRef.current = submittedDraft;
      imagesRef.current = submittedImages;
      setStoredSessionDraft(draftKey, submissionDraft);
      setDraft(submittedDraft);
      setImages(submittedImages);
      setComposerError(String(error));
    } finally {
      submittingRef.current = false;
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0, background: "var(--bg-panel)" }}>
      <div ref={scrollRef} style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "14px 14px", display: "flex", flexDirection: "column", gap: 16 }}>
        {agent.loading && turns.length === 0 && <div style={{ textAlign: "center", color: "var(--text-dim)", padding: 20 }}>{t("i18n.loading")}</div>}
        {!agent.loading && turns.length === 0 && !isStreaming && (
          !info.sideFirstEntryId && (info.sideMessageCount ?? 0) === 0 ? <EmptySideHistory /> : <HowItWorks />
        )}
        {turns.map((turn, index) => {
          const question = messageText(turn.user);
          const answerText = assistantText(turn.answers);
          const answer = turn.answers.at(-1);
          const answerModel = answer?.model;
          const questionTimestamp = turn.user.displayTimestamp ?? turn.user.timestamp;
          const answerTimestamp = answer?.displayTimestamp ?? answer?.timestamp;
          const answerTime = formatMessageTime(answerTimestamp, locale);
          const cacheHitRate = answer?.usage && !isSyntheticAgyBridgeUsage(answer) ? turnCacheHitRate(answer.usage) : null;
          return (
            <div key={`${turn.user.id ?? turn.user.timestamp ?? index}:${index}`} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <SidekickQuestion question={question} timestamp={questionTimestamp} images={messageImages(turn.user, remotePeer, info.id)} onQuote={onQuoteToComposer ? () => onQuoteToComposer(question) === true : undefined} />
              {turn.answers.length > 0 && <div style={{ alignSelf: "flex-start", width: "100%", background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 8, padding: "10px 12px" }}>
                <div style={{ fontSize: "var(--chat-content-font-size, 14px)", lineHeight: 1.7 }} className="prose prose-sm dark:prose-invert max-w-none"><SidekickAnswer messages={turn.answers} /></div>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", borderTop: "1px solid var(--border)", marginTop: 8, paddingTop: 6, fontSize: 11, color: "var(--text-dim)" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, overflow: "hidden" }}>
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{answerModel || "LLM"}</span>
                    {cacheHitRate !== null && <><span aria-hidden="true" style={{ color: "var(--text-dim)" }}>·</span><span style={{ color: "var(--accent)", fontWeight: 600, whiteSpace: "nowrap" }}>{t("chat.turnCacheHitRate")} {cacheHitRate.toFixed(1)}%</span></>}
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                    <SidekickActionButton kind="copy" title={t("sidekick.copyAnswer")} onAction={() => copyText(answerText || t("sidekick.noAnswerBodyParenthetical"))} />
                    {onQuoteToComposer && <SidekickActionButton kind="quote" title={t("sidekick.quoteAnswerTitle")} onAction={() => onQuoteToComposer(t("sidekick.quoteToComposerText", { question, answer: answerText || t("sidekick.noAnswerBodyParenthetical") })) === true} />}
                    {answerTime && <time dateTime={answerTimestamp ? new Date(answerTimestamp).toISOString() : undefined} style={{ fontSize: 10, color: "var(--text-dim)", whiteSpace: "nowrap" }}>{answerTime}</time>}
                  </div>
                </div>
              </div>}
            </div>
          );
        })}
        {isStreaming && streamingMessage?.role === "assistant" && <div style={{ display: "flex", flexDirection: "column", gap: 8 }}><div style={{ alignSelf: "flex-start", width: "100%", background: "var(--bg)", border: "1px solid rgba(16,185,129,0.4)", borderRadius: 8, padding: "10px 12px" }}><SidekickAnswer messages={[streamingMessage]} /><div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", marginTop: 6, paddingTop: 4, borderTop: "1px solid var(--border)", fontSize: 10, color: "#10b981" }}><span>{t("sidekick.generating")}</span></div></div></div>}
        {agent.error && <div role="alert" style={{ color: "#dc2626", fontSize: 12, whiteSpace: "pre-wrap" }}>{String(agent.error)}</div>}
      </div>
      {agent.promptRecoveryError && <div role="alert" style={{ color: "var(--error)", fontSize: 12 }}>{agent.promptRecoveryError} <button type="button" onClick={agent.dismissPromptRecoveryErrors}>{t("chat.close")}</button></div>}
      {agent.promptRecoveries.filter((entry) => entry.error || entry.needsAssignment || entry.phase === "rejected").map((entry) => <div key={entry.id} role="status" style={{ fontSize: 12, color: "var(--text-muted)" }}>
        {entry.phase === "rejected" && t("chat.promptRejectedSaved")}
        {entry.preview && ` · ${entry.preview}`}
        {entry.error && entry.phase !== "rejected" && <span role="alert">{entry.error}</span>}
        {entry.needsAssignment && t("chat.promptSubprojectNeedsReview")}
        {entry.phase === "rejected" && <button type="button" onClick={() => void agent.restorePromptRecovery(entry.id)}>{t("chat.promptRestoreSaved")}</button>}
        {entry.needsAssignment && <button type="button" onClick={() => void agent.retryPromptRecovery(entry.id)}>{t("chat.promptCheckAssignment")}</button>}
      </div>)}
      <SidekickComposer draft={draft} setDraft={setDraft} focusRequest={focusRequest} images={images} setImages={setImages} error={composerError} onError={setComposerError} onSend={() => void send()} disabled={busy} modelList={agent.modelList as ModelOption[]} modelNames={agent.modelNames} currentModel={agent.currentModel} sessionId={info.id} remotePeer={remotePeer} thinkingLevels={agent.modelThinkingLevels} thinkingLevel={agent.thinkingLevel} onModelChange={(provider, modelId) => void agent.handleModelChange(provider, modelId)} onThinkingChange={(level) => void agent.handleThinkingLevelChange(level)} fastMode={agent.fastMode} onFastModeChange={(mode) => void agent.handleFastModeChange(mode)} onStop={() => void agent.handleAbort()} />
    </div>
  );
}

function EmptySideHistory() {
  const { t } = useI18n();
  return (
    <div role="status" style={{ padding: "16px 14px", background: "var(--bg-hover)", borderRadius: 8, border: "1px solid var(--border)", marginTop: 12, display: "flex", flexDirection: "column", gap: 8 }}>
      <strong style={{ color: "var(--text)", fontSize: 13 }}>{t("sidekick.emptyTitle")}</strong>
      <span style={{ color: "var(--text-muted)", fontSize: 12, lineHeight: 1.55 }}>{t("sidekick.emptyBody")}</span>
    </div>
  );
}

function HowItWorks() {
  const { t } = useI18n();
  return (
    <div style={{ padding: "16px 14px", background: "var(--bg-hover)", borderRadius: 8, border: "1px solid var(--border)", marginTop: 12, display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6, color: "var(--text)", fontWeight: 600, fontSize: 13, borderBottom: "1px solid var(--border)", paddingBottom: 8 }}><Sparkles size={15} style={{ color: "var(--accent)" }} aria-hidden="true" /><span>{t("sidekick.howItWorks")}</span></div>
      <div style={{ display: "flex", flexDirection: "column", gap: 10, fontSize: 12, lineHeight: 1.55 }}>
        <div style={{ display: "flex", alignItems: "flex-start", gap: 8 }}><span style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 22, height: 22, borderRadius: 4, background: "rgba(59,130,246,0.12)", color: "#3b82f6", flexShrink: 0 }}><GitFork size={13} /></span><div><strong style={{ color: "var(--text)", display: "block", marginBottom: 2 }}>{t("sidekick.howFirstTitle")}</strong><span style={{ color: "var(--text-muted)" }}>{t("sidekick.howFirstBody")}</span></div></div>
        <div style={{ display: "flex", alignItems: "flex-start", gap: 8 }}><span style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 22, height: 22, borderRadius: 4, background: "rgba(245,158,11,0.12)", color: "#f59e0b", flexShrink: 0 }}><Zap size={13} /></span><div><strong style={{ color: "var(--text)", display: "block", marginBottom: 2 }}>{t("sidekick.howParallelTitle")}</strong><span style={{ color: "var(--text-muted)" }}>{t("sidekick.howParallelBody")}</span></div></div>
        <div style={{ display: "flex", alignItems: "flex-start", gap: 8 }}><span style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 22, height: 22, borderRadius: 4, background: "rgba(16,185,129,0.12)", color: "#10b981", flexShrink: 0 }}><MessageSquare size={13} /></span><div><strong style={{ color: "var(--text)", display: "block", marginBottom: 2 }}>{t("sidekick.howFollowUpTitle")}</strong><span style={{ color: "var(--text-muted)" }}>{t("sidekick.howFollowUpBody")}</span></div></div>
      </div>
    </div>
  );
}

export function SidekickDrawer({
  sessionId,
  open,
  historyRevision: _historyRevision,
  onClose,
  onQuoteToComposer,
  mainBusy = false,
  activeBranchId: _activeBranchId = "main",
  activeParentId: _activeParentId,
  remotePeer,
  onSessionForked,
  onCountChange,
  placement = "sidebar",
  rightPanelTargetId = SIDEKICK_RIGHT_PANEL_TARGET_ID,
  modelList,
  modelNames,
  defaultModel,
  modelThinkingLevels,
  defaultThinkingLevel,
  defaultFastMode,
}: Props) {
  const { t } = useI18n();
  const [threads, setThreads] = useState<SideThread[]>([]);
  const [activeId, setActiveId] = useState<string>("");
  const [sideSessionCount, setSideSessionCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [images, setImages] = useState<SidekickImage[]>([]);
  const [composerFocusRequest, setComposerFocusRequest] = useState<string | null>(null);
  const [composerError, setComposerErrorState] = useState<string | null>(null);
  const [errorPersistenceRevision, setErrorPersistenceRevision] = useState(0);
  const [busyThreads, setBusyThreads] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState(false);
  const [creating, setCreating] = useState<string | null>(null);
  const [promoting, setPromoting] = useState(false);
  const [selectedModel, setSelectedModel] = useState<{ provider: string; modelId: string } | null>(defaultModel ?? null);
  const [selectedThinkingLevel, setSelectedThinkingLevel] = useState(defaultThinkingLevel ?? "auto");
  const defaultModelRef = useRef(defaultModel);
  const defaultThinkingLevelRef = useRef(defaultThinkingLevel);
  defaultModelRef.current = defaultModel;
  defaultThinkingLevelRef.current = defaultThinkingLevel;
  const loadSerialRef = useRef(0);
  const activeIdRef = useRef("");
  const isRightPanelPlacement = placement === "right-panel";
  const shouldPortalToTopbar = placement === "sidebar" && !expanded;
  const [topbarTarget, setTopbarTarget] = useState<HTMLElement | null>(null);
  const drawerRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const draftRevisionRef = useRef(0);
  const activeDraftHydratedRef = useRef(false);
  const [draftHydrationRevision, setDraftHydrationRevision] = useState(0);
  const knownDraftRevisionsRef = useRef(new Map<string, string | null>());
  const draftPersistenceQueuesRef = useRef(new Map<string, Promise<QueuedSideDraftResult>>());
  const creationInFlightRef = useRef<string | null>(null);
  const quoteRejectionThreadRef = useRef<{ scopeKey: string; threadId: string } | null>(null);
  const sideScopeKey = sideDraftStorageKey(sessionId, remotePeer);
  const sideScopeRef = useRef(sideScopeKey);
  const pendingQuoteScopeRef = useRef(sideScopeKey);
  const pendingQuotesRef = useRef<string[]>([]);
  const hydrationReadyRef = useRef(false);
  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  if (sideScopeRef.current !== sideScopeKey) {
    sideScopeRef.current = sideScopeKey;
    pendingQuoteScopeRef.current = sideScopeKey;
    pendingQuotesRef.current = [];
    hydrationReadyRef.current = false;
    activeIdRef.current = "";
  }

  const setThreadComposerError = useCallback((threadId: string, value: string | null) => {
    const next = value || null;
    const current = threadsRef.current.find((thread) => thread.id === threadId);
    if (!current) return;
    if ((current.composerError ?? null) === next) {
      if (activeIdRef.current === threadId) setComposerErrorState(next);
      return;
    }
    setThreads((previous) => previous.map((thread) => thread.id === threadId
      ? { ...thread, ...(next ? { composerError: next } : { composerError: undefined }) }
      : thread));
    if (activeIdRef.current === threadId) setComposerErrorState(next);
    if (next) setErrorPersistenceRevision((revision) => revision + 1);
  }, []);
  const clearQuoteRejectionForThread = useCallback((threadId: string, scopeKey = sideScopeKey) => {
    const rejection = quoteRejectionThreadRef.current;
    if (rejection?.scopeKey === scopeKey && rejection.threadId === threadId) quoteRejectionThreadRef.current = null;
  }, [sideScopeKey]);
  const setActiveComposerError = useCallback((value: string | null) => {
    const threadId = activeIdRef.current;
    if (value === null && threadId) clearQuoteRejectionForThread(threadId);
    if (threadId) setThreadComposerError(threadId, value);
    else setComposerErrorState(value);
  }, [clearQuoteRejectionForThread, setThreadComposerError]);

  useEffect(() => () => {
    mountedRef.current = false;
    creationInFlightRef.current = null;
  }, []);

  const newThread = useCallback((index: number) => makeDraftThread(t("sidekick.threadTitle", { index })), [t]);
  const consumePendingQuotes = useCallback(() => {
    if (pendingQuoteScopeRef.current !== sideScopeKey) return [];
    const pending = pendingQuotesRef.current;
    pendingQuotesRef.current = [];
    return pending;
  }, [sideScopeKey]);

  const loadSideSessions = useCallback(async () => {
    if (!sessionId) return;
    const serial = ++loadSerialRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const response = await globalThis.fetch(sideSessionListUrl(sessionId, remotePeer), { cache: "no-store" });
      const data = await response.json().catch(() => ({})) as { sessions?: SideSessionInfo[]; error?: string };
      if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
      if (!mountedRef.current || serial !== loadSerialRef.current) return;
      const draftRevision = draftRevisionRef.current;
      const hydrated = await hydrateStoredSideDrafts(sessionId, remotePeer);
      if (!mountedRef.current || serial !== loadSerialRef.current || draftRevision !== draftRevisionRef.current) return;
      const savedDrafts = hydrated.entries;
      for (const { threadId, draft } of savedDrafts) {
        if (!draftPersistenceQueuesRef.current.has(threadId)) knownDraftRevisionsRef.current.set(threadId, draft.draftRevision ?? sideDraftRevision(draft));
      }
      const recoveredDrafts = await Promise.all(savedDrafts.map(async ({ threadId, draft, storageUnavailable }) => {
        if (!draft.operationKey || storageUnavailable) return { threadId, draft, storageUnavailable, info: null as SideSessionInfo | null };
        const expectedOperationKey = draft.operationKey;
        const expectedOperationFingerprint = draft.operationFingerprint;
        try {
          const recovery = await globalThis.fetch(sideSessionListUrl(sessionId, remotePeer), {
            cache: "no-store",
            headers: { "x-reader-side-recovery-key": expectedOperationKey },
          });
          if (!mountedRef.current || serial !== loadSerialRef.current || draftRevision !== draftRevisionRef.current) return { threadId, draft, storageUnavailable, info: null as SideSessionInfo | null, stale: true };
          const data = await recovery.json().catch(() => ({})) as { sessionId?: string; info?: SideSessionInfo; safeToRetry?: boolean };
          if (recovery.ok && data.sessionId && data.info?.id === data.sessionId && data.info.relation?.kind === "side" && data.info.sideFirstEntryId) {
            const cleared = await clearStoredSideDraft(sessionId, remotePeer, threadId, { expectedOperationKey, expectedOperationFingerprint, expectedDraftRevision: draft.draftRevision });
            if (!mountedRef.current || serial !== loadSerialRef.current || draftRevision !== draftRevisionRef.current) return { threadId, draft, storageUnavailable, info: null as SideSessionInfo | null, stale: true };
            return (cleared === "matched-cleared" || cleared === "absent")
              ? { threadId, draft, storageUnavailable, info: data.info }
              : { threadId, draft, storageUnavailable, info: null as SideSessionInfo | null, stale: true };
          }
          const safeToRetry = !recovery.ok && data.safeToRetry === true;
          const recoveredDraft = safeToRetry
            ? { ...draft, safeToRetry: true }
            : draft.safeToRetry ? { ...draft, safeToRetry: undefined } : draft;
          if (safeToRetry || draft.safeToRetry) {
            const saved = await writeStoredSideDraft(sessionId, remotePeer, threadId, recoveredDraft, { expectedOperationKey, expectedOperationFingerprint, expectedDraftRevision: draft.draftRevision, preserveImageStoreKey: true });
            if (!saved) return { threadId, draft, storageUnavailable, info: null as SideSessionInfo | null, stale: true };
          }
          return { threadId, draft: recoveredDraft, storageUnavailable, info: null as SideSessionInfo | null };
        } catch {
          // A read-only receipt lookup must never turn an uncertain operation into a submission.
        }
        return { threadId, draft, storageUnavailable, info: null as SideSessionInfo | null };
      }));
      if (!mountedRef.current || serial !== loadSerialRef.current || draftRevision !== draftRevisionRef.current
        || recoveredDrafts.some((entry) => "stale" in entry && entry.stale)) return;
      const pendingQuotes = consumePendingQuotes();
      const recoveredThreadIds = new Set(recoveredDrafts.filter(({ info }) => info).map(({ threadId }) => threadId));
      const restoredDraftThreads: SideThread[] = recoveredDrafts.filter(({ info }) => !info).map(({ threadId, draft, storageUnavailable }, index) => ({
        id: threadId,
        label: t("sidekick.threadTitle", { index: index + 1 }),
        sessionId: null,
        info: null,
        draft: draft.draft,
        images: storedSideImages(draft.images),
        count: 0,
        ...(storageUnavailable ? { storageUnavailable: true } : {}),
        ...(draft.operationKey ? { operationKey: draft.operationKey } : {}),
        ...(draft.operationFingerprint ? { operationFingerprint: draft.operationFingerprint } : {}),
        ...(draft.draftRevision ? { draftRevision: draft.draftRevision } : {}),
        ...(typeof draft.safeToRetry === "boolean" ? { safeToRetry: draft.safeToRetry } : {}),
        ...(draft.provider ? { provider: draft.provider } : {}),
        ...(draft.modelId ? { modelId: draft.modelId } : {}),
        ...(draft.thinkingLevel ? { thinkingLevel: draft.thinkingLevel } : {}),
        ...(draft.fastMode ? { fastMode: draft.fastMode } : {}),
        ...(draft.imageStoreKey ? { imageStoreKey: draft.imageStoreKey } : {}),
        ...(draft.error ? { composerError: draft.error } : {}),
      }));
      if (hydrated.storageUnavailable) {
        restoredDraftThreads.unshift({ ...newThread(1), storageUnavailable: true });
      }
      const recoveredSessions = recoveredDrafts.flatMap(({ info }) => info ? [info] : []);
      const persistedById = new Map([...data.sessions ?? [], ...recoveredSessions].map((info) => [info.id, info]));
      const persisted = [...persistedById.values()].map((info, index) => {
        const composer = storedSessionComposerDraft(info.id, remotePeer);
        return {
          id: info.id,
          label: t("sidekick.threadTitle", { index: index + 1 }),
          sessionId: info.id,
          info,
          draft: composer.draft,
          images: composer.images,
          count: info.sideMessageCount ?? 0,
        };
      }).reverse();
      setSideSessionCount(persisted.length);
      const recoveredActiveId = recoveredDrafts.find(({ threadId, info }) => threadId === activeIdRef.current && info)?.info?.id;
      // An in-memory empty draft is only a fallback: unreadable stored drafts must still block sending.
      const localDrafts = threadsRef.current.filter((thread) => !thread.info && !recoveredThreadIds.has(thread.id));
      const available = [...persisted, ...restoredDraftThreads];
      const preferredId = available.some((thread) => thread.id === activeIdRef.current)
        ? activeIdRef.current
        : recoveredActiveId ?? (hydrated.storageUnavailable ? restoredDraftThreads[0]?.id : undefined) ?? available[0]?.id
          ?? localDrafts.find((thread) => thread.id === activeIdRef.current)?.id ?? localDrafts[0]?.id;
      const preferredDraft = restoredDraftThreads.find((thread) => thread.id === preferredId)
        ?? localDrafts.find((thread) => thread.id === preferredId);
      setSelectedModel(preferredDraft?.provider && preferredDraft.modelId ? { provider: preferredDraft.provider, modelId: preferredDraft.modelId } : (defaultModelRef.current ?? null));
      setSelectedThinkingLevel(preferredDraft?.thinkingLevel ?? defaultThinkingLevelRef.current ?? "auto");
      const emptyThread = newThread(1);
      const nextActiveId = preferredId ?? emptyThread.id;
      const quoteTargetId = nextActiveId;
      const withPendingQuotes = <T extends SideThread>(thread: T): T => pendingQuotes.length && thread.id === quoteTargetId
        ? { ...thread, draft: pendingQuotes.reduce(appendSideQuote, thread.draft) }
        : thread;
      const quotedRestoredDraftThreads = restoredDraftThreads.map(withPendingQuotes);
      const quotedPersisted = persisted.map(withPendingQuotes);
      const quotedEmptyThread = withPendingQuotes(emptyThread);
      setThreads((previous) => {
        const previousById = new Map(previous.map((thread) => [thread.id, thread]));
        const restoredDraftIds = new Set(quotedRestoredDraftThreads.map((thread) => thread.id));
        const drafts = previous.filter((thread) => !thread.info && !recoveredThreadIds.has(thread.id) && !restoredDraftIds.has(thread.id)).map(withPendingQuotes);
        for (const restored of quotedRestoredDraftThreads) {
          if (!drafts.some((thread) => thread.id === restored.id)) drafts.push(restored);
        }
        const merged = quotedPersisted.map((thread) => ({
          ...thread,
          draft: previousById.get(thread.id)?.draft ?? thread.draft,
          images: previousById.get(thread.id)?.images ?? thread.images,
          ...(previousById.get(thread.id)?.operationKey ? { operationKey: previousById.get(thread.id)?.operationKey } : {}),
          ...(previousById.get(thread.id)?.operationFingerprint ? { operationFingerprint: previousById.get(thread.id)?.operationFingerprint } : {}),
          ...(previousById.get(thread.id)?.draftRevision ? { draftRevision: previousById.get(thread.id)?.draftRevision } : {}),
          ...(previousById.get(thread.id)?.imageStoreKey ? { imageStoreKey: previousById.get(thread.id)?.imageStoreKey } : {}),
          ...(previousById.get(thread.id)?.storageUnavailable ? { storageUnavailable: true } : {}),
          ...(previousById.get(thread.id)?.composerError ? { composerError: previousById.get(thread.id)?.composerError } : {}),
        }));
        const next = [...merged, ...drafts];
        return next.length ? next : [quotedEmptyThread];
      });
      activeIdRef.current = nextActiveId;
      hydrationReadyRef.current = true;
      setActiveId(nextActiveId);
      setDraftHydrationRevision((revision) => revision + 1);
    } catch (error) {
      if (!mountedRef.current || serial !== loadSerialRef.current) return;
      setLoadError(String(error));
      const pendingQuotes = consumePendingQuotes();
      const nextId = activeIdRef.current || threadsRef.current[0]?.id || undefined;
      if (nextId) {
        const nextThreads = threadsRef.current.map((thread) => thread.id === nextId && pendingQuotes.length
          ? { ...thread, draft: pendingQuotes.reduce(appendSideQuote, thread.draft) }
          : thread);
        setThreads(nextThreads);
        activeIdRef.current = nextId;
        setActiveId(nextId);
      } else {
        const thread = newThread(1);
        const nextThread = pendingQuotes.reduce((current, quote) => ({ ...current, draft: appendSideQuote(current.draft, quote) }), thread);
        setThreads([nextThread]);
        activeIdRef.current = nextThread.id;
        setActiveId(nextThread.id);
      }
      hydrationReadyRef.current = true;
    } finally {
      if (mountedRef.current && serial === loadSerialRef.current) setLoading(false);
    }
  }, [consumePendingQuotes, newThread, remotePeer, sessionId, t]);

  useEffect(() => {
    loadSerialRef.current += 1;
    hydrationReadyRef.current = false;
    pendingQuoteScopeRef.current = sideScopeKey;
    creationInFlightRef.current = null;
    quoteRejectionThreadRef.current = null;
    setThreads([]);
    knownDraftRevisionsRef.current.clear();
    draftPersistenceQueuesRef.current.clear();
    activeIdRef.current = "";
    setActiveId("");
    setSideSessionCount(0);
    setDraft("");
    setImages([]);
    setComposerFocusRequest(null);
    setComposerErrorState(null);
    setErrorPersistenceRevision(0);
    setBusyThreads(new Set());
    void loadSideSessions();
  }, [loadSideSessions, remotePeer, sessionId, sideScopeKey]);
  useEffect(() => { if (open) void loadSideSessions(); }, [loadSideSessions, open]);
  useEffect(() => { onCountChange?.(sideSessionCount); }, [onCountChange, sideSessionCount]);

  const activeThread = threads.find((thread) => thread.id === activeId) ?? threads[0] ?? null;
  useEffect(() => { activeIdRef.current = activeId; }, [activeId]);
  useEffect(() => {
    if (!activeThread) return;
    activeDraftHydratedRef.current = false;
    setDraft(activeThread.draft);
    setImages(activeThread.images);
    if (activeThread.provider && activeThread.modelId) setSelectedModel({ provider: activeThread.provider, modelId: activeThread.modelId });
    else setSelectedModel(defaultModel ?? null);
    setSelectedThinkingLevel(activeThread.thinkingLevel ?? defaultThinkingLevel ?? "auto");
  }, [activeThread?.id, draftHydrationRevision]);
  useEffect(() => {
    if (!activeThread) return;
    setComposerErrorState(activeThread.storageUnavailable
      ? "Browser storage for this Side question could not be restored safely. Enable browser storage before retrying."
      : activeThread.composerError ?? null);
  }, [activeThread?.id, activeThread?.composerError, activeThread?.storageUnavailable]); // Error updates must not rehydrate the active draft.
  useEffect(() => {
    if (!activeId) return;
    if (!activeDraftHydratedRef.current) {
      activeDraftHydratedRef.current = true;
      return;
    }
    draftRevisionRef.current += 1;
    setThreads((previous) => {
      const current = previous.find((thread) => thread.id === activeId);
      if (!current) return previous;
      const storedImages = images.map(({ data, mimeType }) => ({ data, mimeType }));
      if (current.info) {
        // Keep a submitted Side draft durable while the visible composer is
        // cleared; terminal send/recovery owns its cleanup.
        if (!busyThreads.has(activeId) || draft || storedImages.length) {
          setStoredSessionDraft(sessionDraftKey(current.info.id, remotePeer), { value: draft, images: storedImages });
        }
      } else if (!current.storageUnavailable && current.pendingQuestion === undefined && creationInFlightRef.current !== activeId) {
        const nextDraft: SavedSideDraft = {
          draft,
          images: storedImages,
          ...(current.composerError ? { error: current.composerError } : {}),
          ...(current.operationKey ? { operationKey: current.operationKey } : {}),
          ...(current.operationFingerprint ? { operationFingerprint: current.operationFingerprint } : {}),
          ...(typeof current.safeToRetry === "boolean" ? { safeToRetry: current.safeToRetry } : {}),
          ...(current.imageStoreKey ? { imageStoreKey: current.imageStoreKey } : {}),
          ...(selectedModel ? { provider: selectedModel.provider, modelId: selectedModel.modelId } : {}),
          ...(selectedThinkingLevel ? { thinkingLevel: selectedThinkingLevel } : {}),
          ...(current.fastMode ? { fastMode: current.fastMode } : {}),
        };
        if (!knownDraftRevisionsRef.current.has(activeId)) knownDraftRevisionsRef.current.set(activeId, current.draftRevision ?? null);
        void queueSideDraftPersistence(activeId, async (expectedDraftRevision) => ({
          ok: await writeStoredSideDraft(sessionId, remotePeer, activeId, nextDraft, { expectedDraftRevision }),
          draftRevision: persistedSideDraftRevision(nextDraft),
        }));
      }
      return previous.map((thread) => thread.id === activeId ? {
        ...thread,
        draft,
        images,
        ...(!thread.info && selectedModel ? { provider: selectedModel.provider, modelId: selectedModel.modelId } : {}),
        ...(!thread.info && selectedThinkingLevel ? { thinkingLevel: selectedThinkingLevel } : {}),
      } : thread);
    });
  }, [activeId, activeThread?.fastMode, busyThreads, draft, images, remotePeer, selectedModel, selectedThinkingLevel, sessionId]);

  // ChatWindow keeps this drawer mounted while closed; install before paint so its same-commit toolbar event cannot race the listener.
  useLayoutEffect(() => {
    const handleQuote = (event: Event) => {
      const detail = (event as CustomEvent<{ text?: unknown; sessionId?: unknown; remotePeer?: unknown }>).detail;
      if (typeof detail?.text !== "string" || !detail.text.trim()) return;
      if (typeof detail.sessionId === "string" && detail.sessionId !== sessionId) return;
      if (detail.remotePeer !== undefined && (typeof detail.remotePeer !== "string" ? null : detail.remotePeer) !== (remotePeer ?? null)) return;
      const text = detail.text;
      const activeThreadId = activeIdRef.current;
      if (activeThreadId && creationInFlightRef.current === activeThreadId) {
        quoteRejectionThreadRef.current = { scopeKey: sideScopeKey, threadId: activeThreadId };
        setThreadComposerError(activeThreadId, t("sidekick.quoteWhileSending"));
        return;
      }
      if (!hydrationReadyRef.current || !activeThreadId) {
        if (pendingQuoteScopeRef.current !== sideScopeKey) return;
        pendingQuotesRef.current.push(text);
      }
      setComposerFocusRequest(crypto.randomUUID());
      setDraft((current) => current ? `${current}\n\n${text}` : text);
    };
    window.addEventListener("pi-sidekick-quote", handleQuote);
    return () => window.removeEventListener("pi-sidekick-quote", handleQuote);
  }, [remotePeer, sessionId, setThreadComposerError, sideScopeKey, t]);

  useEffect(() => {
    if (!open || isRightPanelPlacement || typeof window === "undefined" || window.parent === window) return;
    const handleEmbeddedParentDismiss = (event: MessageEvent) => {
      if (event.source !== window.parent) return;
      const data = event.data as { type?: unknown } | null;
      if (data?.type === EMBEDDED_SIDEKICK_DISMISS_EVENT) onClose();
    };
    window.addEventListener("message", handleEmbeddedParentDismiss);
    return () => window.removeEventListener("message", handleEmbeddedParentDismiss);
  }, [isRightPanelPlacement, onClose, open]);
  useEffect(() => {
    if (!open || !expanded || typeof window === "undefined" || window.parent === window) return;
    if (sidekickPortalDocument() !== document) return;
    notifyEmbeddedModalState(true, "sidekick");
    return () => notifyEmbeddedModalState(false, "sidekick");
  }, [expanded, open]);
  useEffect(() => {
    if (!open || !expanded) return;
    const ownerWindow = sidekickPortalDocument()?.defaultView ?? window;
    const handleKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setExpanded(false); } };
    ownerWindow.addEventListener("keydown", handleKeyDown);
    return () => ownerWindow.removeEventListener("keydown", handleKeyDown);
  }, [expanded, open]);
  useEffect(() => {
    if (!open || isRightPanelPlacement) return;
    const ownerDocument = expanded ? sidekickPortalDocument() ?? document : document;
    const handleOutside = (event: PointerEvent) => {
      const target = event.target;
      if (target && typeof (target as Element).closest === "function" && (target as Element).closest("[data-sidekick-interaction]")) return;
      if (target && drawerRef.current?.contains(target as Node)) return;
      onClose();
    };
    ownerDocument.addEventListener("pointerdown", handleOutside);
    return () => ownerDocument.removeEventListener("pointerdown", handleOutside);
  }, [expanded, isRightPanelPlacement, onClose, open]);
  useEffect(() => {
    if (!open || !shouldPortalToTopbar || typeof document === "undefined") { setTopbarTarget(null); return; }
    const target = document.getElementById(SIDEKICK_TOPBAR_PORTAL_ID);
    if (target) { setTopbarTarget(target); return; }
    const frame = requestAnimationFrame(() => setTopbarTarget(document.getElementById(SIDEKICK_TOPBAR_PORTAL_ID)));
    return () => cancelAnimationFrame(frame);
  }, [open, shouldPortalToTopbar]);

  const queueSideDraftPersistence = (
    threadId: string,
    operation: (expectedDraftRevision: string | null) => Promise<QueuedSideDraftResult>,
    reportError = true,
  ): Promise<QueuedSideDraftResult> => {
    const queues = draftPersistenceQueuesRef.current;
    const known = knownDraftRevisionsRef.current;
    const previous = queues.get(threadId) ?? Promise.resolve({
      ok: true,
      draftRevision: known.has(threadId) ? known.get(threadId) ?? null : null,
    });
    const next = previous
      .catch(() => ({ ok: false, draftRevision: known.has(threadId) ? known.get(threadId) ?? null : null }))
      .then(async (previousResult) => {
        if (!previousResult.ok) return previousResult;
        const expectedDraftRevision = known.has(threadId) ? known.get(threadId) ?? null : null;
        try {
          const result = await operation(expectedDraftRevision);
          if (result.ok) {
            known.set(threadId, result.draftRevision);
            if (mountedRef.current) setThreads((previousThreads) => previousThreads.map((thread) => thread.id === threadId && !thread.info
              ? {
                ...thread,
                ...(result.draftRevision ? { draftRevision: result.draftRevision } : { draftRevision: undefined }),
                ...(result.operationKey ? { operationKey: result.operationKey } : {}),
              }
              : thread));
          } else if (mountedRef.current && reportError) {
            setThreadComposerError(threadId, "This Side draft changed in another tab or could not be saved safely. Your local input is still here; reload it or start a new topic before sending.");
          }
          return result;
        } catch {
          if (mountedRef.current && reportError) setThreadComposerError(threadId, "This Side draft could not be saved safely. Your local input is still here; reload it or start a new topic before sending.");
          return { ok: false, draftRevision: expectedDraftRevision };
        }
      });
    queues.set(threadId, next);
    next.then(() => {
      if (queues.get(threadId) === next) queues.delete(threadId);
    }, () => {
      if (queues.get(threadId) === next) queues.delete(threadId);
    });
    return next;
  };

  useEffect(() => {
    if (!errorPersistenceRevision) return;
    const scope = sideScopeKey;
    if (sideScopeRef.current !== scope) return;
    for (const thread of threads) {
      if (thread.info || thread.storageUnavailable || thread.pendingQuestion !== undefined) continue;
      const nextDraft: SavedSideDraft = {
        draft: thread.draft,
        images: thread.images.map(({ data, mimeType }) => ({ data, mimeType })),
        ...(thread.composerError ? { error: thread.composerError } : {}),
        ...(thread.operationKey ? { operationKey: thread.operationKey } : {}),
        ...(thread.operationFingerprint ? { operationFingerprint: thread.operationFingerprint } : {}),
        ...(typeof thread.safeToRetry === "boolean" ? { safeToRetry: thread.safeToRetry } : {}),
        ...(thread.imageStoreKey ? { imageStoreKey: thread.imageStoreKey } : {}),
        ...(thread.provider && thread.modelId ? { provider: thread.provider, modelId: thread.modelId } : {}),
        ...(thread.thinkingLevel ? { thinkingLevel: thread.thinkingLevel } : {}),
        ...(thread.fastMode ? { fastMode: thread.fastMode } : {}),
      };
      if (!knownDraftRevisionsRef.current.has(thread.id)) knownDraftRevisionsRef.current.set(thread.id, thread.draftRevision ?? null);
      void queueSideDraftPersistence(thread.id, async (expectedDraftRevision) => ({
        ok: await writeStoredSideDraft(sessionId, remotePeer, thread.id, nextDraft, { expectedDraftRevision }),
        draftRevision: persistedSideDraftRevision(nextDraft),
      }), false);
    }
  }, [errorPersistenceRevision]);

  const saveThreadDraft = (thread: SideThread, value: string, threadImages: SidekickImage[], model = selectedModel, thinking = selectedThinkingLevel) => {
    const storedImages = threadImages.map(({ data, mimeType }) => ({ data, mimeType }));
    if (thread.info) {
      setStoredSessionDraft(sessionDraftKey(thread.info.id, remotePeer), { value, images: storedImages });
      return;
    }
    if (thread.storageUnavailable) return;
    const nextDraft: SavedSideDraft = {
      draft: value,
      images: storedImages,
      ...(thread.composerError ? { error: thread.composerError } : {}),
      ...(thread.operationKey ? { operationKey: thread.operationKey } : {}),
      ...(thread.operationFingerprint ? { operationFingerprint: thread.operationFingerprint } : {}),
      ...(typeof thread.safeToRetry === "boolean" ? { safeToRetry: thread.safeToRetry } : {}),
      ...(thread.imageStoreKey ? { imageStoreKey: thread.imageStoreKey } : {}),
      ...(model ? { provider: model.provider, modelId: model.modelId } : {}),
      ...(thinking ? { thinkingLevel: thinking } : {}),
      ...(thread.fastMode ? { fastMode: thread.fastMode } : {}),
    };
    if (!knownDraftRevisionsRef.current.has(thread.id)) knownDraftRevisionsRef.current.set(thread.id, thread.draftRevision ?? null);
    void queueSideDraftPersistence(thread.id, async (expectedDraftRevision) => ({
      ok: await writeStoredSideDraft(sessionId, remotePeer, thread.id, nextDraft, { expectedDraftRevision }),
      draftRevision: persistedSideDraftRevision(nextDraft),
    }));
  };

  const selectThread = (id: string) => {
    if (id === activeId) return;
    const current = threads.find((thread) => thread.id === activeId);
    if (current && creationInFlightRef.current !== activeId) {
      saveThreadDraft(current, draft, images);
      setThreads((previous) => previous.map((thread) => thread.id === activeId ? {
        ...thread,
        draft,
        images,
        ...(!thread.info && selectedModel ? { provider: selectedModel.provider, modelId: selectedModel.modelId } : {}),
        ...(!thread.info && selectedThinkingLevel ? { thinkingLevel: selectedThinkingLevel } : {}),
      } : thread));
    }
    const next = threads.find((thread) => thread.id === id);
    activeIdRef.current = id;
    setActiveId(id);
    setDraft(next?.draft ?? "");
    setImages(next?.images ?? []);
    setSelectedModel(next?.provider && next.modelId ? { provider: next.provider, modelId: next.modelId } : (defaultModel ?? null));
    setSelectedThinkingLevel(next?.thinkingLevel ?? defaultThinkingLevel ?? "auto");
    setActiveComposerError(next?.composerError ?? null);
  };
  const createThread = () => {
    const base = newThread(threads.length + 1);
    knownDraftRevisionsRef.current.set(base.id, null);
    const thread = {
      ...base,
      ...(selectedModel ? { provider: selectedModel.provider, modelId: selectedModel.modelId } : {}),
      ...(selectedThinkingLevel ? { thinkingLevel: selectedThinkingLevel } : {}),
    };
    setThreads((previous) => [...previous, thread]);
    activeIdRef.current = thread.id;
    setActiveId(thread.id);
    setDraft("");
    setImages([]);
    setTimeout(() => document.querySelector<HTMLTextAreaElement>("[data-sidekick-composer] textarea")?.focus(), 0);
  };
  const closeThread = (event: React.MouseEvent, id: string) => {
    event.stopPropagation();
    if ((creating && creating === id) || creationInFlightRef.current === id) return;
    const closing = threads.find((thread) => thread.id === id);
    if (!closing) return;
    if (id === activeId) saveThreadDraft(closing, draft, images, selectedModel, selectedThinkingLevel);
    else saveThreadDraft(
      closing,
      closing.draft,
      closing.images,
      closing.provider && closing.modelId ? { provider: closing.provider, modelId: closing.modelId } : null,
      closing.thinkingLevel,
    );
    if (!closing.info) {
      if (!knownDraftRevisionsRef.current.has(id)) knownDraftRevisionsRef.current.set(id, closing.draftRevision ?? null);
      void queueSideDraftPersistence(id, async (expectedDraftRevision) => {
        const status = await clearStoredSideDraft(sessionId, remotePeer, id, { expectedDraftRevision });
        return { ok: status === "matched-cleared" || status === "absent", draftRevision: null, status };
      });
    }
    const remaining = threads.filter((thread) => thread.id !== id);
    if (!remaining.length) {
      const base = newThread(1);
      const thread = {
        ...base,
        ...(selectedModel ? { provider: selectedModel.provider, modelId: selectedModel.modelId } : {}),
        ...(selectedThinkingLevel ? { thinkingLevel: selectedThinkingLevel } : {}),
      };
      setThreads([thread]);
      activeIdRef.current = thread.id;
      setActiveId(thread.id);
      setDraft("");
      setImages([]);
      return;
    }
    setThreads(remaining);
    if (id === activeId) {
      const next = remaining[0];
      activeIdRef.current = next.id;
      setActiveId(next.id);
      setDraft(next.draft);
      setImages(next.images);
      setSelectedModel(next.provider && next.modelId ? { provider: next.provider, modelId: next.modelId } : (defaultModel ?? null));
      setSelectedThinkingLevel(next.thinkingLevel ?? defaultThinkingLevel ?? "auto");
      setActiveComposerError(next.composerError ?? null);
    }
  };
  const deleteThread = async (event: React.MouseEvent, id: string) => {
    event.stopPropagation();
    const thread = threads.find((item) => item.id === id);
    if (!thread) return;
    if (!thread.info) { closeThread(event, id); return; }
    if (!window.confirm(t("sidekick.deleteThreadConfirm", { label: thread.label }))) return;
    try {
      const response = await globalThis.fetch(sideSessionDeleteUrl(thread.info.id, remotePeer), { method: "DELETE" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      setSideSessionCount((count) => Math.max(0, count - 1));
      closeThread(event, id);
    } catch (error) {
      setThreadComposerError(id, String(error));
    }
  };
  const setBusy = useCallback((id: string, busy: boolean) => {
    setBusyThreads((previous) => {
      if (previous.has(id) === busy) return previous;
      const next = new Set(previous);
      if (busy) next.add(id); else next.delete(id);
      return next;
    });
  }, []);

  const createSideSession = async () => {
    const submittedMessage = draft;
    const submittedImages = images;
    const draftThreadId = activeThread?.id;
    if ((!submittedMessage.trim() && !submittedImages.length) || !activeThread || activeThread.info || creating || creationInFlightRef.current) return;
    if (activeThread.storageUnavailable) {
      setActiveComposerError("Browser storage for this Side question could not be restored safely. Enable browser storage before retrying.");
      return;
    }
    if (!draftThreadId) return;
    const requestScopeKey = sideDraftStorageKey(sessionId, remotePeer);
    const requestScopeIsCurrent = () => mountedRef.current && sideScopeRef.current === requestScopeKey;
    const restoreOptimisticCreation = () => {
      if (!requestScopeIsCurrent()) return;
      setThreads((previous) => previous.map((thread) => thread.id === draftThreadId ? {
        ...thread,
        draft: submittedMessage,
        images: submittedImages,
        pendingQuestion: undefined,
        pendingQuestionTimestamp: undefined,
        pendingImages: undefined,
      } : thread));
      if (activeIdRef.current === draftThreadId) {
        setDraft(submittedMessage);
        setImages(submittedImages);
      }
    };
    quoteRejectionThreadRef.current = null;
    if (activeThread.composerError) {
      setThreads((previous) => previous.map((thread) => thread.id === draftThreadId
        ? { ...thread, composerError: undefined }
        : thread));
    }
    if (activeIdRef.current === draftThreadId) setComposerErrorState(null);
    creationInFlightRef.current = draftThreadId;
    const body: Record<string, unknown> = {
      message: submittedMessage,
      ...(submittedImages.length ? { images: submittedImages.map(({ data, mimeType }) => ({ type: "image", data, mimeType })) } : {}),
      ...(selectedModel ? { provider: selectedModel.provider, modelId: selectedModel.modelId } : {}),
      ...(selectedThinkingLevel !== "auto" ? { thinkingLevel: selectedThinkingLevel } : {}),
      ...(activeThread.fastMode ? { fastMode: activeThread.fastMode } : {}),
    };
    const operationFingerprint = sideOperationFingerprint(body);
    if (activeThread.operationKey && activeThread.safeToRetry !== true && activeThread.operationFingerprint !== operationFingerprint) {
      creationInFlightRef.current = null;
      setActiveComposerError("The previous Side question result is unknown. Keep its original content and model to retry, or start a new topic.");
      return;
    }
    const candidateOperationKey = activeThread.operationKey && activeThread.operationFingerprint === operationFingerprint && activeThread.safeToRetry !== true
      ? activeThread.operationKey
      : crypto.randomUUID();
    const candidateDraft: SavedSideDraft = {
      draft: submittedMessage,
      images: submittedImages.map(({ data, mimeType }) => ({ data, mimeType })),
      operationKey: candidateOperationKey,
      operationFingerprint,
      ...(selectedModel ? { provider: selectedModel.provider, modelId: selectedModel.modelId } : {}),
      ...(selectedThinkingLevel ? { thinkingLevel: selectedThinkingLevel } : {}),
      ...(activeThread.fastMode ? { fastMode: activeThread.fastMode } : {}),
    };
    const candidateRequestBody = { ...body, idempotencyKey: candidateOperationKey };
    if (serializedBodyBytes(candidateRequestBody) > SIDE_PROXY_BODY_LIMIT_BYTES) {
      creationInFlightRef.current = null;
      setActiveComposerError("This Side question is larger than the 128 MiB transport limit. Remove an attachment before sending.");
      return;
    }
    if (!knownDraftRevisionsRef.current.has(draftThreadId)) knownDraftRevisionsRef.current.set(draftThreadId, activeThread.draftRevision ?? null);
    if (requestScopeIsCurrent()) {
      const pendingImages = submittedImages.map((image) => ({ ...image }));
      setThreads((previous) => previous.map((thread) => thread.id === draftThreadId ? {
        ...thread,
        draft: "",
        images: [],
        pendingQuestion: submittedMessage,
        pendingQuestionTimestamp: Date.now(),
        pendingImages,
        composerError: undefined,
      } : thread));
      if (activeIdRef.current === draftThreadId) {
        setDraft("");
        setImages([]);
      }
    }
    setCreating(draftThreadId);
    const releasePending = () => {
      if (creationInFlightRef.current === draftThreadId) creationInFlightRef.current = null;
      clearQuoteRejectionForThread(draftThreadId, requestScopeKey);
      if (mountedRef.current) setCreating((current) => current === draftThreadId ? null : current);
    };
    let reservation: QueuedSideDraftResult;
    try {
      reservation = await queueSideDraftPersistence(draftThreadId, async (expectedDraftRevision) => {
        const result = await reserveStoredSideDraftOperation(sessionId, remotePeer, draftThreadId, candidateDraft, candidateOperationKey, {
          expectedDraftRevision,
          ...(activeThread.operationKey ? { expectedOperationKey: activeThread.operationKey } : {}),
          ...(activeThread.operationFingerprint ? { expectedOperationFingerprint: activeThread.operationFingerprint } : {}),
          ...(activeThread.safeToRetry === true ? { forceNew: true } : {}),
        });
        return result
          ? { ok: true, draftRevision: result.draftRevision, operationKey: result.operationKey }
          : { ok: false, draftRevision: expectedDraftRevision, status: "storage-error" };
      });
    } catch (error) {
      const current = threadsRef.current.find((thread) => thread.id === draftThreadId);
      if (requestScopeIsCurrent() && current) setThreadComposerError(draftThreadId, error instanceof Error ? error.message : String(error));
      restoreOptimisticCreation();
      releasePending();
      return;
    }
    if (!reservation.ok || !reservation.operationKey) {
      if (requestScopeIsCurrent() && threadsRef.current.some((thread) => thread.id === draftThreadId)) {
        setThreadComposerError(draftThreadId, "This Side draft changed in another tab or could not be saved safely. Keep your local input, reload the draft, or start a new topic; enable browser storage and storage locking before sending.");
      }
      restoreOptimisticCreation();
      releasePending();
      return;
    }
    const operationKey = reservation.operationKey;
    const requestBody = { ...body, idempotencyKey: operationKey };
    const storedDraft: SavedSideDraft = { ...candidateDraft, operationKey };
    const requestDraftIsMounted = () => {
      if (!requestScopeIsCurrent()) return false;
      const current = threadsRef.current.find((thread) => thread.id === draftThreadId);
      return Boolean(current && !current.info && (!current.operationKey || current.operationKey === operationKey)
        && ((current.draft === submittedMessage && sameSideImages(current.images, submittedImages))
          || (current.pendingQuestion === submittedMessage && sameSideImages(current.pendingImages ?? [], submittedImages))));
    };
    const canReportCreationFailure = () => {
      if (!requestDraftIsMounted()) return false;
      const snapshot = readStoredSideDraftStore(sessionId, remotePeer);
      if (snapshot.storageUnavailable) return true;
      const current = snapshot.entries.find((entry) => entry.threadId === draftThreadId);
      return current?.draft.operationKey === operationKey && current.draft.operationFingerprint === operationFingerprint;
    };
    let failurePersistenceAttempted = false;
    let failurePersistenceSucceeded = false;
    const persistCreationFailure = async (message: string, safeToRetry: boolean) => {
      failurePersistenceAttempted = true;
      const failedDraft: SavedSideDraft = {
        ...storedDraft,
        error: message,
        ...(safeToRetry ? { safeToRetry: true } : { safeToRetry: undefined }),
      };
      try {
        const result = await queueSideDraftPersistence(draftThreadId, async (expectedDraftRevision) => ({
          ok: await writeStoredSideDraft(sessionId, remotePeer, draftThreadId, failedDraft, {
            expectedOperationKey: operationKey,
            expectedOperationFingerprint: operationFingerprint,
            expectedDraftRevision,
            preserveImageStoreKey: true,
          }),
          draftRevision: persistedSideDraftRevision(failedDraft),
        }), false);
        failurePersistenceSucceeded = result.ok;
      } catch {
        failurePersistenceSucceeded = false;
      }
      return failurePersistenceSucceeded;
    };
    if (!mountedRef.current) {
      releasePending();
      return;
    }
    if (requestScopeIsCurrent()) setThreads((previous) => previous.map((thread) => thread.id === draftThreadId
      ? { ...thread, operationKey, operationFingerprint, safeToRetry: undefined, provider: selectedModel?.provider, modelId: selectedModel?.modelId, thinkingLevel: selectedThinkingLevel }
      : thread));
    let postWasAttempted = false;
    let finalizationError = false;
    try {
      postWasAttempted = true;
      const response = await globalThis.fetch(sideSessionCreateUrl(sessionId, remotePeer), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody),
      });
      const data = await response.json().catch(() => ({})) as { sessionId?: string; info?: SideSessionInfo; error?: string; safeToRetry?: boolean };
      const info = data.info;
      if (!response.ok || !data.sessionId || !info || info.id !== data.sessionId || info.relation?.kind !== "side" || !info.sideFirstEntryId || (info.sideMessageCount ?? 0) < 1) {
        const safeToRetry = !response.ok && data.safeToRetry === true;
        if (requestDraftIsMounted()) setThreads((previous) => previous.map((thread) => thread.id === draftThreadId
          ? { ...thread, safeToRetry: safeToRetry ? true : undefined }
          : thread));
        await persistCreationFailure(data.error ?? `HTTP ${response.status}`, safeToRetry);
        throw new Error(data.error ?? `HTTP ${response.status}`);
      }
      const cleared = await queueSideDraftPersistence(draftThreadId, async (expectedDraftRevision) => {
        const status = await clearStoredSideDraft(sessionId, remotePeer, draftThreadId, {
          expectedOperationKey: operationKey,
          expectedOperationFingerprint: operationFingerprint,
          expectedDraftRevision,
        });
        return {
          ok: status === "matched-cleared" || status === "absent",
          draftRevision: null,
          status,
        };
      });
      if (!cleared.ok) {
        finalizationError = true;
        if (cleared.status === "conflict") throw new Error("The Side question completed, but this draft changed in another tab; its local identity was kept for recovery.");
        throw new Error("The Side question completed, but its local identity could not be cleared safely.");
      }
      if (!requestScopeIsCurrent()) return;
      const existing = threadsRef.current.find((thread) => thread.info?.id === info.id || thread.sessionId === info.id);
      const mergedIntoExisting = Boolean(existing && existing.id !== draftThreadId);
      setThreads((previous) => {
        const alreadyPersisted = previous.find((thread) => thread.info?.id === info.id || thread.sessionId === info.id);
        if (alreadyPersisted && alreadyPersisted.id !== draftThreadId) {
          return previous.filter((thread) => thread.id !== draftThreadId).map((thread) => thread.id === alreadyPersisted.id
            ? { ...thread, sessionId: info.id, info, count: info.sideMessageCount ?? thread.count }
            : thread);
        }
        return previous.map((thread) => thread.id === draftThreadId
          ? { ...thread, id: info.id, sessionId: info.id, info, draft: "", images: [], pendingQuestion: undefined, pendingQuestionTimestamp: undefined, pendingImages: undefined, count: info.sideMessageCount ?? 1, operationKey: undefined, operationFingerprint: undefined, safeToRetry: undefined }
          : thread);
      });
      const wasActive = activeIdRef.current === draftThreadId;
      if (wasActive) {
        const nextId = mergedIntoExisting ? existing!.id : info.id;
        const nextThread = mergedIntoExisting ? existing : null;
        activeIdRef.current = nextId;
        if (mergedIntoExisting) setActiveId(existing!.id);
        else setActiveId(info.id);
        setDraft(nextThread?.draft ?? "");
        setImages(nextThread?.images ?? []);
      }
      if (!mergedIntoExisting) setSideSessionCount((count) => count + 1);
    } catch (error) {
      if (postWasAttempted && !failurePersistenceAttempted) {
        await persistCreationFailure(error instanceof Error ? error.message : String(error), false);
      }
      const message = error instanceof Error ? error.message : String(error);
      const visibleMessage = failurePersistenceAttempted && !failurePersistenceSucceeded && !finalizationError
        ? `${message} The failure could not be saved safely; keep this draft open and verify browser storage before retrying.`
        : message;
      const canReport = !finalizationError && canReportCreationFailure();
      restoreOptimisticCreation();
      if (canReport || (finalizationError && requestScopeIsCurrent())) setThreadComposerError(draftThreadId, visibleMessage);
    } finally {
      releasePending();
    }
  };

  const activeThreadId = activeThread?.id;
  const handleActiveBusyChange = useCallback((busy: boolean) => {
    if (activeThreadId) setBusy(activeThreadId, busy);
  }, [activeThreadId, setBusy]);

  const promoteActiveSideSession = async () => {
    const thread = activeThread;
    if (!thread?.info || promoting || busyThreads.has(thread.id)) return;
    setPromoting(true);
    setActiveComposerError(null);
    try {
      const response = await globalThis.fetch(sideSessionForkUrl(thread.info.id, remotePeer), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ promote: true }),
      });
      const data = await response.json().catch(() => ({})) as { sessionId?: string; sessionPath?: string; error?: string };
      if (!response.ok || !data.sessionId) throw new Error(data.error ?? `HTTP ${response.status}`);
      onClose();
      onSessionForked?.({ newSessionId: data.sessionId, newSessionPath: data.sessionPath });
    } catch (error) {
      setActiveComposerError(error instanceof Error ? error.message : String(error));
    } finally {
      setPromoting(false);
    }
  };

  const activeSideBusy = activeThread ? busyThreads.has(activeThread.id) : false;
  const canPromote = Boolean(activeThread?.info && (activeThread.info.sideMessageCount ?? 0) > 0 && !activeSideBusy);
  const activeModel = activeThread?.info ? null : selectedModel;
  const sideModel = modelList?.find((entry) => entry.provider === activeModel?.provider && entry.id === activeModel?.modelId);
  const inheritsParentModel = activeModel?.provider === defaultModel?.provider && activeModel?.modelId === defaultModel?.modelId;
  const draftSpeed = fastModeStatusForCapabilities(activeThread?.fastMode ?? (inheritsParentModel ? defaultFastMode?.mode : undefined) ?? "default", {
    supported: sideModel?.fastModeSupported ?? (inheritsParentModel && defaultFastMode?.supported === true),
    ultrafastSupported: sideModel?.ultrafastSupported ?? (inheritsParentModel && defaultFastMode?.ultrafastSupported === true),
    defaultMode: sideModel?.responseSpeedDefault ?? (inheritsParentModel ? defaultFastMode?.defaultMode : undefined),
  });
  const headerThreads = threads.map((thread, index) => ({ id: thread.id, label: thread.label || `${index + 1}`, count: thread.count }));
  const headerElement = <SidekickHeader threads={headerThreads} activeThreadId={activeThread?.id ?? ""} busyThreads={busyThreads} pendingThreadIds={creating ? new Set([creating]) : undefined} mainBusy={mainBusy} expanded={expanded} rightPanel={isRightPanelPlacement} canFork={canPromote} isForking={promoting} isPortal={Boolean(shouldPortalToTopbar && topbarTarget)} onSelect={selectThread} onCloseThread={closeThread} onDelete={(event, id) => void deleteThread(event, id)} onCreate={createThread} onFork={() => void promoteActiveSideSession()} onExpand={() => setExpanded((value) => !value)} onClose={onClose} />;
  const activeContent = activeThread?.info ? (
    <SideSessionThread
      key={activeThread.info.id}
      isCurrent={() => activeIdRef.current === activeThread?.id}
      info={activeThread.info}
      onInfoChange={(info) => setThreads((previous) => previous.map((thread) => thread.id === activeThread.id ? { ...thread, info, count: info.sideMessageCount ?? thread.count } : thread))}
      draft={draft}
      setDraft={setDraft}
      focusRequest={composerFocusRequest}
      images={images}
      setImages={setImages}
      composerError={composerError}
      setComposerError={setActiveComposerError}
      remotePeer={remotePeer}
      onQuoteToComposer={onQuoteToComposer}
      onBusyChange={handleActiveBusyChange}
    />
  ) : (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0, background: "var(--bg-panel)" }}>
      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "14px 14px" }}>
        {activeThread?.pendingQuestion !== undefined && creating === activeThread.id
          ? <PendingSideQuestion question={activeThread.pendingQuestion} timestamp={activeThread.pendingQuestionTimestamp} images={activeThread.pendingImages ?? []} />
          : <HowItWorks />}
      </div>
      <SidekickComposer
        draft={draft}
        setDraft={setDraft}
        focusRequest={composerFocusRequest}
        images={images}
        setImages={setImages}
        error={composerError}
        onError={setActiveComposerError}
        onSend={() => void createSideSession()}
        disabled={creating === activeThread?.id}
        modelList={modelList}
        modelNames={modelNames}
        currentModel={activeModel}
        remotePeer={remotePeer}
        thinkingLevels={modelThinkingLevels}
        thinkingLevel={selectedThinkingLevel}
        fastMode={draftSpeed}
        onFastModeChange={(mode) => {
          if (activeThread?.operationKey && activeThread.safeToRetry !== true) {
            setActiveComposerError(t("sidekick.speedChangeUnknown"));
            return;
          }
          setThreads((previous) => previous.map((thread) => thread.id === activeId && !thread.info ? { ...thread, fastMode: mode } : thread));
        }}
        onModelChange={(provider, modelId) => {
          const unresolved = activeThread?.operationKey && activeThread.safeToRetry !== true;
          if (unresolved) {
            setActiveComposerError("The previous Side question result is unknown. Keep its original model to retry, or start a new topic.");
            return;
          }
          const target = modelList?.find((model) => model.provider === provider && model.id === modelId);
          const retainedSpeed = allowsResponseSpeed(draftSpeed.mode, target) ? draftSpeed.mode : "default";
          setSelectedModel({ provider, modelId });
          setThreads((previous) => previous.map((thread) => thread.id === activeId && !thread.info
            ? { ...thread, ...(thread.operationKey ? { safeToRetry: true } : { operationKey: undefined, operationFingerprint: undefined, safeToRetry: undefined }), provider, modelId,
                fastMode: retainedSpeed }
            : thread));
        }}
        onThinkingChange={(level) => {
          const unresolved = activeThread?.operationKey && activeThread.safeToRetry !== true;
          if (unresolved) {
            setActiveComposerError("The previous Side question result is unknown. Keep its original thinking level to retry, or start a new topic.");
            return;
          }
          setSelectedThinkingLevel(level);
          setThreads((previous) => previous.map((thread) => thread.id === activeId && !thread.info
            ? { ...thread, ...(thread.operationKey ? { safeToRetry: true } : { operationKey: undefined, operationFingerprint: undefined, safeToRetry: undefined }), thinkingLevel: level }
            : thread));
        }}
      />
    </div>
  );

  const resolvedTopbarTarget = topbarTarget ?? (typeof document !== "undefined" && shouldPortalToTopbar ? document.getElementById(SIDEKICK_TOPBAR_PORTAL_ID) : null);
  const isPortaled = Boolean(shouldPortalToTopbar && resolvedTopbarTarget);
  const drawer = <div ref={drawerRef} data-sidekick-drawer="true" className="chat-content" role={expanded ? "dialog" : "complementary"} aria-modal={expanded ? true : undefined} aria-label={t("sidekick.title")} style={{ ...(isRightPanelPlacement ? { position: "relative", width: "100%", height: "100%", minWidth: 0, border: 0, boxShadow: "none", zIndex: 1 } : expanded ? { position: "relative", width: "min(1120px, calc(100vw - 28px))", height: "min(88vh, calc(100dvh - 36px))", maxWidth: "calc(100vw - 28px)", maxHeight: "calc(100dvh - 36px)", border: "1px solid var(--border)", borderRadius: 10, boxShadow: "0 24px 64px rgba(0,0,0,0.36)", zIndex: 1 } : { position: "absolute", top: 0, right: 0, bottom: 0, width: SIDEKICK_WIDTH, maxWidth: "94vw", borderLeft: "1px solid var(--border)", boxShadow: "-4px 0 24px rgba(0,0,0,0.18)", zIndex: 55 }), background: "var(--bg-panel)", display: "flex", flexDirection: "column", minHeight: 0, overflow: "hidden", fontSize: 12, color: "var(--text)" }}>
    {!isPortaled && headerElement}
    {loading && !activeThread ? <div style={{ padding: 20, color: "var(--text-dim)", textAlign: "center" }}>{t("i18n.loading")}</div> : loadError && !activeThread ? <div role="alert" style={{ padding: 16, color: "#dc2626", fontSize: 12 }}>{loadError}</div> : <div style={{ flex: 1, minHeight: 0 }}>{activeContent}</div>}
  </div>;

  if (!open) return null;
  const topbarPortal = isPortaled && resolvedTopbarTarget ? createPortal(headerElement, resolvedTopbarTarget) : null;
  const portalDocument = sidekickPortalDocument();
  if (isRightPanelPlacement) {
    const target = typeof document !== "undefined" ? document.getElementById(rightPanelTargetId) : null;
    return target ? <>{topbarPortal}{createPortal(drawer, target)}</> : null;
  }
  if (!expanded || !portalDocument?.body) return <>{topbarPortal}{drawer}</>;
  return <>{topbarPortal}{createPortal(<div role="presentation" style={{ position: "fixed", inset: 0, zIndex: 9999, background: "rgba(0,0,0,0.5)", backdropFilter: "blur(2px)", display: "flex", alignItems: "center", justifyContent: "center", padding: "env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)" }}>{drawer}</div>, portalDocument.body)}</>;
}
