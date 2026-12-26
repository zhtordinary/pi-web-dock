import { existsSync, realpathSync, readdirSync, statSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { emitActivityEvent, subscribeActivityEvents } from "./activity-events";
import { getPiSessionRoots } from "./session-archive";
import { buildScannedSessionList, attachSessionProjectInfo, readSessionCatalogRows } from "./session-reader";
import { inferPiSubagentParentPathFromPath } from "./session-child-tree";
import { readSessionProjectFiles, refreshScannedSession } from "./session-list-scanner";
import { getRpcSession, getRpcSessionInfos, subscribeRpcSessionLifecycle } from "./rpc-manager";
import { WorktreeAssociationRegistry } from "./worktree-associations";
import { sameWorktreeFileIdentity, worktreeFileIdentity, type WorktreeAssociationState, type WorktreeFileIdentity } from "./worktree-bindings";
import type { SessionInfo } from "./types";

type Entry = { session: SessionInfo; state?: WorktreeAssociationState; identity?: WorktreeFileIdentity };

function inside(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Keeps the worktree reverse lookup in step with the one persisted session catalogue. */
class AssociationRuntime {
  readonly registry = new WorktreeAssociationRegistry();
  private readonly files = new Map<string, Entry>();
  private readonly runtime = new Map<string, Entry>();
  private readonly filesById = new Map<string, Set<string>>();
  private readonly conflicts = new Set<string>();
  private readonly watchers = new Map<string, FSWatcher>();
  private readonly watcherIdentities = new Map<string, string>();
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly retryDelays = new Map<string, number>();
  private pending: Promise<void> = Promise.resolve();
  private watchError: unknown;
  private readonly updateErrors = new Map<string, unknown>();
  private closed = false;
  private readonly unsubscribe: Array<() => void> = [];
  readonly ready: Promise<void>;

  constructor() {
    this.installWatchers();
    this.unsubscribe.push(subscribeRpcSessionLifecycle(({ type, sessionId }) => {
      if (type === "registered" || type === "destroyed") this.enqueue(() => this.refreshRuntime(sessionId), `runtime:${sessionId}`);
    }));
    this.unsubscribe.push(subscribeActivityEvents(({ sessionId }) => {
      if (sessionId && !this.filesById.has(sessionId)) this.enqueue(() => this.refreshRuntime(sessionId), `runtime:${sessionId}`);
    }));
    this.ready = this.reconcile().catch((error) => {
      this.updateErrors.set("inventory", error);
      this.enqueue(() => this.reconcile());
    });
    this.pending = this.ready;
    if (this.watchError) this.enqueue(() => this.recoverWatchers(), "watch");
  }

  private choose(id: string): void {
    const paths = this.filesById.get(id);
    const entries = [...(paths ?? [])].map((path) => this.files.get(path)).filter((entry): entry is Entry => Boolean(entry));
    if (entries.filter((entry) => !entry.session.archived).length > 1 || entries.filter((entry) => entry.session.archived).length > 1) {
      this.conflicts.add(id);
      this.registry.remove(id);
      return;
    }
    this.conflicts.delete(id);
    const selected = entries.find((entry) => !entry.session.archived) ?? entries[0] ?? this.runtime.get(id);
    if (selected) this.registry.upsert(selected.session, selected.state);
    else this.registry.remove(id);
  }

  private deleteFile(path: string): void {
    const old = this.files.get(path);
    if (!old) return;
    this.files.delete(path);
    const paths = this.filesById.get(old.session.id);
    paths?.delete(path);
    if (!paths?.size) this.filesById.delete(old.session.id);
    this.choose(old.session.id);
  }

  private setFile(entry: Entry): void {
    const path = entry.session.path;
    try {
      entry.identity = worktreeFileIdentity(statSync(path, { bigint: true }));
    } catch { /* A moved or removed file must not be projected. */ }
    const old = this.files.get(path);
    if (old && old.session.id !== entry.session.id) this.deleteFile(path);
    this.files.set(path, entry);
    let paths = this.filesById.get(entry.session.id);
    if (!paths) this.filesById.set(entry.session.id, paths = new Set());
    paths.add(path);
    this.choose(entry.session.id);
  }

  private async refreshRuntime(id: string): Promise<void> {
    const [session] = await attachSessionProjectInfo(getRpcSessionInfos({ sessionId: id, excludeRemovedFiles: true }));
    if (session) this.runtime.set(id, { session });
    else this.runtime.delete(id);
    this.choose(id);
  }

  private async refreshFile(path: string, archived: boolean): Promise<void> {
    const previous = this.files.get(path);
    const previousState = previous?.state;
    const roots = getPiSessionRoots();
    const scanned = await refreshScannedSession(path, archived ? roots.archivedSessionsDir : roots.sessionsDir);
    if (!scanned) {
      this.deleteFile(path);
      if (previous?.session.id) emitActivityEvent({ kind: "session", sessionId: previous.session.id, worktreeAssociationChanged: true, worktreeProjectKey: previous.session.projectKey });
      return;
    }
    const [session] = await buildScannedSessionList([scanned.info], archived);
    if (!session) return;
    this.setFile({ session, state: scanned.worktree });
    if (previous?.session.id !== session.id || JSON.stringify(previousState) !== JSON.stringify(scanned.worktree)) {
      if (previous?.session.id && (previous.session.id !== session.id || previous.session.projectKey !== session.projectKey)) {
        emitActivityEvent({ kind: "session", sessionId: previous.session.id, worktreeAssociationChanged: true, worktreeProjectKey: previous.session.projectKey });
      }
      emitActivityEvent({ kind: "session", sessionId: session.id, worktreeAssociationChanged: true, worktreeProjectKey: session.projectKey });
    }
  }

  private async refreshProject(projectDir: string, archived: boolean): Promise<void> {
    const files = await readSessionProjectFiles(projectDir);
    const present = new Set(files);
    for (const path of this.files.keys()) {
      if (inside(projectDir, path) && !present.has(path)) await this.refreshFile(path, archived);
    }
    for (const path of files) await this.refreshFile(path, archived);
  }

  private async reconcile(): Promise<void> {
    const [active, archived] = await Promise.all([readSessionCatalogRows(false, {}), readSessionCatalogRows(true, {})]);
    const seen = new Set<string>();
    for (const catalog of [archived, active]) for (const session of catalog.sessions) {
      seen.add(session.path);
      this.setFile({ session, state: catalog.worktreeAssociations.get(session.path) });
    }
    for (const path of this.files.keys()) if (!seen.has(path)) this.deleteFile(path);
    const live = await attachSessionProjectInfo(getRpcSessionInfos({ excludeRemovedFiles: true }));
    const liveIds = new Set(live.map((session) => session.id));
    for (const id of this.runtime.keys()) if (!liveIds.has(id)) {
      this.runtime.delete(id);
      this.choose(id);
    }
    for (const session of live) this.runtime.set(session.id, { session });
    for (const id of liveIds) this.choose(id);
    this.updateErrors.clear();
  }

  private enqueue(work: () => Promise<void>, key = "inventory"): void {
    this.pending = this.pending.then(async () => {
      if (this.closed) return;
      await work();
      this.updateErrors.delete(key);
      clearTimeout(this.retryTimers.get(key));
      this.retryTimers.delete(key);
      this.retryDelays.delete(key);
    }).catch((error) => {
      this.updateErrors.set(key, error);
      if (!this.closed && !this.retryTimers.has(key)) {
        const delay = this.retryDelays.get(key) ?? 100;
        this.retryDelays.set(key, Math.min(delay * 2, 2_000));
        const timer = setTimeout(() => {
          this.retryTimers.delete(key);
          this.enqueue(work, key);
        }, delay);
        timer.unref();
        this.retryTimers.set(key, timer);
      }
    });
  }

  private changed(root: string, filename: string | Buffer | null): void {
    if (this.updateErrors.has("inventory")) this.enqueue(() => this.reconcile());
    if (!filename) {
      this.enqueue(() => this.recoverWatchers(), "watch");
      return;
    }
    const path = resolve(root, filename.toString());
    if (!inside(root, path)) {
      this.watchError = new Error("Session watcher reported a path outside its root");
      return;
    }
    const { sessionsDir, archivedSessionsDir } = getPiSessionRoots();
    const archived = inside(archivedSessionsDir, path);
    if (!archived && !inside(sessionsDir, path)) return;
    const storageRoot = archived ? archivedSessionsDir : sessionsDir;
    const parts = relative(storageRoot, path).split(sep);
    if (parts.includes("subagent-artifacts")) return;
    if (path.endsWith(".jsonl")) {
      if (parts.length !== 2 && !inferPiSubagentParentPathFromPath(path, getPiSessionRoots())) return;
      this.enqueue(() => this.refreshFile(path, archived), path);
      return;
    }
    let directory = false;
    try { directory = statSync(path).isDirectory(); } catch { directory = [...this.files.keys()].some((file) => inside(path, file)); }
    if (directory && parts[0]) {
      const projectDir = join(storageRoot, parts[0]);
      this.enqueue(async () => {
        this.installWatchers();
        if (this.watchError) throw this.watchError;
        await this.refreshProject(projectDir, archived);
      }, `project:${projectDir}`);
    }
  }

  private installWatchers(): void {
    const { agentDir, sessionsDir, archivedSessionsDir } = getPiSessionRoots();
    this.watchError = undefined;
    const desired = new Set<string>();
    const add = (path: string, recursive: boolean, listener: (filename: string | Buffer | null) => void) => {
      desired.add(path);
      try {
        const fileIdentity = worktreeFileIdentity(statSync(path, { bigint: true }));
        if (!fileIdentity) throw new Error(`Session watcher identity is unavailable: ${path}`);
        const identity = `${fileIdentity.dev}:${fileIdentity.ino}`;
        if (this.watchers.has(path) && this.watcherIdentities.get(path) === identity) return;
        this.watchers.get(path)?.close();
        // libuv on Windows requires the long spelling for recursive watches of 8.3 paths.
        const watchPath = process.platform === "win32" ? realpathSync.native(path) : path;
        const watcher = watch(watchPath, { recursive, persistent: false }, (_event, filename) => listener(filename));
        watcher.on("error", (error) => {
          this.watchError = error;
          if (this.watchers.get(path) === watcher) this.watchers.delete(path);
          watcher.close();
          this.enqueue(() => this.recoverWatchers(), "watch");
        });
        watcher.on("close", () => { if (this.watchers.get(path) === watcher) this.watchers.delete(path); });
        this.watchers.set(path, watcher);
        this.watcherIdentities.set(path, identity);
      } catch (error) { this.watchError = error; }
    };
    const parent = existsSync(agentDir) ? agentDir : dirname(agentDir);
    if (!existsSync(parent)) this.watchError = new Error(`Session storage parent is unavailable: ${parent}`);
    if (existsSync(parent)) add(parent, false, (filename) => {
      if (!filename) { this.enqueue(() => this.recoverWatchers(), "watch"); return; }
      const name = filename.toString();
      if ((parent === agentDir && (name === basename(sessionsDir) || name === basename(archivedSessionsDir)))
        || (parent !== agentDir && name === basename(agentDir))) {
        this.enqueue(() => this.recoverWatchers(), "watch");
      }
    });
    for (const root of [sessionsDir, archivedSessionsDir]) {
      if (!existsSync(root)) continue;
      add(root, true, (filename) => this.changed(root, filename));
      try {
        for (const entry of readdirSync(root, { withFileTypes: true })) {
          if (!entry.isSymbolicLink()) continue;
          const path = join(root, entry.name);
          add(path, true, (filename) => this.changed(path, filename));
        }
      } catch (error) { this.watchError = error; }
    }
    if (!this.watchError) for (const [path, watcher] of this.watchers) {
      if (desired.has(path)) continue;
      this.watchers.delete(path);
      this.watcherIdentities.delete(path);
      watcher.close();
    }
  }

  private async recoverWatchers(): Promise<void> {
    this.installWatchers();
    if (this.watchError) throw this.watchError;
    await this.reconcile();
  }

  isCurrent(session: SessionInfo): boolean {
    const entry = this.files.get(session.path);
    if (entry?.session.id === session.id) {
      if (!entry.identity) return false;
      try {
        const stat = statSync(session.path, { bigint: true });
        return stat.isFile() && sameWorktreeFileIdentity(stat, entry.identity);
      } catch { return false; }
    }
    const rpc = getRpcSession(session.id);
    if (session.transient === true) return Boolean(rpc?.isAlive() && !rpc.wasSessionFilePersisted());
    return Boolean(rpc?.isAlive() && session.path && existsSync(session.path));
  }

  async getRegistry(): Promise<WorktreeAssociationRegistry> {
    await this.ready;
    if (this.watchError || this.updateErrors.size) throw this.watchError ?? this.updateErrors.values().next().value;
    if (this.conflicts.size) throw new Error(`Session path conflict: ${this.conflicts.values().next().value}`);
    return this.registry;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const unsubscribe of this.unsubscribe) unsubscribe();
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
    this.watcherIdentities.clear();
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    this.retryDelays.clear();
    await this.pending;
  }
}

declare global {
  var __piWorktreeAssociationRuntime: AssociationRuntime | undefined;
}

export function initializeWorktreeAssociationRuntime(): AssociationRuntime {
  return globalThis.__piWorktreeAssociationRuntime ??= new AssociationRuntime();
}

export async function getWorktreeAssociationRegistry(): Promise<WorktreeAssociationRegistry> {
  return initializeWorktreeAssociationRuntime().getRegistry();
}

export async function closeWorktreeAssociationRuntime(): Promise<void> {
  const runtime = globalThis.__piWorktreeAssociationRuntime;
  globalThis.__piWorktreeAssociationRuntime = undefined;
  await runtime?.close();
}

/** Check an indexed row at use time; removal safety never relies on the registry. */
export function isCurrentAssociationSession(session: SessionInfo): boolean {
  return globalThis.__piWorktreeAssociationRuntime?.isCurrent(session) ?? false;
}
