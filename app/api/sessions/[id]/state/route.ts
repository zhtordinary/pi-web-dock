import { NextResponse } from "next/server";
import { getRpcSession, isRpcSessionStarting } from "@/lib/rpc-manager";
import { resolveSessionPathReadOnly } from "@/lib/session-reader";
import { readPersistedSessionState, readPersistedSessionStateFromEntries } from "@/lib/session-persisted-state";
import { getSessionReadSnapshotAsync } from "@/lib/session-read-cache";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  // State polling is frequent and only needs the prompt when explicitly requested.
  const includeSystemPrompt = new URL(req.url).searchParams.get("systemPrompt") === "1";
  const runtimeUnavailable = () => NextResponse.json({
    running: false, source: "runtime", code: "session_runtime_unavailable",
    error: "Session runtime is restarting",
  }, { status: 503 });
  const liveState = async () => {
    if (isRpcSessionStarting(id)) return runtimeUnavailable();
    const rpc = getRpcSession(id);
    if (rpc?.isShuttingDown?.()) return runtimeUnavailable();
    if (!rpc?.isAlive()) return null;
    try {
      const state = await rpc.send({ type: "get_state", ...(includeSystemPrompt ? {} : { systemPrompt: false }) });
      return NextResponse.json({ running: true, source: "live", state });
    } catch (error) {
      if (rpc.isShuttingDown?.() || !rpc.isAlive()) return runtimeUnavailable();
      throw error;
    }
  };
  try {
    const live = await liveState();
    if (live) return live;
    const filePath = await resolveSessionPathReadOnly(id);
    if (!filePath) return await liveState() ?? NextResponse.json({ error: "Session not found" }, { status: 404 });
    try {
      const snapshot = await getSessionReadSnapshotAsync(filePath);
      const state = readPersistedSessionStateFromEntries(snapshot.entries, snapshot.header?.cwd);
      const current = await liveState();
      if (current) return current;
      if (typeof state.autoCompactionEnabled !== "boolean") throw new Error("Automatic compaction preference is unavailable");
      return NextResponse.json({ running: false, source: state.autoCompactionSource ?? "persisted", state });
    } catch {
      const current = await liveState();
      if (current) return current;
      return NextResponse.json({
        running: false, source: "persisted", code: "session_state_unavailable",
        error: "Automatic compaction preference is unavailable",
      }, { status: 409 });
    }
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
