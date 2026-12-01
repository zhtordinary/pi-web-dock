import { NextResponse } from "next/server";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { readAggregatedSessionWaitStatus, readSessionWaitSnapshot } from "@/lib/session-wait-aggregate";
import { localDeviceIdentity, readActivityConfig } from "@/lib/activity-peers";
import { applyPersistentEvent, createHandoffPlan, createPersistentSchedule, createPersistentWait, enqueueStructuredExternalTask, getSessionWaitChannel, projectEventReceipt, readPersistentScheduleStatus, recoverPersistentWaitState, transitionPersistentSchedule, transitionPersistentWait } from "@/lib/session-waits";
export const dynamic = "force-dynamic";
function deny(json = false) { return json ? NextResponse.json({ error: "Untrusted API request" }, { status: 403 }) : new Response("Untrusted API request", { status: 403 }); }
function errorResponse(error: unknown, status = 400) { return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status }); }
function authority() {
  return { deviceId: localDeviceIdentity(readActivityConfig(), new Date().toISOString()).id, channel: getSessionWaitChannel() };
}
function validateBindingValue(value: unknown, label: string, expected: string): void {
  if (value === undefined) return;
  if (typeof value !== "string" || !value.trim()) throw Object.assign(new Error(`${label} must be a non-empty string`), { status: 400 });
  if (value !== expected) throw Object.assign(new Error(`${label} mismatch`), { status: 409 });
}
function validateQueryBindings(url: URL, expected: { deviceId: string; channel: string }): void {
  for (const key of ["deviceId", "expectedDeviceId"]) validateBindingValue(url.searchParams.has(key) ? url.searchParams.get(key) : undefined, key, expected.deviceId);
  for (const key of ["channel", "expectedChannel"]) validateBindingValue(url.searchParams.has(key) ? url.searchParams.get(key) : undefined, key, expected.channel);
}
function validateBodyBindings(body: Record<string, unknown>, expected: { deviceId: string; channel: string }): void {
  for (const key of ["deviceId", "expectedDeviceId"]) validateBindingValue(body[key], key, expected.deviceId);
  for (const key of ["channel", "expectedChannel"]) validateBindingValue(body[key], key, expected.channel);
}
function success(value: Record<string, unknown>): NextResponse { return NextResponse.json({ ...value, ...authority() }); }
export async function GET(request: Request) {
  if (!isApiRequestAllowed(request)) return deny();
  try {
    const url = new URL(request.url);
    const expected = authority();
    validateQueryBindings(url, expected);
    const snapshot = url.searchParams.get("scope") === "all"
      ? await readAggregatedSessionWaitStatus()
      : await readSessionWaitSnapshot({ ...(url.searchParams.get("waitId") ? { waitId: url.searchParams.get("waitId") } : {}), ...(url.searchParams.get("planId") ? { planId: url.searchParams.get("planId") } : {}), ...(url.searchParams.get("scheduleId") ? { scheduleId: url.searchParams.get("scheduleId") } : {}) });
    return NextResponse.json({ ...snapshot, ...expected }, { headers: { "Cache-Control": "no-store" } });
  }
  catch (error) { return errorResponse(error, typeof (error as { status?: unknown })?.status === "number" ? Number((error as { status: number }).status) : 500); }
}
export async function POST(request: Request) {
  if (!isApiRequestAllowed(request)) return deny(true);
  if (!hasJsonContentType(request)) return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  let body: Record<string, unknown>;
  try {
    const parsed = await request.json() as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("request body must be an object");
    body = parsed as Record<string, unknown>;
  } catch (error) { return errorResponse(error); }
  const operation = typeof body.operation === "string" ? body.operation : "status";
  try {
    const expected = authority();
    validateBodyBindings(body, expected);
    if (operation === "wait") return success({ ok: true, wait: createPersistentWait(body) });
    if (operation === "create_schedule") return success({ ok: true, schedule: createPersistentSchedule(body) });
    if (operation === "get_schedule") return success({ ok: true, schedules: readPersistentScheduleStatus(typeof body.scheduleId === "string" ? body.scheduleId : undefined) });
    if (["pause_schedule", "resume_schedule", "cancel_schedule"].includes(operation)) {
      if (typeof body.scheduleId !== "string") throw new Error(`${operation} requires scheduleId`);
      const action = operation.slice(0, -9) as "pause" | "resume" | "cancel";
      return success({ ok: true, schedule: transitionPersistentSchedule(body.scheduleId, action, typeof body.reason === "string" ? body.reason : undefined) });
    }
    if (operation === "plan") return success({ ok: true, ...createHandoffPlan(body) });
    if (operation === "event" || operation === "report") return success({ ok: true, result: projectEventReceipt(applyPersistentEvent(body.event && typeof body.event === "object" ? body.event as Record<string, unknown> : body)) });
    if (operation === "pause" || operation === "cancel" || operation === "resume") { if (typeof body.waitId !== "string") throw new Error(`${operation} requires waitId`); return success({ ok: true, wait: transitionPersistentWait(body.waitId, operation, typeof body.reason === "string" ? body.reason : undefined) }); }
    if (operation === "external_task") return success({ ok: true, task: enqueueStructuredExternalTask(body.task && typeof body.task === "object" ? body.task as Record<string, unknown> : body) });
    if (operation === "recover") return success({ ok: true, state: recoverPersistentWaitState() });
    throw new Error(`unsupported session-control operation: ${operation}`);
  } catch (error) { return errorResponse(error, typeof (error as { status?: unknown })?.status === "number" ? Number((error as { status: number }).status) : 400); }
}
