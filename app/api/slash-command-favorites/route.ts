import { NextResponse } from "next/server";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import {
  SLASH_FAVORITES_FILE,
  readSlashFavoriteSnapshot,
  slashFavoriteRevisionForState,
  SlashFavoriteRevisionConflictError,
  setSlashFavoriteCategories,
  setSlashFavoriteKeys,
} from "@/lib/slash-favorite-state";

export const dynamic = "force-dynamic";

const noStore = { "Cache-Control": "no-store" };

function failure(error: unknown, code: string, status: number): NextResponse {
  return NextResponse.json(
    { error: error instanceof Error ? error.message : String(error), code },
    { status, headers: noStore },
  );
}

export async function GET() {
  try {
    const snapshot = await Promise.resolve(readSlashFavoriteSnapshot());
    return NextResponse.json(
      { favorites: snapshot.state, filePath: SLASH_FAVORITES_FILE },
      { headers: { ...noStore, ETag: snapshot.revision } },
    );
  } catch (error) {
    return failure(error, "slash_favorites_read_failed", 503);
  }
}

export async function PUT(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403, headers: noStore });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415, headers: noStore });
  }
  const body = (await req.json().catch(() => null)) as { keys?: unknown; categories?: unknown } | null;
  if (!body || (!Array.isArray(body.keys) && !Array.isArray(body.categories))) {
    return NextResponse.json({ error: "keys must be an array (or categories must be an array)" }, { status: 400, headers: noStore });
  }
  const ifMatch = req.headers.get("if-match");
  const missingIfMatch = ifMatch === null;
  try {
    // A missing If-Match is an explicit create-only precondition. The shared
    // transaction checks it under the same lock as the write.
    const expectedRevision = ifMatch ?? '"missing"';
    const updated = Array.isArray(body.categories)
      ? setSlashFavoriteCategories(body.categories, expectedRevision)
      : setSlashFavoriteKeys(body.keys, expectedRevision);
    return NextResponse.json({ ok: true, favorites: updated, filePath: SLASH_FAVORITES_FILE }, { headers: { ...noStore, ETag: slashFavoriteRevisionForState(updated) } });
  } catch (error) {
    if (error instanceof SlashFavoriteRevisionConflictError) {
      if (missingIfMatch && error.revision !== '"missing"') {
        return NextResponse.json({ error: "If-Match is required for an existing slash favorites file", code: "slash_favorites_revision_required" }, {
          status: 428,
          headers: { ...noStore, ETag: error.revision },
        });
      }
      return NextResponse.json({ error: error.message, code: error.code }, {
        status: 409,
        headers: { ...noStore, ETag: error.revision },
      });
    }
    return failure(error, "slash_favorites_write_failed", 500);
  }
}
