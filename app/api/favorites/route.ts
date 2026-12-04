import { NextResponse } from "next/server";
import { readFavoriteState, setFavorite } from "@/lib/favorite-state";
import { selectSessionStorage, sessionStorageErrorStatus } from "@/lib/session-storage-selection";

function validSessionId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => null) as { kind?: unknown; id?: unknown } | null;
    if (body?.kind !== "session" || !validSessionId(body.id)) {
      return NextResponse.json({ error: "kind=session and non-empty id are required" }, { status: 400 });
    }
    const result = await selectSessionStorage(body.id.trim(), "favorites");
    if (!result.storage) return NextResponse.json({ error: result.error }, { status: result.status });
    return NextResponse.json({ ok: true, favorites: result.storage.favorites });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: sessionStorageErrorStatus(error) });
  }
}

export async function DELETE(req: Request) {
  const params = new URL(req.url).searchParams;
  const kind = params.get("kind");
  const id = params.get("id");
  if (kind !== "session" || !validSessionId(id)) {
    return NextResponse.json({ error: "kind=session and non-empty id are required" }, { status: 400 });
  }
  return NextResponse.json({ ok: true, favorites: setFavorite(id, false) });
}

export async function GET() {
  return NextResponse.json({ favorites: readFavoriteState() }, { headers: { "Cache-Control": "no-store" } });
}
