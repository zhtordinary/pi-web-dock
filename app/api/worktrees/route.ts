import { NextResponse } from "next/server";
import { existsSync } from "fs";
import { basename, dirname, join } from "node:path";
import {
  addWorktree,
  buildWorktreeGraph,
  findCurrentWorktreePath,
  inspectWorktreeNode,
  listRawWorktrees,
  removeWorktree,
  renameWorktreeBranch,
  resolveProject,
  worktreeRemovalRequiresForce,
} from "@/lib/worktree";
import { isExistingDirectory } from "@/lib/file-access";
import { projectIdentityKey } from "@/lib/project-identity";
import { readFavoriteState } from "@/lib/favorite-state";
import { isHiddenInState, readHiddenState } from "@/lib/hidden-state";
import { readSessionCategoryState, sessionCategoryFromState } from "@/lib/session-category-state";
import { localDeviceId } from "@/lib/activity-peers";
import { getRpcSession } from "@/lib/rpc-manager";
import { assertWorktreeRemovalSafe } from "@/lib/worktree-removal-safety";
import { getWorktreeAssociationRegistry, isCurrentAssociationSession } from "@/lib/worktree-association-runtime";
import type { UnverifiedWorktreeBinding, WorktreeSessionAssociation } from "@/lib/worktree-associations";

function parseOptionalNonNegativeInteger(value: string | null): number | undefined {
  if (value === null || value.trim() === "") return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { cwdMissingBody } from "@/lib/missing-cwd";

function validateCwd(cwd: string): NextResponse | null {
  if (!isExistingDirectory(cwd)) return NextResponse.json({ error: "cwd must be an existing directory" }, { status: 400 });
  return null;
}

type MutationBody = Record<string, unknown> & { cwd: string };

/** Shared admission for POST/PATCH/DELETE: trusted JSON request with an allowed, existing cwd. */
async function readMutationBody(req: Request): Promise<MutationBody | NextResponse> {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  if (!hasJsonContentType(req)) return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  const body = await req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "JSON object body is required" }, { status: 400 });
  }
  if (typeof body.cwd !== "string" || !body.cwd) {
    return NextResponse.json({ error: "cwd is required" }, { status: 400 });
  }
  const denied = validateCwd(body.cwd);
  if (denied) return denied;
  if (!existsSync(body.cwd)) {
    return NextResponse.json({ error: `Directory does not exist: ${body.cwd}` }, { status: 400 });
  }
  return body as MutationBody;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// GET /api/worktrees?cwd=&associations=1&graph=1&refresh=1&inspect=
export async function GET(req: Request) {
  try {
    const searchParams = new URL(req.url).searchParams;
    const cwd = searchParams.get("cwd");
    if (!cwd) {
      return NextResponse.json({ error: "cwd is required" }, { status: 400 });
    }
    const cwdExists = isExistingDirectory(cwd);
    const inspectPath = searchParams.get("inspect");
    if (!cwdExists && inspectPath) return validateCwd(cwd) ?? NextResponse.json({ error: "cwd must be an existing directory" }, { status: 400 });
    if (inspectPath) {
      try {
        const inspection = await inspectWorktreeNode(cwd, inspectPath, {
          commitLimit: parseOptionalNonNegativeInteger(searchParams.get("commitLimit")),
          commitSkip: parseOptionalNonNegativeInteger(searchParams.get("commitSkip")),
        });
        return NextResponse.json({ inspection });
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("Not a worktree of this repository:")) {
          return NextResponse.json({ error: "inspect path is not a registered worktree" }, { status: 400 });
        }
        throw error;
      }
    }

    let project = await resolveProject(cwd);
    if (!project.isGit) {
      const parent = dirname(cwd);
      const grandparent = dirname(parent);
      const fallbackRoot = basename(parent) === ".worktrees"
        ? grandparent
        : parent.endsWith("-worktrees")
          ? parent.slice(0, -"-worktrees".length)
          : null;
      if (fallbackRoot && existsSync(join(fallbackRoot, ".git"))) {
        const fallbackProject = await resolveProject(fallbackRoot);
        if (fallbackProject.isGit) {
          project = { ...fallbackProject, isWorktree: true, branch: basename(cwd), isTopLevel: true };
        }
      }
    }
    if (!cwdExists && !project.isWorktree) {
      if (!project.isGit) return validateCwd(cwd) ?? NextResponse.json({ error: "cwd must be an existing directory" }, { status: 400 });
      return NextResponse.json(cwdMissingBody(cwd), { status: 400 });
    }
    let rawWorktrees: Awaited<ReturnType<typeof listRawWorktrees>> = [];
    let currentWorktreePath: string | null = null;
    let isGit = true;
    let removedWorktree = false;
    try {
      rawWorktrees = await listRawWorktrees(cwd);
      currentWorktreePath = findCurrentWorktreePath(rawWorktrees, cwd);
      removedWorktree = project.isWorktree && currentWorktreePath === null;
    } catch {
      isGit = false;
      removedWorktree = project.isWorktree;
      try {
        rawWorktrees = await listRawWorktrees(project.projectRoot);
      } catch {
        rawWorktrees = [];
      }
    }
    const worktrees = rawWorktrees.map(({ path, branch, isMain }) => ({ path, branch, isMain }));
    const projectKey = projectIdentityKey(project.projectRoot);
    const wantsGraph = searchParams.get("graph") === "1";
    const wantsAssociations = searchParams.get("associations") === "1";
    const mainSessionId = searchParams.get("mainSessionId");
    let associatedSessions: Record<string, WorktreeSessionAssociation[]> = {};
    const unverifiedWorktreeBindings: UnverifiedWorktreeBinding[] = [];
    if (isGit && (wantsGraph || wantsAssociations)) {
      const registry = await getWorktreeAssociationRegistry();
      const favorites = wantsGraph ? (() => {
        try { return new Set(readFavoriteState().sessions); } catch { return new Set<string>(); }
      })() : undefined;
      const categoryState = wantsGraph ? (() => {
        try { return readSessionCategoryState(); } catch { return { to_discuss: [], to_revise: [], to_verify: [], completed: [] }; }
      })() : { to_discuss: [], to_revise: [], to_verify: [], completed: [] };
      const categoryBySessionId = new Map<string, "to_discuss" | "to_revise" | "to_verify" | "completed">();
      for (const id of [...categoryState.to_discuss, ...categoryState.to_revise, ...categoryState.to_verify, ...categoryState.completed]) {
        const category = sessionCategoryFromState(categoryState, id);
        if (category) categoryBySessionId.set(id, category);
      }
      associatedSessions = registry.lookup({
        projectRoot: project.projectRoot,
        worktrees: wantsGraph ? worktrees : worktrees.filter((worktree) => !worktree.isMain),
        unverifiedWorktrees: worktrees,
        favoriteSessionIds: favorites,
        categoryBySessionId,
        isCurrent: isCurrentAssociationSession,
        onUnverifiedBinding: (binding) => unverifiedWorktreeBindings.push(binding),
        runtime: wantsGraph ? (id) => {
          const rpc = getRpcSession(id);
          const execution = rpc?.getExecutionState?.();
          const status = rpc?.hasPendingUserInteraction() ? "waiting_user"
            : execution?.retrying ? "retrying"
            : rpc?.isRunning() || execution?.active === true ? "running" : "completed";
          return { status, ...(execution ? { execution } : {}) };
        } : undefined,
      });
      if (wantsGraph) {
        const hiddenState = (() => {
          try { return readHiddenState(); }
          catch { return null; /* Keep graph navigation conservative when visibility metadata is unavailable. */ }
        })();
        if (hiddenState) {
          const deviceId = localDeviceId();
          for (const path of Object.keys(associatedSessions)) {
            associatedSessions[path] = associatedSessions[path]!.map((session) => (
              isHiddenInState(hiddenState, deviceId, session.session.id, session.session.projectKey, session.archived)
                ? { ...session, hidden: true }
                : session
            ));
          }
        }
      }
      if (wantsGraph && mainSessionId !== null) {
        for (const worktree of worktrees) {
          if (worktree.isMain) {
            associatedSessions[worktree.path] = mainSessionId
              ? (associatedSessions[worktree.path] ?? []).filter((session) => session.id === mainSessionId)
              : [];
          }
        }
      }
    }
    const graph = wantsGraph && isGit
      ? await buildWorktreeGraph(existsSync(cwd) ? cwd : project.projectRoot, { forceRefresh: searchParams.get("refresh") === "1", worktrees: rawWorktrees })
      : undefined;
    const projectedGraph = graph ? {
      ...graph,
      worktrees: graph.worktrees.map((worktree) => ({
        ...worktree,
        associatedSessions: associatedSessions[worktree.path] ?? [],
      })),
    } : undefined;
    const sessionCwd = searchParams.get("sessionCwd");
    const sessionWorktreePath = sessionCwd && isExistingDirectory(sessionCwd) ? findCurrentWorktreePath(worktrees, sessionCwd) : null;
    return NextResponse.json({
      projectRoot: project.projectRoot,
      projectKey,
      isGit,
      isTopLevel: project.isTopLevel,
      currentWorktreePath,
      ...(searchParams.has("sessionCwd") ? { sessionWorktreePath } : {}),
      ...(removedWorktree ? { removedWorktree: true } : {}),
      worktrees,
      ...(isGit && wantsAssociations ? {
        associationsAvailable: true,
        worktreeAssociations: Object.fromEntries(worktrees.filter((worktree) => !worktree.isMain).map((worktree) => [
          worktree.path,
          (associatedSessions[worktree.path] ?? []).map(({ id, relations }) => ({ id, relations })),
        ])),
      } : {}),
      ...(unverifiedWorktreeBindings.length ? { unverifiedWorktreeBindings } : {}),
      ...(projectedGraph ? { graph: { ...projectedGraph, projectKey } } : {}),
      ...(graph?.githubRepository ? { githubRepository: graph.githubRepository } : {}),
      ...(graph?.githubUrl ? { githubUrl: graph.githubUrl } : {}),
    });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

// POST /api/worktrees  body: { cwd, branch }  →  { path, branch }
export async function POST(req: Request) {
  const body = await readMutationBody(req);
  if (body instanceof NextResponse) return body;
  const { branch } = body;
  if (typeof branch !== "string" || !branch.trim()) {
    return NextResponse.json({ error: "branch is required" }, { status: 400 });
  }
  try {
    return NextResponse.json(await addWorktree(body.cwd, branch));
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 400 });
  }
}

// PATCH /api/worktrees  body: { cwd, path, branch }  →  { path, branch }
export async function PATCH(req: Request) {
  const body = await readMutationBody(req);
  if (body instanceof NextResponse) return body;
  const { path, branch } = body;
  if (typeof path !== "string" || !path) {
    return NextResponse.json({ error: "path is required" }, { status: 400 });
  }
  if (typeof branch !== "string" || !branch.trim()) {
    return NextResponse.json({ error: "branch is required" }, { status: 400 });
  }
  try {
    return NextResponse.json(await renameWorktreeBranch(body.cwd, path, branch));
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 400 });
  }
}

// DELETE /api/worktrees  body: { cwd, path, allowIgnored? }
export async function DELETE(req: Request) {
  const body = await readMutationBody(req);
  if (body instanceof NextResponse) return body;
  const { path } = body;
  if (typeof path !== "string" || !path) {
    return NextResponse.json({ error: "path is required" }, { status: 400 });
  }
  const allowIgnored = body.allowIgnored === true;
  try {
    const identity = await assertWorktreeRemovalSafe(body.cwd, path, { allowIgnored });
    if (req.signal.aborted) throw new Error("Worktree safety unknown: the request was cancelled");
    await removeWorktree(body.cwd, path, false, identity, { allowIgnored });
    return NextResponse.json({ success: true });
  } catch (error) {
    const message = errorMessage(error);
    // Report dirty or unavailable safety evidence without offering a force retry.
    const dirty = worktreeRemovalRequiresForce(message);
    const ignored = /ignored files are present/i.test(message);
    const unmerged = /unmerged commits/i.test(message);
    const unsafe = message.startsWith("Worktree removal refused:") || message.startsWith("Worktree safety unknown:");
    return NextResponse.json({ error: message, dirty, ignored, unmerged }, { status: dirty || unsafe ? 409 : 400 });
  }
}
