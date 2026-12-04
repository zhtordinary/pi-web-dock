import { NextResponse } from "next/server";
import { existsSync, unlinkSync } from "node:fs";
import {
  attachSessionProjectInfo,
  cacheSessionPath,
  getSessionEntries,
  invalidateSessionListCache,
  invalidateSessionPathCache,
  listAllSessions,
  mergeSessionLists,
  readLatestSessionEntryId,
  resolveSessionPath,
} from "@/lib/session-reader";
import { scanSessionFileInfo } from "@/lib/session-list-scanner";
import { getRpcSession, getRpcSessionInfos, startRpcSession, type AgentSessionWrapper } from "@/lib/rpc-manager";
import { createSideSession, SessionForkError } from "@/lib/session-fork";
import { SIDE_SESSION_NAME, sideChatNameFromText } from "@/lib/session-family";
import {
  sideFirstMessageEntryId,
  sideUserMessageCount,
} from "@/lib/side-session";
import { invalidateSessionReadCache } from "@/lib/session-read-cache";
import { clearSessionCaches } from "@/lib/session-caches";
import { assertSessionFileExecutable } from "@/lib/session-archive";
import { validateAgentImages } from "@/lib/image-attachments";
import { parseFastModeSelection, type FastModeSelection } from "@/lib/fast-mode";
import { localDeviceId } from "@/lib/activity-peers";
import { LIVE_EVENT_BOOT_ID } from "@/lib/live-agent-events";
import {
  controlRequestFingerprint,
  readControlReceipt,
  reserveControlReceipt,
  updateControlReceipt,
  validateControlIdempotencyKey,
  type ReaderControlReceipt,
} from "@/lib/reader-control-receipts";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import type { SessionInfo } from "@/lib/types";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };
const SIDE_FIRST_MESSAGE_TIMEOUT_MS = 15_000;
const SIDE_QUESTION_OPERATION = "side_question";
const SIDE_RECEIPT_CWD = "side-question";
const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

type ConcreteThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

type SideImage = { type: "image"; data: string; mimeType: string };
type SideReceiptBinding = { sessionId: string; sessionPath: string };

type SideCreateBody = {
  message?: unknown;
  /** Backward-compatible spelling for non-UI callers. */
  prompt?: unknown;
  images?: unknown;
  provider?: unknown;
  modelId?: unknown;
  thinkingLevel?: unknown;
  fastMode?: unknown;
  name?: unknown;
  idempotencyKey?: unknown;
};

export type SideSessionInfo = SessionInfo & {
  sideFirstEntryId: string | null;
  sideMessageCount: number;
};

function refusal(status: number, code: string, error: string, details: Record<string, unknown> = {}): NextResponse {
  return NextResponse.json({ error, code, safeToRetry: false, ...details }, { status, headers: NO_STORE });
}

function decorateSideSession(session: SessionInfo): SideSessionInfo {
  let firstEntryId: string | null = null;
  let messageCount = 0;
  try {
    const entries = getSessionEntries(session.path);
    firstEntryId = sideFirstMessageEntryId(entries);
    messageCount = sideUserMessageCount(entries);
  } catch {
    // A session can disappear between the list scan and this decoration pass.
  }
  return { ...session, sideFirstEntryId: firstEntryId, sideMessageCount: messageCount };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseSideBody(value: unknown): { message: string; images?: SideImage[]; provider?: string; modelId?: string; thinkingLevel?: ConcreteThinkingLevel; fastMode?: FastModeSelection; name: string; idempotencyKey: string } {
  if (!isRecord(value)) throw Object.assign(new Error("Request body must be a JSON object"), { code: "invalid-request" });
  const body = value as SideCreateBody;
  let idempotencyKey: string;
  try {
    idempotencyKey = validateControlIdempotencyKey(body.idempotencyKey);
  } catch (error) {
    throw Object.assign(new Error(error instanceof Error ? error.message : "idempotencyKey is invalid"), { code: "invalid-idempotency-key" });
  }
  const hasMessage = Object.hasOwn(body, "message");
  const hasPrompt = Object.hasOwn(body, "prompt");
  if (hasMessage && hasPrompt && body.message !== body.prompt) {
    throw Object.assign(new Error("message and prompt must match"), { code: "invalid-request" });
  }
  const rawMessage = hasMessage ? body.message : body.prompt;
  if (rawMessage !== undefined && typeof rawMessage !== "string") {
    throw Object.assign(new Error("message must be a string"), { code: "invalid-request" });
  }
  const message = typeof rawMessage === "string" ? rawMessage.trim() : "";

  let images: SideImage[] | undefined;
  if (body.images !== undefined) {
    if (!Array.isArray(body.images)) {
      throw Object.assign(new Error("images must be an array"), { code: "invalid-request" });
    }
    const error = validateAgentImages(body.images.map((image) => ({
      ...(isRecord(image) ? image : {}),
      type: isRecord(image) && image.type === undefined ? "image" : isRecord(image) ? image.type : undefined,
    })));
    if (error) throw Object.assign(new Error(error), { code: "invalid-images" });
    images = body.images.map((image) => {
      const record = image as { data: string; mimeType: string };
      return { type: "image", data: record.data, mimeType: record.mimeType };
    });
  }
  if (!message && !images?.length) {
    throw Object.assign(new Error("A side question must contain text or at least one image"), { code: "empty-prompt" });
  }

  const hasProvider = body.provider !== undefined;
  const hasModelId = body.modelId !== undefined;
  if (hasProvider !== hasModelId) {
    throw Object.assign(new Error("provider and modelId must be provided together"), { code: "model-pair-required" });
  }
  let provider: string | undefined;
  let modelId: string | undefined;
  if (hasProvider && hasModelId) {
    if (typeof body.provider !== "string" || typeof body.modelId !== "string") {
      throw Object.assign(new Error("provider and modelId must be strings"), { code: "invalid-model" });
    }
    provider = body.provider.trim();
    modelId = body.modelId.trim();
    if (!provider || !modelId || provider.length > 256 || modelId.length > 256 || /[\x00-\x1f\x7f]/.test(provider) || /[\x00-\x1f\x7f]/.test(modelId)) {
      throw Object.assign(new Error("provider and modelId are invalid"), { code: "invalid-model" });
    }
  }

  let thinkingLevel: ConcreteThinkingLevel | undefined;
  if (body.thinkingLevel !== undefined) {
    if (typeof body.thinkingLevel !== "string") {
      throw Object.assign(new Error("thinkingLevel is invalid"), { code: "invalid-thinking-level" });
    }
    const normalized = body.thinkingLevel.trim();
    if (normalized !== "auto" && !THINKING_LEVELS.has(normalized)) {
      throw Object.assign(new Error("Invalid thinkingLevel"), { code: "invalid-thinking-level" });
    }
    if (normalized !== "auto") thinkingLevel = normalized as ConcreteThinkingLevel;
  }

  const fastMode = parseFastModeSelection(body.fastMode);
  if (body.fastMode !== undefined && !fastMode) {
    throw Object.assign(new Error("Invalid response speed"), { code: "invalid-speed" });
  }
  const requestedName = typeof body.name === "string" ? body.name.trim() : "";
  const name = sideChatNameFromText(requestedName || message) ?? SIDE_SESSION_NAME;
  return {
    message,
    ...(images ? { images } : {}),
    ...(provider ? { provider } : {}),
    ...(modelId ? { modelId } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(fastMode ? { fastMode } : {}),
    name,
    idempotencyKey,
  };
}

function durableSidePrompt(path: string): { sideFirstEntryId: string; sideMessageCount: number } | null {
  if (!existsSync(path)) return null;
  try {
    const entries = getSessionEntries(path);
    const sideFirstEntryId = sideFirstMessageEntryId(entries);
    const sideMessageCount = sideUserMessageCount(entries);
    return sideFirstEntryId && sideMessageCount >= 1 ? { sideFirstEntryId, sideMessageCount } : null;
  } catch {
    return null;
  }
}

/** Wait for the SDK's message_end persistence boundary, not for model output. */
async function waitForDurableSidePrompt(wrapper: AgentSessionWrapper, path: string): Promise<{ sideFirstEntryId: string; sideMessageCount: number }> {
  const immediate = durableSidePrompt(path);
  if (immediate) return immediate;

  return new Promise((resolve, reject) => {
    let finished = false;
    let unsubscribe: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let poll: ReturnType<typeof setInterval> | undefined;
    const finish = (callback: () => void) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      if (poll) clearInterval(poll);
      unsubscribe?.();
      callback();
    };
    const check = () => {
      const durable = durableSidePrompt(path);
      if (durable) finish(() => resolve(durable));
    };
    unsubscribe = wrapper.onEvent((event) => {
      if (event.type === "message_end" && event.message && typeof event.message === "object" && (event.message as { role?: unknown }).role === "user") {
        queueMicrotask(check);
      }
    });
    timer = setTimeout(() => finish(() => reject(new Error("The side question was not persisted"))), SIDE_FIRST_MESSAGE_TIMEOUT_MS);
    timer.unref?.();
    poll = setInterval(check, 25);
    poll.unref?.();
    check();
  });
}

async function readCreatedSideInfo(sessionId: string, path: string, parentSessionId: string): Promise<SideSessionInfo> {
  const scanned = await scanSessionFileInfo(path);
  if (!scanned || scanned.id !== sessionId) throw new Error("The created side session could not be read");
  const decorated = decorateSideSession({
    path: scanned.path,
    id: scanned.id,
    cwd: scanned.cwd,
    ...(scanned.name ? { name: scanned.name } : {}),
    created: scanned.created.toISOString(),
    modified: scanned.modified.toISOString(),
    messageCount: scanned.messageCount,
    firstMessage: scanned.firstMessage,
    parentSessionId,
    relation: { kind: "side", parentSessionId },
    transient: false,
  });
  if (!decorated.sideFirstEntryId || decorated.sideMessageCount < 1) {
    throw new Error("The side question was not persisted");
  }
  return decorated;
}

function sideReceiptBinding(receipt: ReaderControlReceipt): SideReceiptBinding | null {
  if (!isRecord(receipt.response)
    || typeof receipt.response.sessionId !== "string"
    || typeof receipt.response.sessionPath !== "string"
    || !receipt.response.sessionId
    || !receipt.response.sessionPath) return null;
  return { sessionId: receipt.response.sessionId, sessionPath: receipt.response.sessionPath };
}

function sideReceiptResponse(binding: SideReceiptBinding): SideReceiptBinding {
  // Keep prompt text, images, provider credentials, and model responses out of
  // the durable receipt. The transcript remains the only content store.
  return { sessionId: binding.sessionId, sessionPath: binding.sessionPath };
}

function sideQuestionFingerprint(parentSessionId: string, parsed: ReturnType<typeof parseSideBody>): string {
  return controlRequestFingerprint({
    operation: SIDE_QUESTION_OPERATION,
    parentSessionId,
    message: parsed.message,
    images: parsed.images ?? [],
    provider: parsed.provider ?? null,
    modelId: parsed.modelId ?? null,
    thinkingLevel: parsed.thinkingLevel ?? null,
    ...(parsed.fastMode ? { fastMode: parsed.fastMode } : {}),
    name: parsed.name,
  });
}

async function replaySideReservation(
  reservation: Awaited<ReturnType<typeof reserveControlReceipt>>,
  parentSessionId: string,
): Promise<NextResponse> {
  const receipt = reservation.receipt;
  if (reservation.conflict || receipt.outcome === "conflict") {
    return refusal(409, "idempotency_conflict", "This idempotency key is already bound to different Side question content");
  }
  if (receipt.outcome === "accepted" || receipt.outcome === "running") {
    return NextResponse.json({
      error: "The Side question is still being processed; do not submit it again",
      code: "side-question-in-progress",
      outcome: receipt.outcome,
      retryable: false,
    }, { status: 202, headers: NO_STORE });
  }
  if (receipt.outcome === "unknown") {
    return refusal(409, "side-question-unknown", "The previous Side question result is unknown; inspect the existing Side before retrying");
  }
  if (receipt.outcome === "failed" || receipt.outcome === "aborted") {
    const safeToRetry = receipt.outcome === "failed" && receipt.safeToRetry === true;
    return refusal(409, receipt.error?.code ?? "side-question-failed", receipt.error?.message ?? "The previous Side question was not accepted", {
      safeToRetry,
      ...(safeToRetry ? { retryWithNewIdempotencyKey: true } : {}),
    });
  }
  const binding = sideReceiptBinding(receipt);
  if (!binding || binding.sessionId === parentSessionId) {
    return refusal(503, "side-question-replay-unavailable", "The durable Side question binding is unavailable; do not retry with the same content automatically");
  }
  try {
    const info = await readCreatedSideInfo(binding.sessionId, binding.sessionPath, parentSessionId);
    return NextResponse.json({
      sessionId: binding.sessionId,
      sessionPath: binding.sessionPath,
      parentSessionId,
      relation: { kind: "side", parentSessionId },
      info,
      sideFirstEntryId: info.sideFirstEntryId,
      sideMessageCount: info.sideMessageCount,
      replayed: true,
    }, { headers: NO_STORE });
  } catch (error) {
    console.error("[pi-web] durable Side replay could not be read:", error instanceof Error ? error.message : error);
    return refusal(503, "side-question-replay-unavailable", "The durable Side question could not be read; do not create another Side automatically");
  }
}

type SideCleanupResult =
  | { outcome: "removed" }
  | { outcome: "durable" }
  | { outcome: "unknown"; message: string };

async function cleanupCreatedSideSession(sessionId: string, path: string): Promise<SideCleanupResult> {
  const invalidate = () => {
    invalidateSessionReadCache(path);
    invalidateSessionPathCache(sessionId);
    clearSessionCaches(sessionId);
    invalidateSessionListCache();
  };
  try {
    const runtime = getRpcSession(sessionId);
    if (runtime?.isAlive() || runtime?.isShuttingDown()) {
      try {
        await runtime.shutdown();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error("[pi-web] rejected Side runtime cleanup is unknown:", message);
        return { outcome: "unknown", message: "The rejected Side runtime could not be closed safely" };
      }
      const remaining = getRpcSession(sessionId);
      if (remaining?.isAlive() || remaining?.isShuttingDown()) {
        return { outcome: "unknown", message: "The rejected Side runtime is still registered or shutting down" };
      }
    }
    if (!existsSync(path)) return { outcome: "removed" };
    let entries;
    try {
      entries = getSessionEntries(path);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("[pi-web] rejected Side file cleanup is unknown:", message);
      return { outcome: "unknown", message: "The rejected Side file could not be read safely" };
    }
    // A shutdown can flush a prompt accepted immediately before the failure.
    // Never delete a file once its own user boundary is observable.
    if (sideFirstMessageEntryId(entries)) return { outcome: "durable" };
    try {
      unlinkSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { outcome: "removed" };
      const message = error instanceof Error ? error.message : String(error);
      console.error("[pi-web] rejected Side file removal is unknown:", message);
      return { outcome: "unknown", message: "The rejected Side file could not be removed safely" };
    }
    if (existsSync(path)) return { outcome: "unknown", message: "The rejected Side file still exists after removal" };
    return { outcome: "removed" };
  } finally {
    // Stale caches can hide either a preserved durable Side or an unknown file.
    // Invalidation is safe even when physical cleanup was not confirmed.
    invalidate();
  }
}

async function sourcePathForSession(id: string): Promise<{ path: string; liveLeafId?: string | null }> {
  const runtime = getRpcSession(id);
  const path = (runtime?.isAlive() ? runtime.sessionFile : "") || await resolveSessionPath(id);
  if (!path) throw new SessionForkError("not_found", "Session not found");
  assertSessionFileExecutable(path);
  let liveLeafId = runtime?.isAlive() ? runtime.inner.sessionManager.getLeafId() : undefined;
  if (runtime && liveLeafId !== undefined && !runtime.isRunning()) {
    const diskLatest = readLatestSessionEntryId(runtime.sessionFile);
    if (diskLatest && !runtime.inner.sessionManager.getEntry(diskLatest)) liveLeafId = undefined;
  }
  return { path, liveLeafId };
}

/**
 * GET lists the durable Side sessions beside a parent. It is deliberately a
 * read-only scan: opening or refreshing the drawer must never migrate or
 * rewrite an existing transcript.
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const recoveryKey = req.headers.get("x-reader-side-recovery-key");
  if (recoveryKey) {
    try {
      const idempotencyKey = validateControlIdempotencyKey(recoveryKey);
      const receipt = await readControlReceipt({
        deviceId: localDeviceId(),
        sessionId: id,
        operation: SIDE_QUESTION_OPERATION,
        idempotencyKey,
      });
      if (!receipt) return refusal(404, "side-question-receipt-not-found", "The Side question receipt was not found");
      if (receipt.outcome === "failed" || receipt.outcome === "aborted" || receipt.outcome === "unknown") {
        const safeToRetry = receipt.outcome === "failed" && receipt.safeToRetry === true;
        return refusal(409, receipt.error?.code ?? "side-question-failed", receipt.error?.message ?? "The previous Side question was not accepted", {
          safeToRetry,
          ...(safeToRetry ? { retryWithNewIdempotencyKey: true } : {}),
        });
      }
      const binding = sideReceiptBinding(receipt);
      if (!binding || binding.sessionId === id) return refusal(503, "side-question-recovery-unavailable", "The durable Side question binding is unavailable; do not submit it automatically");
      const info = await readCreatedSideInfo(binding.sessionId, binding.sessionPath, id);
      return NextResponse.json({
        sessionId: binding.sessionId,
        sessionPath: binding.sessionPath,
        parentSessionId: id,
        relation: { kind: "side", parentSessionId: id },
        info,
        sideFirstEntryId: info.sideFirstEntryId,
        sideMessageCount: info.sideMessageCount,
        replayed: true,
      }, { headers: NO_STORE });
    } catch (error) {
      const code = error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
        ? String((error as { code: string }).code) : "side-question-recovery-unavailable";
      return refusal(code === "invalid-idempotency-key" ? 400 : 503, code, "The Side question receipt could not be read safely");
    }
  }
  try {
    const [persisted, runtime] = await Promise.all([
      listAllSessions({ readOnly: true }),
      attachSessionProjectInfo(getRpcSessionInfos()),
    ]);
    const sessions = mergeSessionLists(persisted, runtime)
      .filter((session) => session.relation?.kind === "side" && session.relation.parentSessionId === id)
      .sort((left, right) => left.created.localeCompare(right.created))
      .map(decorateSideSession);
    return NextResponse.json({ sessions }, { headers: NO_STORE });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500, headers: NO_STORE });
  }
}

/** Create a Side session and admit its first user message as one operation. */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  if (!isApiRequestAllowed(req)) return refusal(403, "request-denied", "Untrusted API request");
  if (!hasJsonContentType(req)) return refusal(415, "request-denied", "Content-Type must be application/json");

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return refusal(400, "invalid-request", "Request body must be valid JSON");
  }

  let parsed: ReturnType<typeof parseSideBody>;
  try {
    parsed = parseSideBody(body);
  } catch (error) {
    const code = error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
      ? String((error as { code: string }).code) : "invalid-request";
    return refusal(400, code, error instanceof Error ? error.message : String(error));
  }

  const { id } = await params;
  const requestFingerprint = sideQuestionFingerprint(id, parsed);
  let reservation: Awaited<ReturnType<typeof reserveControlReceipt>>;
  try {
    reservation = await reserveControlReceipt({
      deviceId: localDeviceId(),
      sessionId: id,
      operation: SIDE_QUESTION_OPERATION,
      idempotencyKey: parsed.idempotencyKey,
      requestFingerprint,
      cwd: SIDE_RECEIPT_CWD,
      bootId: LIVE_EVENT_BOOT_ID,
    });
  } catch (error) {
    console.error("[pi-web] Side question receipt reservation failed:", error instanceof Error ? error.message : error);
    return refusal(503, "side-question-receipt-unavailable", "The Side question identity could not be durably reserved; do not retry automatically");
  }
  if (reservation.replayed || reservation.conflict) return replaySideReservation(reservation, id);

  let receipt: ReaderControlReceipt = reservation.receipt;
  let created: { sessionId: string; path: string } | undefined;
  let binding: SideReceiptBinding | undefined;
  let bindingPersisted = false;
  let firstPromptDurable = false;
  try {
    const running = await updateControlReceipt(receipt.receiptId, {
      outcome: "running",
      startedAt: new Date().toISOString(),
      nextAction: "observe_side_question",
    });
    if (!running) throw new Error("Side question receipt disappeared before execution");
    receipt = running;

    const source = await sourcePathForSession(id);
    created = createSideSession(source.path, source.liveLeafId, parsed.name);
    binding = { sessionId: created.sessionId, sessionPath: created.path };
    cacheSessionPath(created.sessionId, created.path);
    invalidateSessionListCache();
    const bound = await updateControlReceipt(receipt.receiptId, {
      response: sideReceiptResponse(binding!),
      nextAction: "observe_side_question",
    });
    if (!bound) throw new Error("Side question receipt binding could not be persisted");
    receipt = bound;
    bindingPersisted = true;

    const started = await startRpcSession(created.sessionId, created.path, undefined, {
      ...(parsed.provider && parsed.modelId ? { initialModel: { provider: parsed.provider, modelId: parsed.modelId } } : {}),
      ...(parsed.thinkingLevel ? { thinkingLevel: parsed.thinkingLevel } : {}),
      ...(parsed.fastMode ? { fastMode: parsed.fastMode } : {}),
    });
    if (started.realSessionId !== created.sessionId) throw new Error("Reader session identity changed while starting the side session");

    await started.session.send({
      type: "prompt",
      message: parsed.message,
      ...(parsed.images?.length ? { images: parsed.images } : {}),
    });
    await waitForDurableSidePrompt(started.session, created.path);
    firstPromptDurable = true;
    const info = await readCreatedSideInfo(created.sessionId, created.path, id);
    const completed = await updateControlReceipt(receipt.receiptId, {
      outcome: "completed",
      completedAt: new Date().toISOString(),
      response: sideReceiptResponse(binding!),
      nextAction: "none",
    });
    if (!completed || completed.outcome !== "completed") throw new Error("Side question completion receipt could not be persisted");
    return NextResponse.json({
      sessionId: created.sessionId,
      sessionPath: created.path,
      parentSessionId: id,
      relation: { kind: "side", parentSessionId: id },
      info,
      sideFirstEntryId: info.sideFirstEntryId,
      sideMessageCount: info.sideMessageCount,
    }, { headers: NO_STORE });
  } catch (error) {
    const publicError = error instanceof SessionForkError ? error.message : "The Side question was not admitted";
    let cleanup: SideCleanupResult | undefined;
    // This process owns the freshly created file. Even if receipt binding was
    // not persisted, the cleanup helper re-reads the file and only removes it
    // when no own user boundary exists; a later/other process is fail-closed.
    if (created && !firstPromptDurable) {
      try {
        cleanup = await cleanupCreatedSideSession(created.sessionId, created.path);
      } catch (cleanupError) {
        console.error("[pi-web] rejected Side cleanup threw before its result was known:", cleanupError instanceof Error ? cleanupError.message : cleanupError);
        cleanup = { outcome: "unknown", message: "The rejected Side cleanup result is unknown" };
      }
    }

    if (firstPromptDurable || cleanup?.outcome === "durable") {
      // The prompt is user data now. Keep the Side and preserve its binding even
      // if the HTTP response or the final receipt write was lost.
      if (created && binding) {
        try {
          const durable = await updateControlReceipt(receipt.receiptId, {
            outcome: "completed",
            completedAt: new Date().toISOString(),
            response: sideReceiptResponse(binding!),
            nextAction: "inspect_side_question",
          });
          if (durable?.outcome === "completed") {
            try {
              const info = await readCreatedSideInfo(created.sessionId, created.path, id);
              return NextResponse.json({
                sessionId: created.sessionId,
                sessionPath: created.path,
                parentSessionId: id,
                relation: { kind: "side", parentSessionId: id },
                info,
                sideFirstEntryId: info.sideFirstEntryId,
                sideMessageCount: info.sideMessageCount,
                recovered: true,
              }, { headers: NO_STORE });
            } catch {
              // The durable binding still prevents a second Side. A later replay
              // can read the same transcript without issuing another prompt.
            }
          }
        } catch {
          // An unavailable receipt store is itself an unknown outcome.
        }
      }
      return refusal(503, "side-question-response-unknown", "The Side question was saved, but its response was not confirmed; retry the same key only to recover it");
    }

    if (cleanup?.outcome === "unknown" || (created && !bindingPersisted && !cleanup) || (error instanceof SessionForkError && error.code === "cleanup-unknown")) {
      try {
        const unknown = await updateControlReceipt(receipt.receiptId, {
          outcome: "unknown",
          error: { code: "side-question-cleanup-unknown", message: "The Side question result or cleanup could not be confirmed; inspect the existing receipt before retrying" },
          nextAction: "inspect_side_question_before_retry",
        });
        if (unknown?.outcome === "unknown") return refusal(503, "side-question-cleanup-unknown", cleanup?.outcome === "unknown" ? cleanup.message : "The Side question result is unknown; inspect it before retrying");
      } catch {
        // Preserve the original reservation and report the persistence gap.
      }
      return refusal(503, "side-question-outcome-unknown", "The Side question result is unknown; inspect the existing Side before retrying");
    }

    const safeToRetry = !created || cleanup?.outcome === "removed";
    try {
      const failed = await updateControlReceipt(receipt.receiptId, {
        outcome: "failed",
        completedAt: new Date().toISOString(),
        error: { code: error instanceof SessionForkError ? error.code : "side-create-failed", message: "The Side question did not reach durable prompt storage" },
        safeToRetry,
        nextAction: safeToRetry ? "safe_retry_with_new_idempotency_key" : "inspect_side_question_before_retry",
      });
      if (!failed || failed.outcome !== "failed" || failed.safeToRetry !== safeToRetry) throw new Error("Side question failure receipt could not confirm its safe retry state");
    } catch {
      return refusal(503, "side-question-receipt-unknown", "The Side question failed before durability, but its receipt could not be finalized; inspect it before retrying", { safeToRetry: false });
    }
    if (error instanceof SessionForkError) {
      const status = error.code === "cleanup-unknown" ? 503 : error.code === "not_found" ? 404 : error.code === "unsaved" ? 409 : error.code === "empty" ? 409 : error.code === "side" || error.code === "subagent" ? 409 : 400;
      return refusal(status, error.code, error.message, { safeToRetry, ...(safeToRetry ? { retryWithNewIdempotencyKey: true } : {}) });
    }
    return refusal(500, "side-create-failed", publicError, { safeToRetry, ...(safeToRetry ? { retryWithNewIdempotencyKey: true } : {}) });
  }
}
