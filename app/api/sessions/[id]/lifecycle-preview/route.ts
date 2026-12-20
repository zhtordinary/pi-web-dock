import { NextResponse } from "next/server";
import { isApiRequestAllowed } from "@/lib/request-security";
import { readSessionArchiveMembers } from "@/lib/session-archive";
import { resolveSessionPath } from "@/lib/session-reader";

export const dynamic = "force-dynamic";
const headers = { "cache-control": "no-store" };

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Request denied" }, { status: 403, headers });
  const { id } = await params;
  if (!id || id.length > 200 || /[\0\r\n]/.test(id)) return NextResponse.json({ error: "Invalid session identity" }, { status: 400, headers });
  try {
    const archived = new URL(req.url).searchParams.get("archived") === "1";
    const source = await resolveSessionPath(id, { archived });
    if (!source) return NextResponse.json({ error: "Session not found" }, { status: 404, headers });
    const members = readSessionArchiveMembers(source, id);
    if (members.get(source) !== id || new Set(members.values()).size !== members.size) throw new Error("Session family identity changed");
    return NextResponse.json({ members: [...members.values()].sort() }, { headers });
  } catch {
    return NextResponse.json({ error: "Session family preview unavailable" }, { status: 409, headers });
  }
}
