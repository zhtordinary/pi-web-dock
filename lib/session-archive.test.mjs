import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

test("moves parent-owned child session tree and rewrites nested parent links", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-reader-session-archive-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, "agent");
  try {
    const { movePiSessionFile, getPiSessionRoots } = await createJiti(import.meta.url).import("./session-archive.ts");
    const { sessionsDir, archivedSessionsDir } = getPiSessionRoots();
    const projectDir = "project-a";
    const parent = join(sessionsDir, projectDir, "parent.jsonl");
    const childRoot = join(sessionsDir, projectDir, "parent");
    const child = join(childRoot, "run-1", "run-0", "session.jsonl");
    const nestedChild = join(childRoot, "run-1", "run-0", "session", "run-2", "run-0", "session.jsonl");
    const artifacts = join(sessionsDir, projectDir, "subagent-artifacts", "other-run.jsonl");
    const archivedParent = join(archivedSessionsDir, projectDir, "parent.jsonl");
    const archivedChildRoot = join(archivedSessionsDir, projectDir, "parent");
    const archivedChild = join(archivedChildRoot, "run-1", "run-0", "session.jsonl");
    const archivedNestedChild = join(archivedChildRoot, "run-1", "run-0", "session", "run-2", "run-0", "session.jsonl");

    mkdirSync(join(sessionsDir, projectDir), { recursive: true });
    mkdirSync(dirname(child), { recursive: true });
    mkdirSync(dirname(nestedChild), { recursive: true });
    mkdirSync(dirname(artifacts), { recursive: true });
    writeFileSync(parent, JSON.stringify({ type: "session", version: 3, id: "parent" }) + "\n");
    writeFileSync(child, JSON.stringify({ type: "session", version: 3, id: "child", parentSession: parent }) + "\nchild\n");
    writeFileSync(nestedChild, JSON.stringify({ type: "session", version: 3, id: "nested", parentSession: child }) + "\nnested\n");
    writeFileSync(artifacts, "shared artifact\n");

    assert.equal(movePiSessionFile(parent, true), archivedParent);
    assert.equal(readFileSync(archivedChild, "utf8").split("\n", 1)[0], JSON.stringify({ type: "session", version: 3, id: "child", parentSession: archivedParent }));
    assert.equal(readFileSync(archivedNestedChild, "utf8").split("\n", 1)[0], JSON.stringify({ type: "session", version: 3, id: "nested", parentSession: archivedChild }));
    assert.equal(readFileSync(artifacts, "utf8"), "shared artifact\n");
    assert.equal(movePiSessionFile(archivedParent, false), parent);
    assert.equal(readFileSync(child, "utf8").split("\n", 1)[0], JSON.stringify({ type: "session", version: 3, id: "child", parentSession: parent }));
    assert.equal(readFileSync(nestedChild, "utf8").split("\n", 1)[0], JSON.stringify({ type: "session", version: 3, id: "nested", parentSession: child }));
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("moves Reader subagents across lifecycle roots without changing independent forks", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-reader-owned-subagent-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, "agent");
  try {
    const { getPiSessionRoots, movePiSessionFile, movePiSessionToDeleted, prepareSessionMoveManifest, verifySessionMoveManifest } = await createJiti(import.meta.url).import("./session-archive.ts");
    const { sessionsDir, archivedSessionsDir, deletedSessionsDir } = getPiSessionRoots();
    const parent = join(sessionsDir, "project-a", "parent.jsonl");
    const native = join(sessionsDir, "project-a", "native.jsonl");
    const crossProject = join(sessionsDir, "project-b", "native-child.jsonl");
    const fork = join(sessionsDir, "project-a", "fork.jsonl");
    const side = join(sessionsDir, "project-a", "side.jsonl");
    const session = (id, parentSession) => ({ type: "session", id, ...(parentSession ? { parentSession } : {}) });
    const nativeMeta = (parentSessionId, parentSessionPath) => ({ type: "custom", customType: "pi-web:subagent", data: { version: 1, parentSessionId, parentSessionPath } });
    mkdirSync(dirname(parent), { recursive: true });
    mkdirSync(dirname(crossProject), { recursive: true });
    writeFileSync(parent, `${JSON.stringify(session("parent"))}\n`);
    writeFileSync(native, `${JSON.stringify(session("native", parent))}\n${JSON.stringify(nativeMeta("parent", parent))}\nnative\n`);
    writeFileSync(crossProject, `${JSON.stringify(session("nested", native))}\n${JSON.stringify(nativeMeta("native", native))}\nnested\n`);
    const forkContent = `${JSON.stringify(session("fork", parent))}\nfork\n`;
    writeFileSync(fork, forkContent);
    writeFileSync(side, `${JSON.stringify(session("side", parent))}\n${JSON.stringify({ type: "custom", customType: "pi-web:side", data: { version: 1, parentSessionId: "parent" } })}\n`);
    const archivedParent = join(archivedSessionsDir, "project-a", "parent.jsonl");
    const manifest = prepareSessionMoveManifest(parent, archivedParent, "archive");
    assert.deepEqual(new Set(manifest.members.map(({ id }) => id)), new Set(["parent", "native", "nested", "side"]));
    assert.equal(verifySessionMoveManifest(manifest, "source"), true);
    assert.equal(movePiSessionFile(parent, true), archivedParent);
    assert.equal(verifySessionMoveManifest(manifest, "target"), true);
    assert.equal(readFileSync(fork, "utf8"), forkContent);
    assert.equal(JSON.parse(readFileSync(join(archivedSessionsDir, "project-a", "native.jsonl"), "utf8").split("\n", 1)[0]).parentSession, archivedParent);
    assert.equal(movePiSessionFile(archivedParent, false), parent);
    assert.equal(readFileSync(fork, "utf8"), forkContent);
    assert.equal(existsSync(native), true);
    assert.equal(existsSync(crossProject), true);
    assert.equal(movePiSessionToDeleted(parent), join(deletedSessionsDir, "project-a", "parent.jsonl"));
    assert.equal(existsSync(join(deletedSessionsDir, "project-a", "native.jsonl")), true);
    assert.equal(existsSync(join(deletedSessionsDir, "project-b", "native-child.jsonl")), true);
    assert.equal(readFileSync(fork, "utf8"), forkContent);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("an idempotent restore moves an owned native child left in the archived root", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-reader-owned-idempotent-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, "agent");
  try {
    const { getPiSessionRoots, movePiSessionFile } = await createJiti(import.meta.url).import("./session-archive.ts");
    const { sessionsDir, archivedSessionsDir } = getPiSessionRoots();
    const parent = join(sessionsDir, "project", "parent.jsonl");
    const oldParent = join(archivedSessionsDir, "project", "parent.jsonl");
    const oldChild = join(archivedSessionsDir, "other-project", "native.jsonl");
    const child = join(sessionsDir, "other-project", "native.jsonl");
    mkdirSync(dirname(parent), { recursive: true });
    mkdirSync(dirname(oldChild), { recursive: true });
    writeFileSync(parent, `${JSON.stringify({ type: "session", id: "parent" })}\n`);
    writeFileSync(oldChild, `${JSON.stringify({ type: "session", id: "native", parentSession: oldParent })}\n${JSON.stringify({ type: "custom", customType: "pi-web:subagent", data: { version: 1, parentSessionId: "parent", parentSessionPath: oldParent } })}\n`);
    assert.equal(movePiSessionFile(parent, false), parent);
    assert.equal(existsSync(oldChild), false);
    const lines = readFileSync(child, "utf8").split("\n");
    assert.equal(JSON.parse(lines[0]).parentSession, parent);
    assert.equal(JSON.parse(lines[1]).data.parentSessionPath, parent);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("moves a session bundle between project directories and rewrites persisted cwd fields", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-reader-session-project-move-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, "agent");
  try {
    const { getPiSessionRoots, listSideSessionFiles, movePiSessionFileToPath, rewriteSessionCwd } = await createJiti(import.meta.url).import("./session-archive.ts");
    const { sessionsDir } = getPiSessionRoots();
    const source = join(sessionsDir, "project-a", "parent.jsonl");
    const target = join(sessionsDir, "project-b", "parent.jsonl");
    const child = join(sessionsDir, "project-a", "parent", "run-0", "session.jsonl");
    const side = join(sessionsDir, "project-a", "side.jsonl");
    const native = join(sessionsDir, "project-a", "native.jsonl");
    const targetChild = join(sessionsDir, "project-b", "parent", "run-0", "session.jsonl");
    const targetSide = join(sessionsDir, "project-b", "side.jsonl");
    const targetNative = join(sessionsDir, "project-b", "native.jsonl");
    const sidecar = `${source}.acp.json`;
    const targetSidecar = `${target}.acp.json`;
    mkdirSync(dirname(child), { recursive: true });
    writeFileSync(source, [
      JSON.stringify({ type: "session", version: 3, id: "parent", cwd: "/tmp/project-a" }),
      JSON.stringify({ type: "message", id: "m1", cwd: "/tmp/project-a", message: { role: "user", content: "move" } }),
      "",
    ].join("\n"));
    writeFileSync(sidecar, "acp sidecar\n");
    writeFileSync(child, `${JSON.stringify({ type: "session", version: 3, id: "child", cwd: "/tmp/child", parentSession: source})}\nchild\n`);
    writeFileSync(native, `${JSON.stringify({ type: "session", id: "native", parentSession: source })}\n${JSON.stringify({ type: "custom", customType: "pi-web:subagent", data: { version: 1, parentSessionId: "parent", parentSessionPath: source } })}\n`);
    writeFileSync(side, [
      JSON.stringify({ type: "session", version: 3, id: "side", parentSession: source }),
      JSON.stringify({ type: "custom", customType: "pi-web:side", data: { version: 1, parentSessionId: "parent" } }),
      "side\n",
    ].join("\n"));

    assert.deepEqual(listSideSessionFiles(source), [side]);
    assert.equal(movePiSessionFileToPath(source, target), target);
    assert.equal(existsSync(source), false);
    assert.equal(existsSync(child), false);
    assert.equal(existsSync(side), false);
    assert.equal(existsSync(targetChild), true);
    assert.equal(existsSync(targetSide), true);
    assert.equal(existsSync(native), false);
    assert.equal(JSON.parse(readFileSync(targetNative, "utf8").split("\n")[0]).parentSession, target);
    assert.equal(JSON.parse(readFileSync(targetNative, "utf8").split("\n")[1]).data.parentSessionPath, target);
    assert.equal(existsSync(sidecar), false);
    assert.equal(existsSync(targetSidecar), true);
    assert.equal(readFileSync(targetChild, "utf8").split("\n", 1)[0], JSON.stringify({ type: "session", version: 3, id: "child", cwd: "/tmp/child", parentSession: target }));
    assert.equal(readFileSync(targetSide, "utf8").split("\n", 1)[0], JSON.stringify({ type: "session", version: 3, id: "side", parentSession: target }));
    assert.equal(rewriteSessionCwd(target, "/tmp/project-b"), true);
    const movedRows = readFileSync(target, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(movedRows[0].cwd, "/tmp/project-b");
    assert.equal(movedRows[1].cwd, "/tmp/project-b");
    assert.equal(movedRows[1].message.content, "move");
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("moves side sessions with their parent across archive and deleted roots", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-reader-side-session-lifecycle-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, "agent");
  try {
    const { getPiSessionRoots, listSideSessionFiles, movePiSessionFile, movePiSessionToDeleted } = await createJiti(import.meta.url).import("./session-archive.ts");
    const { sessionsDir, archivedSessionsDir, deletedSessionsDir } = getPiSessionRoots();
    const projectDir = "project-a";
    const parent = join(sessionsDir, projectDir, "parent.jsonl");
    const side = join(sessionsDir, projectDir, "side.jsonl");
    const archivedParent = join(archivedSessionsDir, projectDir, "parent.jsonl");
    const archivedSide = join(archivedSessionsDir, projectDir, "side.jsonl");
    const deletedParent = join(deletedSessionsDir, projectDir, "parent.jsonl");
    const deletedSide = join(deletedSessionsDir, projectDir, "side.jsonl");
    mkdirSync(dirname(parent), { recursive: true });
    writeFileSync(parent, `${JSON.stringify({ type: "session", version: 3, id: "parent" })}\n`);
    writeFileSync(side, [
      JSON.stringify({ type: "session", version: 3, id: "side", parentSession: parent }),
      JSON.stringify({ type: "custom", customType: "pi-web:side", data: { version: 1, parentSessionId: "parent", createdAt: "2026-01-01T00:00:00.000Z" } }),
      "side history",
      "",
    ].join("\n"));

    assert.deepEqual(listSideSessionFiles(parent), [side]);
    assert.equal(movePiSessionFile(parent, true), archivedParent);
    assert.equal(existsSync(parent), false);
    assert.equal(existsSync(side), false);
    assert.equal(readFileSync(archivedSide, "utf8").split("\n", 1)[0], JSON.stringify({ type: "session", version: 3, id: "side", parentSession: archivedParent }));

    assert.equal(movePiSessionFile(archivedParent, false), parent);
    assert.equal(readFileSync(side, "utf8").split("\n", 1)[0], JSON.stringify({ type: "session", version: 3, id: "side", parentSession: parent }));
    assert.equal(movePiSessionToDeleted(parent), deletedParent);
    assert.equal(existsSync(parent), false);
    assert.equal(existsSync(side), false);
    assert.equal(readFileSync(deletedSide, "utf8").split("\n", 1)[0], JSON.stringify({ type: "session", version: 3, id: "side", parentSession: deletedParent }));
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("reconciles disjoint child trees after a legacy child-only archive", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-reader-session-archive-split-tree-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, "agent");
  try {
    const { movePiSessionFile, getPiSessionRoots } = await createJiti(import.meta.url).import("./session-archive.ts");
    const { sessionsDir, archivedSessionsDir } = getPiSessionRoots();
    const parent = join(sessionsDir, "project-a", "parent.jsonl");
    const sourceChildRoot = join(sessionsDir, "project-a", "parent");
    const sourceChild = join(sourceChildRoot, "keep", "run-0", "session.jsonl");
    const sourceSidecar = join(sourceChildRoot, "moved", "run-0", "session.jsonl.writer.sqlite");
    const targetChildRoot = join(archivedSessionsDir, "project-a", "parent");
    const targetChild = join(targetChildRoot, "moved", "run-0", "session.jsonl");
    const archivedParent = join(archivedSessionsDir, "project-a", "parent.jsonl");

    mkdirSync(dirname(sourceChild), { recursive: true });
    mkdirSync(dirname(sourceSidecar), { recursive: true });
    mkdirSync(dirname(targetChild), { recursive: true });
    writeFileSync(parent, `${JSON.stringify({ type: "session", version: 3, id: "parent" })}\n`);
    writeFileSync(sourceChild, `${JSON.stringify({ type: "session", version: 3, id: "keep", parentSession: parent })}\nkeep\n`);
    writeFileSync(sourceSidecar, "");
    writeFileSync(targetChild, `${JSON.stringify({ type: "session", version: 3, id: "moved", parentSession: parent })}\nmoved\n`);

    assert.equal(movePiSessionFile(parent, true), archivedParent);
    assert.equal(existsSync(parent), false);
    assert.equal(existsSync(sourceChild), false);
    assert.equal(existsSync(sourceSidecar), true);
    assert.equal(readFileSync(join(targetChildRoot, "keep", "run-0", "session.jsonl"), "utf8").split("\n", 1)[0], JSON.stringify({ type: "session", version: 3, id: "keep", parentSession: archivedParent }));
    assert.equal(readFileSync(targetChild, "utf8").split("\n", 1)[0], JSON.stringify({ type: "session", version: 3, id: "moved", parentSession: archivedParent }));
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("moves past writer-only source child residue while retaining archived children", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-reader-session-archive-writer-residue-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, "agent");
  try {
    const { movePiSessionFile, getPiSessionRoots } = await createJiti(import.meta.url).import("./session-archive.ts");
    const { sessionsDir, archivedSessionsDir } = getPiSessionRoots();
    const parent = join(sessionsDir, "project-a", "parent.jsonl");
    const sourceChildRoot = join(sessionsDir, "project-a", "parent");
    const sourceSidecar = join(sourceChildRoot, "session.jsonl.writer.sqlite");
    const targetChild = join(archivedSessionsDir, "project-a", "parent", "child", "run-0", "session.jsonl");
    const archivedParent = join(archivedSessionsDir, "project-a", "parent.jsonl");

    mkdirSync(dirname(sourceSidecar), { recursive: true });
    mkdirSync(dirname(targetChild), { recursive: true });
    writeFileSync(parent, `${JSON.stringify({ type: "session", version: 3, id: "parent" })}\n`);
    writeFileSync(sourceSidecar, "writer\n");
    writeFileSync(targetChild, `${JSON.stringify({ type: "session", version: 3, id: "child", parentSession: parent })}\nchild\n`);

    assert.equal(movePiSessionFile(parent, true), archivedParent);
    assert.equal(existsSync(parent), false);
    assert.equal(existsSync(sourceSidecar), true);
    assert.equal(readFileSync(targetChild, "utf8").split("\n", 1)[0], JSON.stringify({ type: "session", version: 3, id: "child", parentSession: archivedParent }));
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("moves a deleted session bundle into TokenMonitor deleted_sessions", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-reader-session-deleted-move-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, "agent");
  try {
    const { movePiSessionToDeleted, getPiSessionRoots } = await createJiti(import.meta.url).import("./session-archive.ts");
    const { sessionsDir, deletedSessionsDir } = getPiSessionRoots();
    const parent = join(sessionsDir, "project-a", "parent.jsonl");
    const child = join(sessionsDir, "project-a", "parent", "run-1", "session.jsonl");
    const deletedParent = join(deletedSessionsDir, "project-a", "parent.jsonl");
    const deletedChild = join(deletedSessionsDir, "project-a", "parent", "run-1", "session.jsonl");
    const sibling = join(sessionsDir, "project-a", "sibling.jsonl");
    const siblingOriginal = `${JSON.stringify({ type: "session", id: "sibling", parentSession: parent })}\n`;
    const external = join(sessionsDir, "project-a", "subagent-artifacts", "trace.jsonl");

    mkdirSync(dirname(child), { recursive: true });
    mkdirSync(dirname(sibling), { recursive: true });
    mkdirSync(dirname(external), { recursive: true });
    writeFileSync(parent, `${JSON.stringify({ type: "session", id: "parent" })}\n`);
    writeFileSync(child, `${JSON.stringify({ type: "session", id: "child", parentSession: parent })}\nchild\n`);
    writeFileSync(sibling, siblingOriginal);
    writeFileSync(external, "artifact\n");

    assert.equal(movePiSessionToDeleted(parent, [{
      path: sibling,
      originalContent: siblingOriginal,
      nextContent: `${JSON.stringify({ type: "session", id: "sibling" })}\n`,
    }]), deletedParent);
    assert.equal(existsSync(parent), false);
    assert.equal(existsSync(join(sessionsDir, "project-a", "parent")), false);
    assert.equal(readFileSync(deletedChild, "utf8").split("\n", 1)[0], JSON.stringify({ type: "session", id: "child", parentSession: deletedParent }));
    assert.equal(JSON.parse(readFileSync(sibling, "utf8"))["parentSession"], undefined);
    assert.equal(readFileSync(external, "utf8"), "artifact\n");
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("prepares and verifies a direct deleted-session move without archiving first", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-reader-session-delete-manifest-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, "agent");
  try {
    const { getPiSessionRoots, movePiSessionToDeleted, prepareSessionMoveManifest, verifySessionMoveManifest } = await createJiti(import.meta.url).import("./session-archive.ts");
    const { sessionsDir, deletedSessionsDir, archivedSessionsDir } = getPiSessionRoots();
    const parent = join(sessionsDir, "project-a", "parent.jsonl");
    const child = join(sessionsDir, "project-a", "parent", "run-0", "session.jsonl");
    const sibling = join(sessionsDir, "project-a", "sibling.jsonl");
    const siblingOriginal = `${JSON.stringify({ type: "session", id: "sibling", parentSession: parent })}\n`;
    const siblingNext = `${JSON.stringify({ type: "session", id: "sibling" })}\n`;
    const deletedParent = join(deletedSessionsDir, "project-a", "parent.jsonl");
    mkdirSync(dirname(child), { recursive: true });
    writeFileSync(parent, `${JSON.stringify({ type: "session", id: "parent" })}\n`);
    writeFileSync(child, `${JSON.stringify({ type: "session", id: "child", parentSession: parent })}\nchild\n`);
    writeFileSync(sibling, siblingOriginal);
    const manifest = prepareSessionMoveManifest(parent, deletedParent, "delete", [{ path: sibling, originalContent: siblingOriginal, nextContent: siblingNext }]);
    assert.equal(manifest.destination, "delete");
    assert.equal(verifySessionMoveManifest(manifest, "source"), true);
    assert.equal(movePiSessionToDeleted(parent, manifest.reparentedChildren), deletedParent);
    assert.equal(verifySessionMoveManifest(manifest, "target"), true);
    assert.equal(existsSync(join(archivedSessionsDir, "project-a", "parent.jsonl")), false);
    assert.equal(readFileSync(sibling, "utf8"), siblingNext);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("refuses child-tree target collision without moving the parent", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-reader-session-archive-conflict-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, "agent");
  try {
    const { movePiSessionFile, getPiSessionRoots } = await createJiti(import.meta.url).import("./session-archive.ts");
    const { sessionsDir, archivedSessionsDir } = getPiSessionRoots();
    const parent = join(sessionsDir, "project-a", "parent.jsonl");
    const childRoot = join(sessionsDir, "project-a", "parent");
    const targetChildRoot = join(archivedSessionsDir, "project-a", "parent");
    mkdirSync(join(sessionsDir, "project-a"), { recursive: true });
    mkdirSync(dirname(join(childRoot, "run-0", "session.jsonl")), { recursive: true });
    mkdirSync(targetChildRoot, { recursive: true });
    writeFileSync(parent, JSON.stringify({ type: "session", version: 3, id: "parent" }) + "\n");
    writeFileSync(join(childRoot, "run-0", "session.jsonl"), JSON.stringify({ type: "session", version: 3, id: "child", parentSession: parent }) + "\n");
    writeFileSync(join(targetChildRoot, "marker.txt"), "existing\n");

    assert.throws(() => movePiSessionFile(parent, true), /Session child archive target already exists/);
    assert.equal(readFileSync(parent, "utf8").includes('"id":"parent"'), true);
    assert.equal(readFileSync(join(targetChildRoot, "marker.txt"), "utf8"), "existing\n");
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});


test("rolls back child moves when a later merge conflict aborts the archive", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-reader-session-archive-rollback-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, "agent");
  try {
    const { getPiSessionRoots, movePiSessionFile, SessionArchiveConflictError } = await createJiti(import.meta.url).import("./session-archive.ts");
    const { sessionsDir, archivedSessionsDir } = getPiSessionRoots();
    const parent = join(sessionsDir, "project-a", "parent.jsonl");
    const sourceChildRoot = join(sessionsDir, "project-a", "parent");
    const targetChildRoot = join(archivedSessionsDir, "project-a", "parent");
    const sourceA = join(sourceChildRoot, "a", "run-0", "session.jsonl");
    const sourceB = join(sourceChildRoot, "b", "run-0", "session.jsonl");
    const targetB = join(targetChildRoot, "b", "run-0", "session.jsonl");

    mkdirSync(dirname(sourceA), { recursive: true });
    mkdirSync(dirname(sourceB), { recursive: true });
    mkdirSync(dirname(targetB), { recursive: true });
    writeFileSync(parent, `${JSON.stringify({ type: "session", version: 3, id: "parent" })}\n`);
    writeFileSync(sourceA, `${JSON.stringify({ type: "session", version: 3, id: "a", parentSession: parent })}\na\n`);
    writeFileSync(sourceB, `${JSON.stringify({ type: "session", version: 3, id: "b", parentSession: parent })}\nb\n`);
    writeFileSync(targetB, `${JSON.stringify({ type: "session", version: 3, id: "existing", parentSession: parent })}\nexisting\n`);

    assert.throws(() => movePiSessionFile(parent, true), SessionArchiveConflictError);
    assert.equal(existsSync(sourceA), true);
    assert.equal(existsSync(join(targetChildRoot, "a")), false);
    assert.equal(existsSync(parent), true);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("rejects a changed sibling before rewriting its transcript", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-reader-session-archive-cas-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, "agent");
  try {
    const { getPiSessionRoots, movePiSessionFile, SessionArchiveConflictError } = await createJiti(import.meta.url).import("./session-archive.ts");
    const { sessionsDir, archivedSessionsDir } = getPiSessionRoots();
    const parent = join(sessionsDir, "project-a", "parent.jsonl");
    const sibling = join(sessionsDir, "project-a", "child.jsonl");
    mkdirSync(dirname(parent), { recursive: true });
    writeFileSync(parent, `${JSON.stringify({ type: "session", version: 3, id: "parent" })}\n`);
    writeFileSync(sibling, "external append\n");

    assert.throws(() => movePiSessionFile(parent, true, [{
      path: sibling,
      originalContent: "old content\n",
      nextContent: "rewritten\n",
    }]), SessionArchiveConflictError);
    assert.equal(existsSync(parent), true);
    assert.equal(existsSync(join(archivedSessionsDir, "project-a", "parent.jsonl")), false);
    assert.equal(readFileSync(sibling, "utf8"), "external append\n");
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("refuses overwriting an existing opposite-root session file", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-reader-session-archive-file-conflict-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, "agent");
  try {
    const { getPiSessionRoots, movePiSessionFile, SessionArchiveConflictError } = await createJiti(import.meta.url).import("./session-archive.ts");
    const { sessionsDir, archivedSessionsDir } = getPiSessionRoots();
    const source = join(sessionsDir, "project-a", "session.jsonl");
    const target = join(archivedSessionsDir, "project-a", "session.jsonl");
    mkdirSync(dirname(source), { recursive: true });
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(source, JSON.stringify({ type: "session", version: 3, id: "file-conflict" }) + "\n");
    writeFileSync(target, "keep-existing\n");

    assert.throws(() => movePiSessionFile(source, true), SessionArchiveConflictError);
    assert.equal(readFileSync(source, "utf8").includes('"id":"file-conflict"'), true);
    assert.equal(readFileSync(target, "utf8"), "keep-existing\n");
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("refuses a different target filename with the same session id", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-reader-session-archive-id-collision-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, "agent");
  try {
    const { getPiSessionRoots, movePiSessionFile, SessionArchiveConflictError } = await createJiti(import.meta.url).import("./session-archive.ts");
    const { sessionsDir, archivedSessionsDir } = getPiSessionRoots();
    const source = join(sessionsDir, "project-a", "active.jsonl");
    const target = join(archivedSessionsDir, "project-a", "active.jsonl");
    const otherTarget = join(archivedSessionsDir, "project-a", "older-name.jsonl");
    mkdirSync(dirname(source), { recursive: true });
    mkdirSync(dirname(target), { recursive: true });
    const header = JSON.stringify({ type: "session", version: 3, id: "same-id" });
    writeFileSync(source, `${header}\nactive\n`);
    writeFileSync(otherTarget, `${header}\narchived\n`);

    assert.throws(() => movePiSessionFile(source, true), SessionArchiveConflictError);
    assert.equal(existsSync(source), true);
    assert.equal(existsSync(otherTarget), true);
    assert.equal(existsSync(target), false);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("detects duplicate IDs when the session header is larger than the short scan window", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-reader-session-archive-long-header-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, "agent");
  try {
    const { getPiSessionRoots, movePiSessionFile, SessionArchiveConflictError } = await createJiti(import.meta.url).import("./session-archive.ts");
    const { sessionsDir, archivedSessionsDir } = getPiSessionRoots();
    const source = join(sessionsDir, "project-a", "active.jsonl");
    const target = join(archivedSessionsDir, "project-a", "active.jsonl");
    const otherTarget = join(archivedSessionsDir, "project-a", "older-name.jsonl");
    mkdirSync(dirname(source), { recursive: true });
    mkdirSync(dirname(target), { recursive: true });
    const header = { type: "session", version: 3, id: "long-header-id", padding: "x".repeat(3 * 1024) };
    const headerLine = JSON.stringify(header);
    assert.ok(headerLine.length > 2048);
    writeFileSync(source, `${headerLine}\nactive\n`);
    writeFileSync(otherTarget, `${headerLine}\narchived\n`);

    assert.throws(() => movePiSessionFile(source, true), SessionArchiveConflictError);
    assert.equal(existsSync(source), true);
    assert.equal(existsSync(otherTarget), true);
    assert.equal(existsSync(target), false);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("reconciles a stale opposite-root copy and makes retries idempotent", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-reader-session-archive-reconcile-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, "agent");
  try {
    const { getPiSessionRoots, movePiSessionFile } = await createJiti(import.meta.url).import("./session-archive.ts");
    const { sessionsDir, archivedSessionsDir } = getPiSessionRoots();
    const source = join(sessionsDir, "project-a", "session.jsonl");
    const target = join(archivedSessionsDir, "project-a", "session.jsonl");
    mkdirSync(dirname(source), { recursive: true });
    mkdirSync(dirname(target), { recursive: true });
    const header = JSON.stringify({ type: "session", version: 3, id: "reconcile" });
    const oldContent = `${header}\nold\n`;
    const latestContent = `${oldContent}new\n`;
    writeFileSync(source, latestContent);
    writeFileSync(target, oldContent);

    assert.equal(movePiSessionFile(source, true), target);
    assert.equal(readFileSync(target, "utf8"), latestContent);
    assert.equal(existsSync(source), false);
    assert.equal(movePiSessionFile(source, true), target);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("unarchives past a headerless fragment left by a late writer", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-reader-session-archive-fragment-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, "agent");
  try {
    const { getPiSessionRoots, movePiSessionFile } = await createJiti(import.meta.url).import("./session-archive.ts");
    const { sessionsDir, archivedSessionsDir } = getPiSessionRoots();
    const source = join(archivedSessionsDir, "project-a", "session.jsonl");
    const target = join(sessionsDir, "project-a", "session.jsonl");
    const sourceChildRoot = join(archivedSessionsDir, "project-a", "session");
    mkdirSync(dirname(source), { recursive: true });
    mkdirSync(dirname(target), { recursive: true });
    mkdirSync(join(sourceChildRoot, "run-0"), { recursive: true });
    const realContent = `${JSON.stringify({ type: "session", version: 3, id: "frag", cwd: "/tmp/project-a" })}\nmsg\n`;
    writeFileSync(source, realContent);
    writeFileSync(join(sourceChildRoot, "run-0", "session.jsonl"), JSON.stringify({ type: "session", version: 3, id: "child" }) + "\n");
    // A late writer recreated the active path with one control entry only.
    writeFileSync(target, JSON.stringify({ type: "custom", customType: "plan-mode-state", data: { enabled: false } }) + "\n");

    assert.equal(movePiSessionFile(source, false), target);
    assert.equal(readFileSync(target, "utf8"), realContent);
    assert.equal(existsSync(source), false);
    assert.equal(existsSync(join(sessionsDir, "project-a", "session", "run-0", "session.jsonl")), true);
    // The residue is preserved for inspection, never deleted.
    const backupDir = join(tempRoot, "agent", "session-repair-backups", "archive-collisions");
    assert.equal(readdirSync(backupDir).some((name) => name.includes("stale-fragment")), true);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("archiving keeps the session and preserves the residue left on the active path", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-reader-session-archive-residue-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, "agent");
  try {
    const { getPiSessionRoots, movePiSessionFile } = await createJiti(import.meta.url).import("./session-archive.ts");
    const { sessionsDir, archivedSessionsDir } = getPiSessionRoots();
    const source = join(sessionsDir, "project-a", "session.jsonl");
    const target = join(archivedSessionsDir, "project-a", "session.jsonl");
    mkdirSync(dirname(source), { recursive: true });
    mkdirSync(dirname(target), { recursive: true });
    const realContent = `${JSON.stringify({ type: "session", version: 3, id: "residue", cwd: "/tmp/project-a" })}\nmsg\n`;
    writeFileSync(target, realContent);
    writeFileSync(source, JSON.stringify({ type: "custom", customType: "plan-mode-state", data: { enabled: false } }) + "\n");

    assert.equal(movePiSessionFile(source, true), target);
    assert.equal(readFileSync(target, "utf8"), realContent);
    assert.equal(existsSync(source), false);
    const backupDir = join(tempRoot, "agent", "session-repair-backups", "archive-collisions");
    assert.equal(readdirSync(backupDir).some((name) => name.includes("stale-fragment")), true);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("stays fail-closed when neither side is a session file", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-reader-session-archive-bothfrag-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, "agent");
  try {
    const { getPiSessionRoots, movePiSessionFile, SessionArchiveConflictError } = await createJiti(import.meta.url).import("./session-archive.ts");
    const { sessionsDir, archivedSessionsDir } = getPiSessionRoots();
    const source = join(sessionsDir, "project-a", "session.jsonl");
    const target = join(archivedSessionsDir, "project-a", "session.jsonl");
    mkdirSync(dirname(source), { recursive: true });
    mkdirSync(dirname(target), { recursive: true });
    const fragment = JSON.stringify({ type: "custom", customType: "plan-mode-state", data: { enabled: false } }) + "\n";
    writeFileSync(source, fragment);
    writeFileSync(target, fragment);

    assert.throws(() => movePiSessionFile(source, true), SessionArchiveConflictError);
    assert.equal(existsSync(source), true);
    assert.equal(existsSync(target), true);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("stays fail-closed when a residue move left the child tree behind", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-reader-session-archive-strandedchild-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, "agent");
  try {
    const { getPiSessionRoots, movePiSessionFile, SessionArchiveConflictError } = await createJiti(import.meta.url).import("./session-archive.ts");
    const { sessionsDir, archivedSessionsDir } = getPiSessionRoots();
    // Interrupted move: the parent already reached the target, but its child
    // tree is still on the source side, whose path holds only a residue.
    const source = join(sessionsDir, "project-a", "session.jsonl");
    const target = join(archivedSessionsDir, "project-a", "session.jsonl");
    const sourceChildRoot = join(sessionsDir, "project-a", "session");
    mkdirSync(dirname(source), { recursive: true });
    mkdirSync(dirname(target), { recursive: true });
    mkdirSync(join(sourceChildRoot, "run-0"), { recursive: true });
    writeFileSync(join(sourceChildRoot, "run-0", "session.jsonl"), JSON.stringify({ type: "session", version: 3, id: "stranded" }) + "\n");
    writeFileSync(target, `${JSON.stringify({ type: "session", version: 3, id: "stranded", cwd: "/tmp/project-a" })}\nmsg\n`);
    writeFileSync(source, JSON.stringify({ type: "custom", customType: "plan-mode-state", data: { enabled: false } }) + "\n");

    assert.throws(() => movePiSessionFile(source, true), SessionArchiveConflictError);
    assert.equal(existsSync(join(sourceChildRoot, "run-0", "session.jsonl")), true);
    assert.equal(existsSync(source), true);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("flags recent session writes but allows settled files", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-reader-session-archive-mtime-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, "agent");
  try {
    const { isSessionFileRecentlyChanged } = await createJiti(import.meta.url).import("./session-archive.ts");
    const file = join(tempRoot, "session.jsonl");
    writeFileSync(file, "session\n");
    assert.equal(isSessionFileRecentlyChanged(file), true);
    const old = (Date.now() - 120_000) / 1000;
    utimesSync(file, old, old);
    assert.equal(isSessionFileRecentlyChanged(file), false);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("does not reblock an unchanged file after a Reader-owned move", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-reader-session-archive-owned-move-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, "agent");
  try {
    const { getPiSessionRoots, isSessionFileRecentlyChanged, movePiSessionFile } = await createJiti(import.meta.url).import("./session-archive.ts");
    const { sessionsDir } = getPiSessionRoots();
    const source = join(sessionsDir, "project-a", "session.jsonl");
    mkdirSync(dirname(source), { recursive: true });
    writeFileSync(source, JSON.stringify({ type: "session", version: 3, id: "owned-move" }) + "\n");

    const archived = movePiSessionFile(source, true);
    assert.equal(isSessionFileRecentlyChanged(archived), false);
    const restored = movePiSessionFile(archived, false);
    assert.equal(isSessionFileRecentlyChanged(restored), false);

    writeFileSync(restored, "external write\n", { flag: "a" });
    assert.equal(isSessionFileRecentlyChanged(restored), true);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
test("TokenMonitor metadata sync stays optional and clears stale lifecycle flags", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-reader-token-monitor-optional-"));
  try {
    const { setTokenMonitorArchivedFlag, setTokenMonitorDeletedFlag, clearTokenMonitorLifecycleFlags } = await createJiti(import.meta.url).import("./session-archive.ts");
    const id = "019feb1d-ab83-7000-abe8-439b85a17043";
    const stem = `2026-08-03T18-06-31-836Z_${id}`;
    const sessionFile = join(tempRoot, `${stem}.jsonl`);
    const storageDir = join(tempRoot, "token-monitor");
    writeFileSync(sessionFile, `${JSON.stringify({ type: "session", id })}\n`);

    setTokenMonitorArchivedFlag(sessionFile, true, storageDir);
    assert.equal(existsSync(storageDir), false, "Reader must not create TokenMonitor storage");

    mkdirSync(storageDir, { recursive: true });
    writeFileSync(join(storageDir, "pi-token-window-monitor.archived.json"), JSON.stringify({ [id]: true, [stem]: true, other: true }));
    writeFileSync(join(storageDir, "pi-token-window-monitor.deleted.json"), JSON.stringify({ [id]: true, [stem]: true, other: true }));
    setTokenMonitorArchivedFlag(sessionFile, false, storageDir);
    assert.deepEqual(JSON.parse(readFileSync(join(storageDir, "pi-token-window-monitor.archived.json"), "utf8")), { other: true });
    setTokenMonitorDeletedFlag(sessionFile, false, storageDir);
    assert.deepEqual(JSON.parse(readFileSync(join(storageDir, "pi-token-window-monitor.deleted.json"), "utf8")), { other: true });
    setTokenMonitorDeletedFlag(sessionFile, true, storageDir);
    assert.deepEqual(JSON.parse(readFileSync(join(storageDir, "pi-token-window-monitor.deleted.json"), "utf8")), { other: true, [id]: true });

    clearTokenMonitorLifecycleFlags(sessionFile, storageDir);
    assert.deepEqual(JSON.parse(readFileSync(join(storageDir, "pi-token-window-monitor.deleted.json"), "utf8")), { other: true });
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});


test("permanent delete removes parent-owned nested tree but not external child", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-reader-session-delete-tree-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, "agent");
  try {
    const { deletePiSessionTree, getPiSessionRoots } = await createJiti(import.meta.url).import("./session-archive.ts");
    const { sessionsDir } = getPiSessionRoots();
    const parent = join(sessionsDir, "project-a", "parent.jsonl");
    const ownedChild = join(sessionsDir, "project-a", "parent", "run-1", "run-0", "session.jsonl");
    const ownedArtifact = join(sessionsDir, "project-a", "parent", "subagent-artifacts", "trace.jsonl");
    const side = join(sessionsDir, "project-a", "side.jsonl");
    const external = join(sessionsDir, "project-b", "external.jsonl");
    mkdirSync(dirname(ownedChild), { recursive: true });
    mkdirSync(dirname(ownedArtifact), { recursive: true });
    mkdirSync(dirname(side), { recursive: true });
    mkdirSync(dirname(external), { recursive: true });
    writeFileSync(parent, JSON.stringify({ type: "session", id: "parent" }) + "\n");
    writeFileSync(ownedChild, JSON.stringify({ type: "session", id: "child" }) + "\n");
    writeFileSync(ownedArtifact, "artifact\n");
    writeFileSync(side, [
      JSON.stringify({ type: "session", id: "side", parentSession: parent }),
      JSON.stringify({ type: "custom", customType: "pi-web:side", data: { version: 1, parentSessionId: "parent", createdAt: "2026-01-01T00:00:00.000Z" } }),
      "side history",
      "",
    ].join("\n"));
    writeFileSync(external, JSON.stringify({ type: "session", id: "external" }) + "\n");

    deletePiSessionTree(parent);
    assert.equal(existsSync(parent), false);
    assert.equal(existsSync(side), false);
    assert.equal(existsSync(join(sessionsDir, "project-a", "parent")), false);
    assert.equal(existsSync(external), true);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("permanent delete fails closed when owned child path is not a directory", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-reader-session-delete-boundary-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, "agent");
  try {
    const { deletePiSessionTree, getPiSessionRoots } = await createJiti(import.meta.url).import("./session-archive.ts");
    const { sessionsDir } = getPiSessionRoots();
    const parent = join(sessionsDir, "project-a", "parent.jsonl");
    const childPath = join(sessionsDir, "project-a", "parent");
    mkdirSync(dirname(parent), { recursive: true });
    writeFileSync(parent, JSON.stringify({ type: "session", id: "parent" }) + "\n");
    writeFileSync(childPath, "not-a-directory\n");

    assert.throws(() => deletePiSessionTree(parent), /not a directory/);
    assert.equal(existsSync(parent), true);
    assert.equal(existsSync(childPath), true);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

for (const failure of ["backup", "partial-delete", "restore", "cleanup", "related"]) {
  test(`delete transaction preserves complete evidence on ${failure} failure`, async () => {
    const fs = await import("node:fs");
    const { createRequire } = await import("node:module");
    const require = createRequire(import.meta.url);
    const ts = require("typescript");
    const root = mkdtempSync(join(tmpdir(), "usage4-delete-fault-"));
    try {
      const agent = join(root, "agent");
      const parent = join(agent, "sessions", "p", "parent.jsonl");
      const child = join(agent, "sessions", "p", "parent", "child.jsonl");
      const sibling = join(agent, "sessions", "p", "sibling.jsonl");
      mkdirSync(dirname(child), { recursive: true });
      writeFileSync(parent, "complete parent\n");
      writeFileSync(child, "complete child\n");
      writeFileSync(sibling, "original sibling\n");
      let relatedWrites = 0;
      const fakeFs = { ...fs,
        cpSync(source, target, options) {
          if (failure === "backup" && target.endsWith(join("backup", "children"))) throw new Error("synthetic backup failure");
          if (failure === "restore" && basename(target) === "restore") throw new Error("synthetic restore failure");
          return fs.cpSync(source, target, options);
        },
        writeFileSync(target, data, options) {
          if (failure === "related" && target === sibling && relatedWrites++ === 0) throw new Error("synthetic sibling write failure");
          return fs.writeFileSync(target, data, options);
        },
        rmSync(target, options) {
          if (["partial-delete", "restore"].includes(failure) && basename(target) === "detached") {
            fs.rmSync(join(target, "session.jsonl"));
            throw new Error("synthetic partial removal");
          }
          if (failure === "cleanup" && /^delete-[^/]+$/u.test(basename(target))) throw new Error("synthetic cleanup failure");
          return fs.rmSync(target, options);
        },
      };
      const source = readFileSync(new URL("./session-archive.ts", import.meta.url), "utf8");
      const mod = { exports: {} };
      new Function("require", "module", "exports", ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(
        (name) => name === "fs" ? fakeFs : name === "@earendil-works/pi-coding-agent" ? { getAgentDir: () => agent } : name.startsWith("./") ? {} : require(name), mod, mod.exports);
      const related = [{ path: sibling, originalContent: "original sibling\n", nextContent: "reparented sibling\n" }];
      if (failure === "cleanup") {
        const result = mod.exports.deletePiSessionTree(parent, related);
        assert.equal(result.deleted, true);
        assert.ok(result.cleanupPending);
        assert.equal(existsSync(parent), false);
        assert.equal(existsSync(dirname(child)), false);
        assert.equal(readFileSync(sibling, "utf8"), "reparented sibling\n");
      } else {
        assert.throws(() => mod.exports.deletePiSessionTree(parent, related), /backup|restored/);
        if (failure !== "restore") {
          assert.equal(readFileSync(parent, "utf8"), "complete parent\n");
          assert.equal(readFileSync(child, "utf8"), "complete child\n");
        }
        if (failure !== "backup") {
          const recoveryRoot = join(agent, "session-repair-backups", "permanent-delete");
          const backup = join(recoveryRoot, fs.readdirSync(recoveryRoot)[0], "backup");
          assert.equal(readFileSync(join(backup, "session.jsonl"), "utf8"), "complete parent\n");
          assert.equal(readFileSync(join(backup, "children", "child.jsonl"), "utf8"), "complete child\n");
          assert.equal(readFileSync(join(backup, "siblings", "0.jsonl"), "utf8"), "original sibling\n");
          assert.ok(!backup.startsWith(join(agent, "sessions")));
          if (process.platform !== "win32") assert.equal(fs.statSync(dirname(backup)).mode & 0o777, 0o700);
        }
        if (failure !== "restore" && failure !== "backup") {
          assert.equal(readFileSync(sibling, "utf8"), "original sibling\n");
        }
        if (failure === "backup") {
          assert.equal(readFileSync(sibling, "utf8"), "original sibling\n");
        }
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test("archive manifest verifies every session and its original or moved tree", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-reader-archive-manifest-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  try {
    const { getPiSessionRoots, movePiSessionFile, prepareArchiveManifest, syncArchiveManifest, verifyArchiveManifest } = await createJiti(import.meta.url).import("./session-archive.ts");
    const { sessionsDir, archivedSessionsDir } = getPiSessionRoots();
    const parent = join(sessionsDir, "project", "parent.jsonl");
    const child = join(sessionsDir, "project", "parent", "run", "session.jsonl");
    const artifact = join(dirname(child), "artifact.bin");
    const side = join(sessionsDir, "project", "side.jsonl");
    const sideChild = join(sessionsDir, "project", "side", "run", "session.jsonl");
    const target = join(archivedSessionsDir, "project", "parent.jsonl");
    mkdirSync(dirname(child), { recursive: true });
    mkdirSync(dirname(sideChild), { recursive: true });
    writeFileSync(parent, `${JSON.stringify({ type: "session", id: "parent" })}\nparent\n`);
    writeFileSync(child, `${JSON.stringify({ type: "session", id: "child", parentSession: parent })}\nchild\n`);
    writeFileSync(artifact, Buffer.from([0, 1, 2, 255]));
    writeFileSync(side, `${JSON.stringify({ type: "session", id: "side", parentSession: parent })}\n${JSON.stringify({ type: "custom", customType: "pi-web:side", data: { version: 1, parentSessionId: "parent", createdAt: "2026-01-01T00:00:00.000Z" } })}\nside\n`);
    writeFileSync(sideChild, `${JSON.stringify({ type: "session", id: "side-child", parentSession: side })}\nside child\n`);
    const manifest = prepareArchiveManifest(parent, target);
    assert.equal(manifest.members.length, 4);
    assert.equal(manifest.trees.length, 2);
    assert.equal(verifyArchiveManifest(manifest, "source"), true);
    assert.equal(verifyArchiveManifest(manifest, "target"), false);
    writeFileSync(artifact, "changed artifact\n");
    assert.equal(verifyArchiveManifest(manifest, "source"), false);
    writeFileSync(artifact, Buffer.from([0, 1, 2, 255]));
    const originalChild = readFileSync(child);
    writeFileSync(child, Buffer.concat([originalChild, Buffer.from("unexpected\n")]));
    assert.equal(verifyArchiveManifest(manifest, "source"), false);
    writeFileSync(child, originalChild);
    assert.equal(movePiSessionFile(parent, true), target);
    assert.equal(verifyArchiveManifest(manifest, "source"), false);
    assert.equal(verifyArchiveManifest(manifest, "target"), true);
    syncArchiveManifest(manifest);
    assert.equal(verifyArchiveManifest(manifest, "target"), true);
    if (process.platform === "linux") {
      Object.defineProperty(process, "platform", { value: "darwin" });
      try { assert.throws(() => syncArchiveManifest(manifest), /Archive full sync failed/); }
      finally { Object.defineProperty(process, "platform", { value: "linux" }); }
      assert.equal(verifyArchiveManifest(manifest, "target"), true);
    }
    const lateSide = join(sessionsDir, "project", "late-side.jsonl");
    writeFileSync(lateSide, `${JSON.stringify({ type: "session", id: "late-side", parentSession: parent })}\n${JSON.stringify({ type: "custom", customType: "pi-web:side", data: { version: 1, parentSessionId: "parent", createdAt: "2026-01-01T00:00:00.000Z" } })}\n`);
    assert.equal(verifyArchiveManifest(manifest, "target"), false);
    rmSync(lateSide);
    assert.equal(verifyArchiveManifest(manifest, "target"), true);
    const archivedArtifact = join(archivedSessionsDir, "project", "parent", "run", "artifact.bin");
    assert.deepEqual(readFileSync(archivedArtifact), Buffer.from([0, 1, 2, 255]));
    writeFileSync(archivedArtifact, "changed artifact\n");
    assert.equal(verifyArchiveManifest(manifest, "target"), false);
    writeFileSync(archivedArtifact, Buffer.from([0, 1, 2, 255]));
    assert.equal(verifyArchiveManifest(manifest, "target"), true);
    const archivedChild = join(archivedSessionsDir, "project", "parent", "run", "session.jsonl");
    writeFileSync(archivedChild, `${readFileSync(archivedChild, "utf8")}unexpected\n`);
    assert.equal(verifyArchiveManifest(manifest, "target"), false);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test("archive manifest detects a new source tree containing non-session data", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-reader-archive-late-data-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  try {
    const { getPiSessionRoots, movePiSessionFile, prepareArchiveManifest, verifyArchiveManifest } = await createJiti(import.meta.url).import("./session-archive.ts");
    const { sessionsDir, archivedSessionsDir } = getPiSessionRoots();
    const parent = join(sessionsDir, "project", "parent.jsonl");
    const target = join(archivedSessionsDir, "project", "parent.jsonl");
    mkdirSync(dirname(parent), { recursive: true });
    writeFileSync(parent, `${JSON.stringify({ type: "session", id: "parent" })}\n`);
    const manifest = prepareArchiveManifest(parent, target);
    movePiSessionFile(parent, true);
    assert.equal(verifyArchiveManifest(manifest, "target"), true);
    mkdirSync(join(sessionsDir, "project", "parent"));
    writeFileSync(join(sessionsDir, "project", "parent", "late-data.bin"), "keep\n");
    assert.equal(verifyArchiveManifest(manifest, "target"), false);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test("archive manifest refuses target collisions and unclassified child data", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-reader-archive-manifest-conflict-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  try {
    const { getPiSessionRoots, prepareArchiveManifest } = await createJiti(import.meta.url).import("./session-archive.ts");
    const { sessionsDir, archivedSessionsDir } = getPiSessionRoots();
    const parent = join(sessionsDir, "project", "parent.jsonl");
    const tree = join(sessionsDir, "project", "parent");
    const target = join(archivedSessionsDir, "project", "parent.jsonl");
    mkdirSync(tree, { recursive: true });
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(parent, `${JSON.stringify({ type: "session", id: "parent" })}\n`);
    writeFileSync(join(tree, "unclassified.bin"), "keep\n");
    assert.throws(() => prepareArchiveManifest(parent, target), /unclassified data/);
    rmSync(join(tree, "unclassified.bin"));
    writeFileSync(target, "keep\n");
    assert.throws(() => prepareArchiveManifest(parent, target), /target already exists/);
    assert.equal(readFileSync(target, "utf8"), "keep\n");
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test("archive manifest verifies source and target when another side session is already archived", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-reader-archive-prearchived-side-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  try {
    const { getPiSessionRoots, movePiSessionFile, prepareArchiveManifest, syncArchiveManifest, verifyArchiveManifest } = await createJiti(import.meta.url).import("./session-archive.ts");
    const { sessionsDir, archivedSessionsDir } = getPiSessionRoots();
    const parent = join(sessionsDir, "project", "parent.jsonl");
    const child = join(sessionsDir, "project", "parent", "c1", "run-0", "session.jsonl");
    const nestedChild = join(sessionsDir, "project", "parent", "c1", "run-0", "session", "c2", "run-0", "session.jsonl");
    const activeSide = join(sessionsDir, "project", "active-side.jsonl");
    const archivedSide = join(archivedSessionsDir, "project", "archived-side.jsonl");
    const archivedSideChild = join(archivedSessionsDir, "project", "archived-side", "c3", "run-0", "session.jsonl");
    const target = join(archivedSessionsDir, "project", "parent.jsonl");
    mkdirSync(dirname(nestedChild), { recursive: true });
    mkdirSync(dirname(archivedSideChild), { recursive: true });
    writeFileSync(parent, `${JSON.stringify({ type: "session", id: "parent" })}\nparent\n`);
    writeFileSync(child, `${JSON.stringify({ type: "session", id: "c1", parentSession: parent })}\nchild\n`);
    writeFileSync(nestedChild, `${JSON.stringify({ type: "session", id: "c2", parentSession: child })}\nnested\n`);
    writeFileSync(activeSide, `${JSON.stringify({ type: "session", id: "active-side", parentSession: parent })}\n${JSON.stringify({ type: "custom", customType: "pi-web:side", data: { version: 1, parentSessionId: "parent", createdAt: "2026-01-01T00:00:00.000Z" } })}\n`);
    writeFileSync(archivedSide, `${JSON.stringify({ type: "session", id: "archived-side", parentSession: parent })}\n${JSON.stringify({ type: "custom", customType: "pi-web:side", data: { version: 1, parentSessionId: "parent", createdAt: "2026-01-01T00:00:00.000Z" } })}\narchived\n`);
    writeFileSync(archivedSideChild, `${JSON.stringify({ type: "session", id: "c3", parentSession: archivedSide })}\narchived-child\n`);

    const manifest = prepareArchiveManifest(parent, target);
    assert.equal(manifest.members.length, 4);
    assert.equal(verifyArchiveManifest(manifest, "source"), true);
    assert.equal(verifyArchiveManifest(manifest, "target"), false);

    // An archived side session sharing a manifested member ID must still fail closed.
    const dupIdSide = join(archivedSessionsDir, "project", "dup-id-side.jsonl");
    writeFileSync(dupIdSide, `${JSON.stringify({ type: "session", id: "active-side", parentSession: parent })}\n${JSON.stringify({ type: "custom", customType: "pi-web:side", data: { version: 1, parentSessionId: "parent", createdAt: "2026-01-01T00:00:00.000Z" } })}\n`);
    assert.equal(verifyArchiveManifest(manifest, "source"), false);
    rmSync(dupIdSide);
    assert.equal(verifyArchiveManifest(manifest, "source"), true);

    assert.equal(movePiSessionFile(parent, true), target);
    assert.equal(verifyArchiveManifest(manifest, "source"), false);
    assert.equal(verifyArchiveManifest(manifest, "target"), true);
    syncArchiveManifest(manifest);
    assert.equal(verifyArchiveManifest(manifest, "target"), true);

    // A late active side session in sessionsDir must still be rejected.
    const lateSide = join(sessionsDir, "project", "late-side.jsonl");
    writeFileSync(lateSide, `${JSON.stringify({ type: "session", id: "late-side", parentSession: parent })}\n${JSON.stringify({ type: "custom", customType: "pi-web:side", data: { version: 1, parentSessionId: "parent", createdAt: "2026-01-01T00:00:00.000Z" } })}\n`);
    assert.equal(verifyArchiveManifest(manifest, "target"), false);
    rmSync(lateSide);
    assert.equal(verifyArchiveManifest(manifest, "target"), true);

    // An unmanifested child injected into an active member's target tree must fail closed.
    const rogueActiveSideChild = join(archivedSessionsDir, "project", "active-side", "rogue", "run-0", "session.jsonl");
    mkdirSync(dirname(rogueActiveSideChild), { recursive: true });
    writeFileSync(rogueActiveSideChild, `${JSON.stringify({ type: "session", id: "rogue-child", parentSession: join(archivedSessionsDir, "project", "active-side.jsonl") })}\n`);
    assert.equal(verifyArchiveManifest(manifest, "target"), false);
    rmSync(join(archivedSessionsDir, "project", "active-side"), { recursive: true, force: true });
    assert.equal(verifyArchiveManifest(manifest, "target"), true);

    assert.equal(readFileSync(archivedSide, "utf8").includes("archived\n"), true);
    assert.equal(readFileSync(archivedSideChild, "utf8").includes("archived-child\n"), true);
    assert.equal(movePiSessionFile(target, false), parent);
    assert.equal(existsSync(archivedSide), true, "independently archived Side must remain archived");
    assert.equal(existsSync(archivedSideChild), true);
    assert.equal(existsSync(activeSide), true, "Side archived with its parent must be restored");
    assert.equal(existsSync(join(sessionsDir, "project", "archived-side.jsonl")), false);
    const invalidSide = join(sessionsDir, "project", "invalid-side.jsonl");
    writeFileSync(invalidSide, `${JSON.stringify({ type: "session", id: "invalid-side" })}\n${JSON.stringify({ type: "custom", customType: "pi-web:side", data: { version: 1, parentSessionId: "parent" } })}\n`);
    assert.throws(() => movePiSessionFile(parent, true), /Side session parent is unavailable/);
    assert.equal(existsSync(parent), true);
    assert.equal(existsSync(invalidSide), true);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(root, { recursive: true, force: true });
  }
});
