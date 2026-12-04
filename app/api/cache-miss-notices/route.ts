import { NextResponse } from "next/server";
import { getGlobalSettingsPath, readGlobalSettings, updateGlobalSettings } from "@/lib/global-settings-file";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { cacheMissNoticeSetting } from "@/lib/transcript-notices-server";

export const dynamic = "force-dynamic";

function readEnabled(): Promise<boolean> {
  return readGlobalSettings(getGlobalSettingsPath(), (settings) => cacheMissNoticeSetting(settings) ?? false);
}

function errorResponse(error: unknown) {
  return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
}

export async function GET() {
  try {
    return NextResponse.json({ enabled: await readEnabled() });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PUT(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const enabled = (body as { enabled?: unknown } | null)?.enabled;
  if (typeof enabled !== "boolean") {
    return NextResponse.json({ error: "enabled must be a boolean" }, { status: 400 });
  }
  try {
    await updateGlobalSettings(getGlobalSettingsPath(), (settings) => {
      const raw = settings.notices;
      if (raw !== undefined && (typeof raw !== "object" || raw === null || Array.isArray(raw))) {
        throw new Error("Invalid settings.json: notices must be an object");
      }
      const notices = (raw ?? {}) as Record<string, unknown>;
      // An explicit false masks a legacy true without changing the other notices it controls.
      if (enabled || settings.showCacheMissNotices === true) notices.cacheMisses = enabled;
      else delete notices.cacheMisses;
      if (Object.keys(notices).length) settings.notices = notices;
      else delete settings.notices;
    });
    return NextResponse.json({ enabled });
  } catch (error) {
    return errorResponse(error);
  }
}
