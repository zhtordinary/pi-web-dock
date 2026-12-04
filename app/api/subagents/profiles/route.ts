import { existsSync } from "node:fs";
import { realpathSync } from "node:fs";
import { NextRequest, NextResponse } from "next/server";
import {
  listSubagentProfiles,
  saveSubagentProfile,
  deleteSubagentProfile,
  type SubagentProfile,
} from "@/lib/subagent-profiles";
import { isExistingDirectory } from "@/lib/file-access";
import { disabledBuiltInSubagents, readSubagentProfileOrder, writeDisabledBuiltInSubagent, writeBuiltInSubagentOverride } from "@/lib/subagent-settings";
import { isApiRequestAllowed, hasJsonContentType } from "@/lib/request-security";
import { writePiSubagentOverride } from "@/lib/pi-subagent-settings";
import { VALID_THINKING_LEVELS } from "@/lib/subagent-profile-types";
import { parseFastModeSelection } from "@/lib/fast-mode";
import { getRpcSession } from "@/lib/rpc-manager";
import { orderSubagentProfiles } from "@/lib/subagent-order";

export const dynamic = "force-dynamic";

async function validateCwd(rawCwd: unknown): Promise<string> {
  if (typeof rawCwd !== "string" || !rawCwd || !existsSync(rawCwd)) {
    throw new Error("Valid cwd required");
  }
  if (!isExistingDirectory(rawCwd)) {
    throw new Error("Valid cwd required");
  }
  return rawCwd;
}

function validateScope(rawScope: unknown): "global" | "project" {
  if (rawScope !== "global" && rawScope !== "project") {
    throw new Error("scope must be global or project");
  }
  return rawScope;
}

function validateToggleScope(rawScope: unknown): "global" | "project" | "builtin" | "runtime" {
  if (rawScope === "builtin" || rawScope === "runtime" || rawScope === "global" || rawScope === "project") return rawScope;
  throw new Error("scope must be global, project, or builtin");
}

function hasOwn(body: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(body, key);
}

function overridePatchValue(value: unknown): string | false | null {
  if (value === null) return null;
  if (value === false) return false;
  return value as string;
}

function projectProfiles(cwd: string, context: { parentProvider?: string; projectTrusted?: boolean } = {}): SubagentProfile[] {
  const disabled = disabledBuiltInSubagents();
  return listSubagentProfiles(cwd, context).map((profile) =>
    profile.scope === "builtin"
      ? { ...profile, enabled: profile.enabled && !disabled.has(profile.name.toLowerCase()) }
      : profile,
  );
}

function findProfile(profiles: SubagentProfile[], scope: string, name: string): SubagentProfile | undefined {
  const normalized = name.toLowerCase();
  return profiles.find((profile) => profile.scope === scope && profile.name.toLowerCase() === normalized);
}

async function verifiedParentContext(cwd: string, rawSessionId: unknown): Promise<{ parentProvider?: string; projectTrusted?: boolean }> {
  if (typeof rawSessionId !== "string" || !rawSessionId.trim()) return {};
  const session = getRpcSession(rawSessionId);
  if (!session?.isAlive()) return {};
  try {
    if (realpathSync(session.cwd) !== realpathSync(cwd)) return {};
    const snapshot = await session.send({ type: "get_state" });
    const model = snapshot && typeof snapshot === "object" && "model" in snapshot
      ? (snapshot as { model?: unknown }).model
      : undefined;
    const provider = model && typeof model === "object" && typeof (model as { provider?: unknown }).provider === "string"
      ? (model as { provider: string }).provider.trim()
      : undefined;
    const projectTrusted = typeof session.inner.settingsManager?.isProjectTrusted === "function"
      ? session.inner.settingsManager.isProjectTrusted()
      : undefined;
    return {
      ...(provider ? { parentProvider: provider } : {}),
      ...(projectTrusted !== undefined ? { projectTrusted } : {}),
    };
  } catch {
    return {};
  }
}

async function profileAfterWrite(cwd: string, scope: string, name: string, sessionId?: unknown): Promise<SubagentProfile | undefined> {
  const context = await verifiedParentContext(cwd, sessionId);
  return findProfile(projectProfiles(cwd, context), scope, name);
}

export async function GET(req: NextRequest) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  try {
    const url = new URL(req.url);
    const cwd = await validateCwd(url.searchParams.get("cwd"));
    const context = await verifiedParentContext(cwd, url.searchParams.get("sessionId"));
    return NextResponse.json({ profiles: orderSubagentProfiles(projectProfiles(cwd, context), readSubagentProfileOrder()) });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: message }, { status: message === "Access denied" ? 403 : 400 });
  }
}

export async function PUT(req: NextRequest) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }

  try {
    const parsed: unknown = await req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return NextResponse.json({ error: "JSON object required" }, { status: 400 });
    }
    const body = parsed as Record<string, unknown>;
    const cwd = await validateCwd(body.cwd);
    const scope = validateScope(body.scope);
    if (!body.profile || typeof body.profile !== "object" || Array.isArray(body.profile) || typeof (body.profile as Record<string, unknown>).name !== "string") {
      return NextResponse.json({ error: "profile required" }, { status: 400 });
    }

    const saved = saveSubagentProfile(cwd, scope, body.profile as SubagentProfile);
    return NextResponse.json({ profile: saved });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: message }, { status: message === "Access denied" ? 403 : 400 });
  }
}

export async function PATCH(req: NextRequest) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }

  try {
    const parsed: unknown = await req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return NextResponse.json({ error: "JSON object required" }, { status: 400 });
    }
    const body = parsed as Record<string, unknown>;
    const cwd = await validateCwd(body.cwd);
    const scope = validateToggleScope(body.scope);
    if (typeof body.name !== "string") {
      return NextResponse.json({ error: "name required" }, { status: 400 });
    }

    const hasEnabled = hasOwn(body, "enabled");
    const hasModelPatch = hasOwn(body, "model");
    const hasThinkingPatch = hasOwn(body, "thinking");
    const hasSpeedPatch = hasOwn(body, "fastMode");
    const fastMode = parseFastModeSelection(body.fastMode);
    if (hasSpeedPatch && body.fastMode !== null && !fastMode) return NextResponse.json({ error: "Invalid response speed" }, { status: 400 });
    if (hasEnabled && typeof body.enabled !== "boolean") {
      return NextResponse.json({ error: "enabled must be a boolean" }, { status: 400 });
    }
    if ((hasModelPatch || hasThinkingPatch || hasSpeedPatch) && scope !== "builtin" && scope !== "runtime") {
      return NextResponse.json({ error: "Model, thinking, and response speed patches are only supported for builtin or runtime" }, { status: 400 });
    }
    for (const field of ["model", "thinking"] as const) {
      if (!hasOwn(body, field)) continue;
      const value = body[field];
      if (value !== null && value !== false && typeof value !== "string") {
        return NextResponse.json({ error: `${field} must be a string, false, or null` }, { status: 400 });
      }
      if (value === false && scope !== "runtime") {
        return NextResponse.json({ error: `${field}=false is only supported for native runtime agents` }, { status: 400 });
      }
      if (field === "thinking" && typeof value === "string" && value !== "" && !(VALID_THINKING_LEVELS as readonly string[]).includes(value)) {
        return NextResponse.json({ error: "thinking must be one of off, minimal, low, medium, high, xhigh, or max" }, { status: 400 });
      }
    }

    if (scope === "runtime" && hasEnabled) {
      return NextResponse.json({ error: "enabled is not supported for runtime agents" }, { status: 400 });
    }
    if (scope !== "builtin" && scope !== "runtime" && !hasEnabled) {
      return NextResponse.json({ error: "enabled required" }, { status: 400 });
    }
    if (scope === "runtime" && !hasModelPatch && !hasThinkingPatch && !hasSpeedPatch) {
      return NextResponse.json({ error: "Model, thinking or response speed is required" }, { status: 400 });
    }
    if (scope === "builtin" && !hasEnabled && !hasModelPatch && !hasThinkingPatch && !hasSpeedPatch) {
      return NextResponse.json({ error: "Enabled, model, thinking, or response speed is required" }, { status: 400 });
    }

    const context = await verifiedParentContext(cwd, body.sessionId);
    const profiles = projectProfiles(cwd, context);
    const target = findProfile(profiles, scope, body.name);
    if (!target) {
      return NextResponse.json({ error: "Agent profile not found" }, { status: 404 });
    }

    if (scope === "runtime") {
      if (target.runtimeKind !== "native") {
        return NextResponse.json({ error: "External CLI agents own their model and thinking configuration" }, { status: 400 });
      }
      writePiSubagentOverride(target.name, {
        ...(hasModelPatch ? { model: overridePatchValue(body.model) } : {}),
        ...(hasThinkingPatch ? { thinking: overridePatchValue(body.thinking) } : {}),
        ...(hasSpeedPatch ? { fastMode: fastMode ?? null } : {}),
      });
      const profile = await profileAfterWrite(cwd, scope, target.name, body.sessionId);
      if (!profile) return NextResponse.json({ error: "Agent profile disappeared after write" }, { status: 500 });
      return NextResponse.json({ profile });
    }

    if (scope === "builtin") {
      if (hasEnabled) writeDisabledBuiltInSubagent(target.name, !(body.enabled as boolean));
      if (hasModelPatch || hasThinkingPatch || hasSpeedPatch) {
        writeBuiltInSubagentOverride(target.name, {
          ...(hasModelPatch ? { model: body.model === null ? null : body.model as string } : {}),
          ...(hasThinkingPatch ? { thinking: body.thinking === null ? null : body.thinking as string } : {}),
          ...(hasSpeedPatch ? { fastMode: fastMode === "default" ? null : fastMode ?? null } : {}),
        });
      }
      const profile = await profileAfterWrite(cwd, scope, target.name, body.sessionId);
      if (!profile) return NextResponse.json({ error: "Agent profile disappeared after write" }, { status: 500 });
      return NextResponse.json({ profile });
    }

    const updated = saveSubagentProfile(cwd, scope, { ...target, enabled: body.enabled as boolean });
    const profile = await profileAfterWrite(cwd, scope, updated.name, body.sessionId);
    return NextResponse.json({ profile: profile ?? updated });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: message }, { status: message === "Access denied" ? 403 : 400 });
  }
}

export async function DELETE(req: NextRequest) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }

  try {
    const parsed: unknown = await req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return NextResponse.json({ error: "JSON object required" }, { status: 400 });
    }
    const body = parsed as Record<string, unknown>;
    const cwd = await validateCwd(body.cwd);
    const scope = validateScope(body.scope);
    if (typeof body.name !== "string") {
      return NextResponse.json({ error: "name required" }, { status: 400 });
    }

    deleteSubagentProfile(cwd, scope, body.name);
    return NextResponse.json({ ok: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: message }, { status: message === "Access denied" ? 403 : 400 });
  }
}
