import { NextResponse } from "next/server";
import {
  readSessionCategoryState,
  setSessionCategory,
  type SessionStorageCategory,
} from "@/lib/session-category-state";
import { selectSessionStorage, sessionStorageErrorStatus } from "@/lib/session-storage-selection";

function validSessionId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validCategory(value: unknown): value is SessionStorageCategory | null {
  return value === null || value === "to_discuss" || value === "to_revise" || value === "to_verify" || value === "completed";
}

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => null) as { kind?: unknown; id?: unknown; category?: unknown } | null;
    if (body?.kind !== "session" || !validSessionId(body.id)) {
      return NextResponse.json({ error: "kind=session and non-empty id are required" }, { status: 400 });
    }
    if (!validCategory(body.category)) {
      return NextResponse.json({ error: "category must be 'to_discuss', 'to_revise', 'to_verify', 'completed', or null" }, { status: 400 });
    }
    if (body.category === null) return NextResponse.json({ ok: true, categories: setSessionCategory(body.id, null) });
    const result = await selectSessionStorage(body.id.trim(), body.category);
    if (!result.storage) return NextResponse.json({ error: result.error }, { status: result.status });
    return NextResponse.json({ ok: true, categories: result.storage.categories });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: sessionStorageErrorStatus(error) });
  }
}

export async function DELETE(req: Request) {
  try {
    const params = new URL(req.url).searchParams;
    const kind = params.get("kind");
    const id = params.get("id");
    if (kind !== "session" || !validSessionId(id)) {
      return NextResponse.json({ error: "kind=session and non-empty id are required" }, { status: 400 });
    }
    return NextResponse.json({ ok: true, categories: setSessionCategory(id, null) });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

export async function GET() {
  try {
    return NextResponse.json({ categories: readSessionCategoryState() }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
