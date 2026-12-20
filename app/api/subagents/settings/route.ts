import { NextResponse } from "next/server";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import {
  readSubagentSettings,
  MAX_SUBAGENT_MAX_CONCURRENT,
  MAX_SUBAGENT_RETRIES,
  validateSubagentProfileOrder,
  writeBuiltInSubagentsEnabled,
  writeSubagentMaxConcurrent,
  writeSubagentProfileOrder,
  writeSubagentRetrySettings,
} from "@/lib/subagent-settings";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const settings = readSubagentSettings();
    return NextResponse.json({
      enabled: settings.builtInEnabled,
      maxConcurrent: settings.maxConcurrent,
      retry: settings.retry,
      order: [...settings.profileOrder],
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
}

export async function PUT(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }

  try {
    const body = await req.json() as {
      enabled?: unknown;
      maxConcurrent?: unknown;
      retry?: unknown;
      order?: unknown;
    };
    if (body.enabled === undefined && body.maxConcurrent === undefined && body.retry === undefined && body.order === undefined) {
      return NextResponse.json({ error: "enabled, maxConcurrent, retry or order is required" }, { status: 400 });
    }
    if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
      return NextResponse.json({ error: "enabled must be a boolean" }, { status: 400 });
    }
    if (body.maxConcurrent !== undefined && (
      typeof body.maxConcurrent !== "number"
      || !Number.isInteger(body.maxConcurrent)
      || body.maxConcurrent < 1
      || body.maxConcurrent > MAX_SUBAGENT_MAX_CONCURRENT
    )) {
      return NextResponse.json({ error: `maxConcurrent must be an integer between 1 and ${MAX_SUBAGENT_MAX_CONCURRENT}` }, { status: 400 });
    }
    let retry: { enabled?: boolean; maxRetries?: number } | undefined;
    if (body.retry !== undefined) {
      if (!body.retry || typeof body.retry !== "object" || Array.isArray(body.retry)) {
        return NextResponse.json({ error: "retry must be an object" }, { status: 400 });
      }
      const value = body.retry as Record<string, unknown>;
      if (value.enabled !== undefined && typeof value.enabled !== "boolean") {
        return NextResponse.json({ error: "retry.enabled must be a boolean" }, { status: 400 });
      }
      if (value.maxRetries !== undefined && (
        typeof value.maxRetries !== "number"
        || !Number.isInteger(value.maxRetries)
        || value.maxRetries < 0
        || value.maxRetries > MAX_SUBAGENT_RETRIES
      )) {
        return NextResponse.json({ error: `retry.maxRetries must be an integer between 0 and ${MAX_SUBAGENT_RETRIES}` }, { status: 400 });
      }
      if (value.enabled === undefined && value.maxRetries === undefined) {
        return NextResponse.json({ error: "retry.enabled or retry.maxRetries is required" }, { status: 400 });
      }
      retry = {
        ...(value.enabled !== undefined ? { enabled: value.enabled } : {}),
        ...(value.maxRetries !== undefined ? { maxRetries: value.maxRetries } : {}),
      };
    }
    let order: string[] | undefined;
    if (body.order !== undefined) {
      try {
        order = validateSubagentProfileOrder(body.order);
      } catch (error) {
        return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 });
      }
    }
    let settings = readSubagentSettings();
    if (body.enabled !== undefined) settings = writeBuiltInSubagentsEnabled(body.enabled);
    if (body.maxConcurrent !== undefined) settings = writeSubagentMaxConcurrent(body.maxConcurrent);
    if (retry !== undefined) settings = writeSubagentRetrySettings(retry);
    if (order !== undefined) settings = writeSubagentProfileOrder(order);
    return NextResponse.json({
      enabled: settings.builtInEnabled,
      maxConcurrent: settings.maxConcurrent,
      retry: settings.retry,
      order: [...settings.profileOrder],
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
}
