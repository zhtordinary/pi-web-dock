import { NextResponse } from "next/server";
import { boundedSafeHistoryInteger, readSafeSessionHistory } from "./reader-safe-history";

export async function safeHistoryResponse(request: Request, sessionId: string): Promise<NextResponse> {
  const url = new URL(request.url);
  try {
    const result = await readSafeSessionHistory({
      sessionId,
      tail: boundedSafeHistoryInteger(url.searchParams.get("tail"), 20, 1, 100, "tail"),
      maxEntries: boundedSafeHistoryInteger(url.searchParams.get("maxEntries"), 20, 1, 100, "maxEntries"),
      maxBytes: boundedSafeHistoryInteger(url.searchParams.get("maxBytes"), 128 * 1024, 4096, 128 * 1024, "maxBytes"),
    });
    return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const missing = /not found/i.test(message);
    const invalid = error instanceof RangeError || /invalid|must be|integer|bounded/i.test(message);
    return NextResponse.json({
      error: message,
      code: missing ? "session_missing" : invalid ? "safe_history_invalid_request" : "safe_history_failed",
      runtimeStartAttempted: false,
      writeSideEffects: false,
    }, { status: missing ? 404 : invalid ? 400 : 500 });
  }
}
