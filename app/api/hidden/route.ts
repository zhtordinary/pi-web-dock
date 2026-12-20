import { NextResponse } from "next/server";
import { clearProjectHidden, HIDDEN_KINDS, readHiddenState, setHidden, type HiddenKind } from "@/lib/hidden-state";
import { clearSessionStorage } from "@/lib/session-storage-state";
import { attachSessionProjectInfo, listAllSessions, listArchivedSessions, readSessionInfoReadOnly } from "@/lib/session-reader";
import { getRpcSessionInfos } from "@/lib/rpc-manager";
import { projectIdentityKey } from "@/lib/project-identity";
import { localDeviceId, readActivityConfig } from "@/lib/activity-peers";

export const dynamic = "force-dynamic";

function parseKind(value: unknown): HiddenKind | null {
  return typeof value === "string" && (HIDDEN_KINDS as readonly string[]).includes(value)
    ? (value as HiddenKind)
    : null;
}

// 隐藏收纳写入入口：本机数据 POST /api/hidden；异设备数据由聚合端
// 经 /api/remote/hidden?peer=<id> 代理转发（路由自带 POST/DELETE 透传）。

async function clearDeviceStorage(): Promise<void> {
  const sessions = [
    ...await listAllSessions({ force: true }),
    ...await listArchivedSessions({ force: true }),
  ];
  clearSessionStorage(sessions.map((session) => session.id));
}

/**
 * Project restore only needs project information for sessions that have an
 * explicit visibility record. Avoid rebuilding both full catalogs just to
 * remove those records.
 */
async function readProjectVisibilitySessions(): Promise<Array<{ id: string; projectKey?: string }>> {
  const state = readHiddenState();
  const sessionIds = [...new Set([...state.sessions, ...state.visibleSessions])];
  if (sessionIds.length === 0) return [];
  const sessions = (await Promise.all(sessionIds.map(async (sessionId) => {
    const [runtime] = getRpcSessionInfos({ sessionId });
    return runtime ?? await readSessionInfoReadOnly(sessionId);
  }))).filter((session): session is NonNullable<typeof session> => Boolean(session));
  const attached = await attachSessionProjectInfo(sessions);
  return attached.map((session) => ({
    id: session.id,
    projectKey: session.projectKey ?? projectIdentityKey(session.projectRoot ?? session.cwd),
  }));
}

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => null) as { kind?: unknown; id?: unknown } | null;
    const kind = parseKind(body?.kind);
    if (!kind || typeof body?.id !== "string" || !body.id.trim()) {
      return NextResponse.json({ error: "kind (session|project|device) and id are required" }, { status: 400 });
    }
    if (kind === "device" && body.id !== localDeviceId(readActivityConfig())) {
      return NextResponse.json({ error: "The device id does not match this peer", code: "peer_identity_mismatch" }, { status: 409 });
    }
    const before = readHiddenState();
    const wasHidden = kind === "session"
      ? before.sessions.includes(body.id)
      : kind === "device"
        ? before.devices.includes(body.id)
        : before.projects.includes(body.id);
    const hidden = setHidden(kind, body.id, true);
    try {
      if (kind === "session") {
        clearSessionStorage([body.id]);
      } else if (kind === "device") {
        await clearDeviceStorage();
      }
    } catch (error) {
      if (!wasHidden) {
        try { setHidden(kind, body.id, false); } catch { /* preserve the original failure */ }
      }
      throw error;
    }
    return NextResponse.json({ ok: true, hidden });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

export async function DELETE(req: Request) {
  try {
    const params = new URL(req.url).searchParams;
    const kind = parseKind(params.get("kind"));
    const id = params.get("id");
    if (!kind || !id?.trim()) {
      return NextResponse.json({ error: "kind (session|project|device) and id are required" }, { status: 400 });
    }
    if (kind === "device" && id !== localDeviceId(readActivityConfig())) {
      return NextResponse.json({ error: "The device id does not match this peer", code: "peer_identity_mismatch" }, { status: 409 });
    }
    const hidden = kind === "project"
      ? clearProjectHidden(id, await readProjectVisibilitySessions())
      : setHidden(kind, id, false);
    return NextResponse.json({ ok: true, hidden });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
