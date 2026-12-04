import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { NextResponse } from "next/server";
import { getGlobalSettingsPath, readGlobalSettings, updateGlobalSettings } from "@/lib/global-settings-file";
import { acquireQueueModesState } from "@/lib/queue-modes-state";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { applyQueueModesToLiveSessions } from "@/lib/rpc-manager";

export const dynamic = "force-dynamic";

type QueueMode = "one-at-a-time" | "all";
type QueueModes = { steeringMode: QueueMode; followUpMode: QueueMode };
const keys = ["steeringMode", "followUpMode"] as const;

function mode(value: unknown): QueueMode {
  return value === "all" ? "all" : "one-at-a-time";
}

function readModes(path = getGlobalSettingsPath()): Promise<QueueModes> {
  return readGlobalSettings(path, (settings) => ({
    steeringMode: mode(Object.hasOwn(settings, "steeringMode") ? settings.steeringMode : settings.queueMode),
    followUpMode: mode(settings.followUpMode),
  }));
}

function errorResponse(error: unknown) {
  return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
}

function isLocked(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ELOCKED");
}

export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  let state: ReturnType<typeof acquireQueueModesState>;
  try { state = acquireQueueModesState(); } catch (error) {
    return isLocked(error) ? NextResponse.json({ pending: true }) : errorResponse(error);
  }
  try {
    const current = state.read();
    if (current.state === "reserved" && current.expiresAt > Date.now()) return NextResponse.json({ pending: true });
    // Acquiring the crash-released lock proves a previous running writer has exited.
    if (current.state !== "idle") state.write({ state: "idle" });
    const modes = await readModes(state.validateTarget());
    state.validateTarget();
    return NextResponse.json({ ...modes, pending: false });
  } catch (error) {
    return errorResponse(error);
  } finally { state.release(); }
}

export async function POST(req: Request) {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  if (!hasJsonContentType(req)) return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  let state: ReturnType<typeof acquireQueueModesState>;
  try { state = acquireQueueModesState(); } catch (error) {
    return isLocked(error) ? NextResponse.json({ error: "A queue mode change is still pending" }, { status: 409 }) : errorResponse(error);
  }
  try {
    const current = state.read();
    if (current.state === "reserved" && current.expiresAt > Date.now()) {
      return NextResponse.json({ error: "A queue mode change is still pending" }, { status: 409 });
    }
    state.validateTarget();
    const id = randomUUID();
    state.write({ state: "reserved", id, expiresAt: Date.now() + 15_000 });
    return NextResponse.json({ operationId: id });
  } catch (error) {
    return errorResponse(error);
  } finally { state.release(); }
}

export async function PUT(req: Request) {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  if (!hasJsonContentType(req)) return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  let body: unknown;
  try { body = await req.json(); } catch { return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 }); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({ error: "Invalid queue modes" }, { status: 400 });
  const choice = body as Record<string, unknown>;
  let state: ReturnType<typeof acquireQueueModesState>;
  try { state = acquireQueueModesState(); } catch (error) {
    return isLocked(error) ? NextResponse.json({ error: "A queue mode change is still pending" }, { status: 409 }) : errorResponse(error);
  }
  try {
    const current = state.read();
    if (current.state !== "reserved" || current.expiresAt <= Date.now() || choice.operationId !== current.id) {
      return NextResponse.json({ error: "Queue mode reservation is unavailable" }, { status: 409 });
    }
    const changed = keys.filter((key) => Object.hasOwn(choice, key));
    if (changed.length === 0 || changed.some((key) => choice[key] !== "one-at-a-time" && choice[key] !== "all")) {
      state.write({ state: "idle" });
      return NextResponse.json({ error: "Invalid queue modes" }, { status: 400 });
    }
    state.write({ state: "running", id: current.id });
    try {
      const path = getGlobalSettingsPath();
      if (existsSync(path) || changed.some((key) => choice[key] === "all")) {
        await updateGlobalSettings(path, (settings) => {
          for (const key of changed) {
            if (choice[key] === "all") settings[key] = "all";
            else delete settings[key];
            if (key === "steeringMode") delete settings.queueMode;
          }
        }, state.validateTarget);
      }
      state.validateTarget();
      const result = await applyQueueModesToLiveSessions(changed);
      const modes = await readModes(state.validateTarget());
      state.validateTarget();
      return NextResponse.json({ ...modes, failed: result.failed });
    } finally { state.write({ state: "idle" }); }
  } catch (error) {
    return errorResponse(error);
  } finally { state.release(); }
}
