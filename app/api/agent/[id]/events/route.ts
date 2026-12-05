import { createAgentEventStream } from "@/lib/agent-event-stream";
import { getRpcSession, assertRpcSessionRuntimeBinding, subscribeRpcSessionLifecycle, subscribeWaitingUserRequests } from "@/lib/rpc-manager";
import { resolveSessionPathAtPath, resolveSessionPathReadOnly } from "@/lib/session-reader";

export const dynamic = "force-dynamic";

// GET /api/agent/[id]/events - SSE stream of agent events
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  if (req.signal.aborted) return new Response(null, { status: 204 });

  const existing = getRpcSession(id);
  const session = existing?.isAlive() ? existing : null;
  if (session) await assertRpcSessionRuntimeBinding(session);
  const searchParams = new URL(req.url).searchParams;
  const requestedSessionPath = searchParams.has("sessionPath") ? searchParams.get("sessionPath") ?? "" : undefined;
  const sessionFile = session?.sessionFile || (requestedSessionPath === undefined
    ? await resolveSessionPathReadOnly(id)
    : resolveSessionPathAtPath(id, requestedSessionPath));
  const holderValue = searchParams.get("holder");
  const holder = holderValue === "foreground" || holderValue === "background" ? holderValue : null;
  const stream = createAgentEventStream(req, id, Promise.resolve(session), sessionFile || undefined, (publish) => {
    const inspect = () => {
      const live = getRpcSession(id);
      if (live?.isAlive() && !live.isShuttingDown()) publish(assertRpcSessionRuntimeBinding(live).then(() => live));
    };
    // Startup UI must be observable before initialize_runtime can finish.
    const unsubscribeWaiting = subscribeWaitingUserRequests((entries) => {
      if (entries.some((entry) => entry.sessionId === id)) inspect();
    });
    const unsubscribeLifecycle = subscribeRpcSessionLifecycle((event) => {
      if (event.type === "registered" && event.sessionId === id) inspect();
    });
    inspect();
    return () => {
      unsubscribeWaiting();
      unsubscribeLifecycle();
    };
  }, { holder });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
