"use client";
import { Check, ChevronRight, MessageSquarePlus, Pencil, Trash2, X } from "lucide-react";
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { SessionInfo } from "@/lib/types";
import { groupSessionsByWorktree, shortWorktreeLabel, type LinkedWorktree, type WorktreeSessionGroup } from "@/lib/worktree-groups";
import type { WorktreeAssociationRelation } from "@/lib/worktree-associations";
import { openReaderEventSource } from "@/lib/reader-events-client";
import { clampFloatingMenuPosition } from "@/lib/floating-menu-position";
import { apiPathForPeer } from "@/lib/file-api";
import { getVirtualRowWindow, PROJECT_ROW_HEIGHT, SESSION_ROW_HEIGHT, SUBPROJECT_ROW_HEIGHT, type SessionSidebarRow } from "./session-sidebar-virtual";
import { useI18n } from "@/hooks/useI18n";

type InventoryRequest = { id: string; url: string; projectKey?: string; projectRoot?: string; deviceId?: string };
type InventoryState = { key: string; entries: Record<string, ParsedInventory | null> };
type WorktreeCollapseState = Record<string, boolean>;
type WorktreeCollapseUpdate = WorktreeCollapseState | ((current: WorktreeCollapseState) => WorktreeCollapseState);
type WorktreeToggleTarget = { key: string; hasFocus: boolean };
type WorktreeCollapseStore = {
  collapsed: WorktreeCollapseState;
  listeners: Set<() => void>;
  targets: Map<symbol, WorktreeToggleTarget[]>;
};

// The activity sidebar and the large activity panel render separate instances
// for the same project. Keep their worktree expansion state in one scope store.
const sharedWorktreeCollapseStores = new Map<string, WorktreeCollapseStore>();
const handledWorktreeBulkToggleEvents = new WeakSet<Event>();

function createWorktreeCollapseStore(): WorktreeCollapseStore {
  return { collapsed: {}, listeners: new Set(), targets: new Map() };
}

function getSharedWorktreeCollapseStore(scope: string): WorktreeCollapseStore {
  let store = sharedWorktreeCollapseStores.get(scope);
  if (!store) {
    store = createWorktreeCollapseStore();
    sharedWorktreeCollapseStores.set(scope, store);
  }
  return store;
}

function notifyWorktreeCollapseStore(store: WorktreeCollapseStore): void {
  for (const listener of store.listeners) listener();
}

function updateWorktreeCollapseStore(store: WorktreeCollapseStore, update: WorktreeCollapseUpdate): void {
  const next = typeof update === "function" ? update(store.collapsed) : update;
  if (next === store.collapsed) return;
  store.collapsed = next;
  notifyWorktreeCollapseStore(store);
}

function registeredWorktreeToggleTargets(store: WorktreeCollapseStore): WorktreeToggleTarget[] {
  const targets = new Map<string, boolean>();
  for (const registration of store.targets.values()) {
    for (const target of registration) {
      targets.set(target.key, (targets.get(target.key) ?? false) || target.hasFocus);
    }
  }
  return [...targets].map(([key, hasFocus]) => ({ key, hasFocus }));
}

function useWorktreeCollapseState(scope?: string): [WorktreeCollapseState, (update: WorktreeCollapseUpdate) => void, WorktreeCollapseStore] {
  const localStoreRef = useRef<WorktreeCollapseStore | null>(null);
  if (!localStoreRef.current) localStoreRef.current = createWorktreeCollapseStore();
  const store = scope === undefined ? localStoreRef.current : getSharedWorktreeCollapseStore(scope);
  const subscribe = useCallback((listener: () => void) => {
    store.listeners.add(listener);
    return () => store.listeners.delete(listener);
  }, [store]);
  const getSnapshot = useCallback(() => store.collapsed, [store]);
  const collapsed = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const setCollapsed = useCallback((update: WorktreeCollapseUpdate) => {
    updateWorktreeCollapseStore(store, update);
  }, [store]);
  return [collapsed, setCollapsed, store];
}

const AssociationContext = React.createContext<ReadonlyMap<string, WorktreeAssociationRelation[]> | null>(null);

export function useWorktreeAssociationLabel(sessionId: string): string | undefined {
  const relations = React.useContext(AssociationContext)?.get(sessionId);
  const { t } = useI18n();
  if (!relations?.length) return undefined;
  if (relations.includes("cwd")) return t("worktreeGraph.relationCwd");
  if (relations.some((relation) => relation.startsWith("child-"))) return t("worktreeGraph.relationChild");
  if (relations.includes("task-root")) return t("worktreeGraph.relationTask");
  return relations.includes("creator") ? t("worktreeGraph.relationCreated") : undefined;
}

export interface WorktreeVirtualTreeNode<T> {
  item: T;
  children: WorktreeVirtualTreeNode<T>[];
}

export interface WorktreeVirtualization<T> {
  scrollTop: number;
  viewportHeight: number;
  originOffset: number;
  overscanRows?: number;
  pinnedIds?: ReadonlySet<string>;
  rowHeights?: Readonly<Record<string, number>>;
  collapsedSessionIds?: ReadonlySet<string>;
  buildTree: (items: T[]) => WorktreeVirtualTreeNode<T>[];
  renderSession: (item: T, depth: number, hasChildren: boolean, collapsed: boolean) => ReactNode;
  onRowMeasure?: (rowId: string, height: number) => void;
  onInteractionChange?: (rowId: string, active: boolean) => void;
}

export interface WorktreeInventoryExpectations {
  projectKey?: string;
  projectRoot?: string;
  deviceId?: string;
  peerId?: string | null;
}

function normalizedPath(value: string): string {
  const normalized = value.replace(/\\/g, "/");
  const root = /^[A-Za-z]:\/$/.test(normalized) || normalized === "/" ? normalized : normalized.replace(/\/+$/, "");
  return root || "/";
}

function sameInventoryPath(left: string, right: string): boolean {
  const a = normalizedPath(left);
  const b = normalizedPath(right);
  return a === b || (a.length >= 2 && b.length >= 2 && /^[A-Za-z]:/.test(a) && /^[A-Za-z]:/.test(b) && a.toLowerCase() === b.toLowerCase());
}

function inventoryPeerId(url: string): string | null {
  try {
    return new URL(url, "http://reader.invalid").searchParams.get("peer");
  } catch {
    return null;
  }
}

export interface ParsedInventory {
  projectKey?: string;
  mainPath?: string;
  mainBranch?: string;
  worktrees: LinkedWorktree[];
  associationsAvailable: boolean;
}

/** Validate the server envelope and return the linked (non-main) checkouts it lists. */
export function parseInventory(body: unknown, expected: WorktreeInventoryExpectations = {}): ParsedInventory | null {
  if (!body || typeof body !== "object") return null;
  const value = body as { projectKey?: unknown; projectRoot?: unknown; worktrees?: unknown; worktreeAssociations?: unknown; associationsAvailable?: unknown };
  if (!Array.isArray(value.worktrees)) return null;
  if (expected.projectKey !== undefined && (typeof value.projectKey !== "string" || value.projectKey !== expected.projectKey)) return null;
  if (expected.projectRoot !== undefined && (typeof value.projectRoot !== "string" || !sameInventoryPath(value.projectRoot, expected.projectRoot))) return null;
  if (expected.deviceId && expected.peerId && expected.deviceId !== expected.peerId) return null;
  if (value.associationsAvailable !== undefined && typeof value.associationsAvailable !== "boolean") return null;

  const projection = value.worktreeAssociations;
  if (projection !== undefined && (!projection || typeof projection !== "object" || Array.isArray(projection))) return null;
  const associations = projection as Record<string, unknown> | undefined;
  // Older peers already returned a validated worktreeAssociations object but
  // do not know the newer availability flag. A present, valid projection is
  // evidence; an omitted projection remains unavailable.
  const associationsAvailable = value.associationsAvailable === false ? false : Boolean(associations);
  if (value.associationsAvailable === true && !associations) return null;
  const validRelations = new Set(["cwd", "creator", "task-root", "child-cwd", "child-creator", "child-task-root"]);
  const linked: LinkedWorktree[] = [];
  let mainPath: string | undefined;
  let mainBranch: string | undefined;
  let mainCount = 0;
  let projectRootRows = 0;
  let projectRootMainRows = 0;
  for (const row of value.worktrees) {
    if (!row || typeof row !== "object") return null;
    const worktree = row as { path?: unknown; branch?: unknown; isMain?: unknown };
    if (typeof worktree.path !== "string" || !worktree.path || typeof worktree.isMain !== "boolean" || (worktree.branch !== null && typeof worktree.branch !== "string")) return null;
    const isProjectRoot = expected.projectRoot !== undefined && sameInventoryPath(worktree.path, expected.projectRoot);
    if (isProjectRoot) {
      projectRootRows += 1;
      if (worktree.isMain) projectRootMainRows += 1;
    }
    if (worktree.isMain) {
      mainCount += 1;
      if (mainCount > 1) return null;
      mainPath = worktree.path;
      if (typeof worktree.branch === "string") mainBranch = worktree.branch;
      continue;
    }
    const rows = associations?.[worktree.path];
    if (associations && (!Array.isArray(rows) || !rows.every((entry) => entry && typeof entry === "object"
      && typeof entry.id === "string" && entry.id && Array.isArray(entry.relations)
      && entry.relations.every((relation: unknown) => typeof relation === "string" && validRelations.has(relation))))) return null;
    linked.push({ path: worktree.path, branch: typeof worktree.branch === "string" ? worktree.branch : null,
      ...(associationsAvailable && associations ? { associations: rows as LinkedWorktree["associations"] } : {}) });
  }
  // A trusted inventory needs exactly one main checkout. When the caller has
  // verified the project root, that unique main must be that exact path; a
  // linked root row, duplicate main, or missing main is an invalid envelope.
  if ((associationsAvailable || expected.projectRoot !== undefined) && (mainCount !== 1
    || (expected.projectRoot !== undefined
      && (projectRootRows !== 1 || projectRootMainRows !== 1 || !mainPath || !sameInventoryPath(mainPath, expected.projectRoot))))) return null;
  if (expected.projectRoot !== undefined && (!mainPath || !sameInventoryPath(mainPath, expected.projectRoot))) return null;
  return {
    ...(typeof value.projectKey === "string" ? { projectKey: value.projectKey } : {}),
    ...(mainPath ? { mainPath } : {}),
    ...(mainBranch ? { mainBranch } : {}),
    worktrees: linked,
    associationsAvailable,
  };
}

const contextMenuItemStyle: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 8,
  padding: "6px 12px",
  border: 0,
  borderRadius: 4,
  background: "transparent",
  color: "var(--text)",
  cursor: "pointer",
  textAlign: "left",
  fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
  fontSize: 12,
  fontWeight: 400,
  lineHeight: 1.35,
  whiteSpace: "nowrap",
  width: "100%",
};

function MeasuredWorktreeVirtualRow({
  rowId,
  top,
  height,
  onMeasure,
  children,
}: {
  rowId: string;
  top: number;
  height: number;
  onMeasure?: (rowId: string, height: number) => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || !onMeasure) return;
    const measure = () => {
      const next = Math.ceil(element.getBoundingClientRect().height);
      if (next > 0) onMeasure(rowId, next);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [height, onMeasure, rowId]);
  return <div ref={ref} data-virtual-row-id={rowId} style={{ position: "absolute", top, left: 0, right: 0, minHeight: height }}>{children}</div>;
}

function WorktreeContextMenu({
  group,
  onRenameRequest,
  onDeleteRequest,
  onNewSessionRequest,
  onOpenChange,
  children,
}: {
  group: WorktreeSessionGroup;
  onRenameRequest?: () => void;
  onDeleteRequest?: () => void;
  onNewSessionRequest?: () => void;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const [position, setPosition] = useState<{ x: number; y: number } | null>(null);
  const [menuPosition, setMenuPosition] = useState<{ left: number; top: number } | null>(null);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    onOpenChange?.(Boolean(position));
  }, [onOpenChange, position]);

  const closeMenu = useCallback(() => {
    setPosition(null);
    setMenuPosition(null);
  }, []);

  const openMenu = useCallback((point: { x: number; y: number }) => {
    setMenuPosition(null);
    setPosition(point);
  }, []);

  const handleContextMenu = (event: React.MouseEvent<HTMLSpanElement>) => {
    event.preventDefault();
    event.stopPropagation();
    window.getSelection()?.removeAllRanges();
    openMenu({ x: event.clientX, y: event.clientY });
  };

  const handleContextMenuKey = (event: React.KeyboardEvent<HTMLSpanElement>) => {
    if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
    event.preventDefault();
    event.stopPropagation();
    const target = event.target instanceof Element ? event.target : event.currentTarget;
    const rect = target.getBoundingClientRect();
    openMenu({ x: rect.left + Math.min(24, rect.width), y: rect.bottom });
  };

  const reposition = useCallback(() => {
    if (!position || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    const next = clampFloatingMenuPosition(
      position,
      { width: rect.width, height: rect.height },
      { width: window.innerWidth, height: window.innerHeight },
    );
    setMenuPosition((current) => current?.left === next.left && current.top === next.top ? current : next);
  }, [position]);

  useLayoutEffect(() => {
    if (!position) {
      setMenuPosition(null);
      return;
    }
    const frame = window.requestAnimationFrame(reposition);
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
    };
  }, [position, reposition]);

  useEffect(() => {
    if (!position) return;
    const closeOnPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && menuRef.current?.contains(target)) return;
      closeMenu();
    };
    const closeOnContextMenu = (event: MouseEvent) => {
      const target = event.target;
      if (target instanceof Node && menuRef.current?.contains(target)) return;
      closeMenu();
    };
    const closeOnFocusIn = (event: FocusEvent) => {
      if (event.target instanceof HTMLIFrameElement) closeMenu();
    };
    const closeOnWindowBlur = () => {
      closeMenu();
    };
    const closeOnKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeMenu();
    };
    document.addEventListener("pointerdown", closeOnPointerDown, true);
    document.addEventListener("contextmenu", closeOnContextMenu, true);
    document.addEventListener("focusin", closeOnFocusIn);
    document.addEventListener("keydown", closeOnKeyDown);
    window.addEventListener("blur", closeOnWindowBlur);
    return () => {
      document.removeEventListener("pointerdown", closeOnPointerDown, true);
      document.removeEventListener("contextmenu", closeOnContextMenu, true);
      document.removeEventListener("focusin", closeOnFocusIn);
      document.removeEventListener("keydown", closeOnKeyDown);
      window.removeEventListener("blur", closeOnWindowBlur);
    };
  }, [closeMenu, position]);

  const menu = position && typeof document !== "undefined"
    ? createPortal(
      <div
        ref={menuRef}
        role="menu"
        tabIndex={-1}
        aria-label={t("worktreeBuckets.menuLabel", { label: group.label })}
        onClick={(e) => e.stopPropagation()}
        style={{
          position: "fixed",
          zIndex: 1300,
          display: "grid",
          width: "max-content",
          minWidth: 0,
          maxWidth: "calc(100vw - 16px)",
          padding: 4,
          border: "1px solid var(--border)",
          borderRadius: 8,
          background: "var(--bg-panel)",
          boxShadow: "0 8px 24px rgba(0, 0, 0, 0.2)",
          left: menuPosition?.left ?? -10000,
          top: menuPosition?.top ?? -10000,
          visibility: menuPosition ? "visible" : "hidden",
        }}
      >
        {onNewSessionRequest && (
          <button
            className="reader-context-menu-item"
            type="button"
            role="menuitem"
            onClick={() => { closeMenu(); onNewSessionRequest(); }}
            style={contextMenuItemStyle}
          >
            <MessageSquarePlus size={14} strokeWidth={1.8} aria-hidden="true" />
            <span>{group.kind === "main" ? t("worktreeBuckets.newSessionMain") : group.kind === "project" ? t("worktreeBuckets.newSessionProject") : t("worktreeBuckets.newSessionWorktree")}</span>
          </button>
        )}
        {onRenameRequest && (
          <button
            className="reader-context-menu-item"
            type="button"
            role="menuitem"
            onClick={() => { closeMenu(); onRenameRequest(); }}
            style={contextMenuItemStyle}
          >
            <Pencil size={14} strokeWidth={1.8} aria-hidden="true" />
            <span>{t("worktreeBuckets.renameBranch")}</span>
          </button>
        )}
        {onDeleteRequest && (
          <>
            <div className="reader-context-menu-separator" role="separator" aria-orientation="horizontal" style={{ height: 1, margin: "3px 4px", background: "var(--border)" }} />
            <button
              className="reader-context-menu-item"
              data-danger="true"
              type="button"
              role="menuitem"
              onClick={() => { closeMenu(); onDeleteRequest(); }}
              style={{ ...contextMenuItemStyle, color: "#dc2626" }}
            >
              <Trash2 size={14} strokeWidth={1.8} aria-hidden="true" />
              <span>{t("worktreeBuckets.deleteWorktree")}</span>
            </button>
          </>
        )}
      </div>,
      document.body,
    ) : null;

  return (
    <span ref={anchorRef} style={{ display: "contents", userSelect: "none" }} onContextMenu={handleContextMenu} onKeyDown={handleContextMenuKey}>
      {children}
      {menu}
    </span>
  );
}

export function WorktreeSessionBuckets<T>({ items, sessionOf, deviceOf, renderItems, mainLabel, worktreeLabel, focusSessionId, focusSessionKey, showProjectPath, inventoryUrl, inventoryProjectKey, inventoryProjectRoot, inventoryDeviceId, onNewSession, virtualization, worktreeToggleScope, onWorktreeToggleAvailabilityChange }: {
  items: readonly T[];
  sessionOf: (item: T) => SessionInfo;
  deviceOf?: (item: T) => string;
  renderItems: (items: T[]) => ReactNode;
  mainLabel: string;
  worktreeLabel: string;
  focusSessionId?: string;
  focusSessionKey?: string;
  showProjectPath?: boolean;
  inventoryUrl?: string;
  inventoryProjectKey?: string;
  inventoryProjectRoot?: string;
  inventoryDeviceId?: string;
  onNewSession?: (cwd: string, deviceId?: string) => void;
  virtualization?: WorktreeVirtualization<T>;
  worktreeToggleScope?: string;
  onWorktreeToggleAvailabilityChange?: (scope: string, available: boolean) => void;
}) {
  const { t } = useI18n();
  const projects = new Map<string, { items: T[]; root: string; projectKey?: string; deviceId?: string; isGit: boolean }>();
  if (showProjectPath && virtualization) {
    for (const item of items) {
      const session = sessionOf(item);
      const root = session.projectRoot ?? session.cwd;
      const deviceId = deviceOf?.(item);
      const id = JSON.stringify([deviceId ?? "", session.projectKey ?? root]);
      const project = projects.get(id) ?? { items: [], root, projectKey: session.projectKey, deviceId, isGit: session.isGit === true };
      project.items.push(item);
      project.isGit ||= session.isGit === true;
      projects.set(id, project);
    }
  }
  const requests: InventoryRequest[] = showProjectPath && virtualization
    ? [...projects].filter(([, project]) => project.isGit).map(([id, project]) => ({ id, url: `/api/worktrees?cwd=${encodeURIComponent(project.root)}`, projectKey: project.projectKey, projectRoot: project.root, deviceId: project.deviceId }))
    : !showProjectPath && inventoryUrl ? [{ id: inventoryUrl, url: inventoryUrl, projectKey: inventoryProjectKey, projectRoot: inventoryProjectRoot, deviceId: inventoryDeviceId }] : [];
  requests.sort((left, right) => left.id.localeCompare(right.id));
  const inventoryKey = JSON.stringify(requests);
  const [collapsed, setCollapsed, worktreeCollapseStore] = useWorktreeCollapseState(worktreeToggleScope);
  const [inventories, setInventories] = useState<InventoryState>({ key: "", entries: {} });
  const requestId = useRef(0);
  const [refreshRevision, setRefreshRevision] = useState(0);

  const [renamingKey, setRenamingKey] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [deletingKey, setDeletingKey] = useState<string | null>(null);
  const [deletingIgnoredKey, setDeletingIgnoredKey] = useState<string | null>(null);
  const [mutationBusy, setMutationBusy] = useState(false);
  const [mutationError, setMutationError] = useState<string | null>(null);

  const displayLabel = (group: WorktreeSessionGroup) => group.kind === "main"
    ? mainLabel
    : group.kind === "project"
      ? group.label
      : shortWorktreeLabel(group.label) || worktreeLabel;

  useEffect(() => {
    const refresh = () => setRefreshRevision((value) => value + 1);
    window.addEventListener("pi-web:worktree-management-changed", refresh);
    return () => window.removeEventListener("pi-web:worktree-management-changed", refresh);
  }, []);

  useEffect(() => {
    const currentRequest = ++requestId.current;
    const controller = new AbortController();
    const specs = JSON.parse(inventoryKey) as InventoryRequest[];
    for (const spec of specs) {
      const url = new URL(spec.url, window.location.origin);
      url.searchParams.set("associations", "1");
      void fetch(`${url.pathname}${url.search}`, { signal: controller.signal }).then(async (response) => {
        const body = response.ok ? await response.json().catch(() => null) : null;
        return parseInventory(body, { projectKey: spec.projectKey, projectRoot: spec.projectRoot, deviceId: spec.deviceId, peerId: inventoryPeerId(spec.url) });
      }).catch(() => null).then((parsed) => {
        if (controller.signal.aborted || currentRequest !== requestId.current) return;
        setInventories((current) => ({ key: inventoryKey, entries: { ...(current.key === inventoryKey ? current.entries : {}), [spec.id]: parsed } }));
      });
    }
    return () => controller.abort();
  }, [inventoryKey, refreshRevision]);

  useEffect(() => {
    const specs = JSON.parse(inventoryKey) as InventoryRequest[];
    if (!specs.length) return;
    let timer: number | undefined;
    const schedule = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(() => { timer = undefined; setRefreshRevision((value) => value + 1); }, 100);
    };
    const visible = () => { if (document.visibilityState === "visible") schedule(); };
    window.addEventListener("focus", visible);
    document.addEventListener("visibilitychange", visible);
    const interval = window.setInterval(visible, 60_000);
    const source = typeof window.EventSource === "function" ? openReaderEventSource(["activity", "activity_meta", "peer_state"]) : null;
    let opened = false;
    if (source) {
      source.onopen = () => { if (opened) schedule(); opened = true; };
      source.onmessage = (event) => {
        let value: Record<string, unknown>;
        try { value = JSON.parse(event.data) as Record<string, unknown>; } catch { return; }
        const relevant = specs.some((spec) => (typeof value.device !== "string" || !spec.deviceId || value.device === spec.deviceId)
          && (typeof value.worktreeProjectKey !== "string" || !spec.projectKey || value.worktreeProjectKey === spec.projectKey));
        if (relevant && ((value.type === "activity" && value.worktreeAssociationChanged === true && value.replay !== true)
          || (value.type === "activity_meta" && value.reset === true) || (value.type === "peer_state" && value.online === true && value.snapshot !== true))) schedule();
      };
    }
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      window.clearInterval(interval);
      window.removeEventListener("focus", visible);
      document.removeEventListener("visibilitychange", visible);
      source?.close();
    };
  }, [inventoryKey]);

  // Mutations go to the device that owns the inventory, with its project root as cwd.
  const canManage = Boolean(inventoryUrl || inventoryProjectRoot);
  const runMutation = async (method: "PATCH" | "DELETE", body: Record<string, unknown>): Promise<"ok" | "ignored" | "error"> => {
    setMutationBusy(true);
    setMutationError(null);
    try {
      const url = new URL(inventoryUrl ?? "/api/worktrees", window.location.origin);
      const peer = url.searchParams.get("peer") ?? undefined;
      const cwd = url.searchParams.get("cwd") ?? inventoryProjectRoot;
      const res = await fetch(apiPathForPeer(peer, "worktrees"), {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd, ...body }),
      }).catch((error: unknown) => {
        if (method === "DELETE") throw new Error(t("worktreeGraph.cleanupResultUnknown"));
        throw error;
      });
      if (!res.ok) {
        const err = await res.json().catch(() => null) as { error?: string; dirty?: boolean; ignored?: boolean; unmerged?: boolean } | null;
        if (method === "DELETE" && (res.status === 502 || res.status === 504)) throw new Error(t("worktreeGraph.cleanupResultUnknown"));
        if (err?.dirty === true) throw new Error(t("worktreeBuckets.deleteDirtyBlocked"));
        if (err?.unmerged === true) throw new Error(t("worktreeBuckets.deleteUnmergedBlocked"));
        if (method === "DELETE" && err?.ignored === true && body.allowIgnored !== true) return "ignored";
        throw new Error(err?.error || `HTTP ${res.status}`);
      }
      window.dispatchEvent(new CustomEvent("pi-web:worktree-management-changed"));
      return "ok";
    } catch (err) {
      setMutationError(err instanceof Error ? err.message : t("worktreeBuckets.actionFailed"));
      return "error";
    } finally {
      setMutationBusy(false);
    }
  };

  const handleRename = async (group: WorktreeSessionGroup) => {
    const next = renameValue.trim();
    if (!next || next === group.branch) {
      setRenamingKey(null);
      return;
    }
    if (await runMutation("PATCH", { path: group.path, branch: next }) === "ok") setRenamingKey(null);
  };

  const handleDelete = async (group: WorktreeSessionGroup, allowIgnored = false) => {
    const result = await runMutation("DELETE", allowIgnored ? { path: group.path, allowIgnored: true } : { path: group.path });
    if (result === "ok") {
      setDeletingKey(null);
      setDeletingIgnoredKey(null);
    } else if (result === "ignored") {
      setDeletingIgnoredKey(group.key);
    } else {
      setDeletingIgnoredKey(null);
    }
  };

  const cancelDelete = () => {
    setDeletingKey(null);
    setDeletingIgnoredKey(null);
    setMutationError(null);
  };

  const groupActions = (group: WorktreeSessionGroup) => ({
    newSession: onNewSession && group.path ? () => onNewSession(group.path, inventoryDeviceId) : undefined,
    rename: canManage && group.kind === "worktree" && group.branch ? () => {
      setRenamingKey(group.key);
      setRenameValue(group.branch ?? "");
    } : undefined,
    remove: canManage && group.kind === "worktree" ? () => {
      setMutationError(null);
      setDeletingIgnoredKey(null);
      setDeletingKey(group.key);
    } : undefined,
  });

  const renderDeleteConfirm = (group: WorktreeSessionGroup) => {
    const confirmingIgnored = deletingIgnoredKey === group.key;
    return (
      <div className="activity-subproject-delete-confirm" role="alert" style={{ padding: "4px 10px" }}>
        <span>{t(confirmingIgnored ? "worktreeBuckets.deleteIgnoredConfirm" : "worktreeBuckets.deleteConfirm", { label: group.label })}</span>
        <button type="button" disabled={mutationBusy} onClick={() => void handleDelete(group, confirmingIgnored)}>{t("chat.confirm")}</button>
        <button type="button" disabled={mutationBusy} onClick={cancelDelete}>{t("i18n.cancel")}</button>
      </div>
    );
  };

  useEffect(() => {
    const id = renamingKey ?? deletingKey;
    virtualization?.onInteractionChange?.(id ? `bucket:${id}` : "", Boolean(id));
  }, [deletingKey, renamingKey, virtualization]);

  const partitions = showProjectPath && virtualization
    ? [...projects].map(([id, project]) => ({ id, items: project.items, root: project.root, projectKey: project.projectKey, deviceId: project.deviceId }))
    : [{ id: inventoryUrl ?? "", items, root: inventoryProjectRoot, projectKey: inventoryProjectKey, deviceId: inventoryDeviceId }];
  const orderedGroups: WorktreeSessionGroup[] = [];
  const unavailableGroups = new Set<string>();
  const projectByGroup = new Map<string, { id: string; root: string }>();
  const entries = inventories.key === inventoryKey ? inventories.entries : {};
  for (const partition of partitions) {
    const request = requests.find((candidate) => candidate.id === partition.id);
    const inventory = request ? entries[request.id] : undefined;
    const projectKey = partition.projectKey ?? inventory?.projectKey;
    const groups = groupSessionsByWorktree(partition.items, sessionOf, deviceOf,
      inventory && projectKey ? {
        projectKey,
        deviceId: partition.deviceId,
        associationsAvailable: inventory.associationsAvailable,
        ...(inventory.mainPath ? { mainPath: inventory.mainPath } : {}),
        ...(inventory.mainBranch ? { mainBranch: inventory.mainBranch } : {}),
        worktrees: inventory.worktrees,
      } : undefined);
    for (const group of groups) {
      if (request && !inventory?.associationsAvailable) unavailableGroups.add(group.key);
      if (partition.root) projectByGroup.set(group.key, { id: partition.id, root: partition.root });
      orderedGroups.push(group);
    }
  }
  const associationCount = (group: WorktreeSessionGroup, count: number) => unavailableGroups.has(group.key)
    ? <button type="button" onClick={() => setRefreshRevision((value) => value + 1)} title={t("worktreeGraph.associatedSessionsUnavailable")} aria-label={t("worktreeGraph.associatedSessionsUnavailable")} style={{ color: "inherit", fontSize: 10 }}>(?)</button>
    : <span style={{ flexShrink: 0, color: "inherit", fontSize: 10, fontWeight: 500 }}>({count})</span>;
  const itemsForGroup = (group: WorktreeSessionGroup) => {
    const sessions = new Set(group.items);
    const ids = new Set(group.items.map((session) => session.id));
    return items.filter((item) => sessions.has(sessionOf(item)) || (!deviceOf && ids.has(sessionOf(item).id)));
  };
  const hasGroupFocus = (groupItems: T[]) => groupItems.some((item) => focusSessionKey
    ? `${deviceOf?.(item) ?? "local"}:${sessionOf(item).id}` === focusSessionKey
    : sessionOf(item).id === focusSessionId);
  const worktreeToggleTargetsRef = useRef<WorktreeToggleTarget[]>([]);
  const worktreeToggleTargetOwnerRef = useRef<symbol | null>(null);
  if (worktreeToggleTargetOwnerRef.current === null) worktreeToggleTargetOwnerRef.current = Symbol("worktree-toggle-target");
  const worktreeToggleTargets = orderedGroups
    .filter((group) => group.kind === "worktree")
    .map((group) => {
      const groupItems = itemsForGroup(group);
      return { key: group.key, hasFocus: hasGroupFocus(groupItems), hasItems: groupItems.length > 0 };
    })
    .filter((target): target is WorktreeToggleTarget & { hasItems: true } => target.hasItems);
  worktreeToggleTargetsRef.current = worktreeToggleTargets;
  const worktreeToggleTargetSignature = worktreeToggleTargets.map((target) => `${target.key}:${target.hasFocus ? "1" : "0"}`).join("\u0000");
  useLayoutEffect(() => {
    if (!worktreeToggleScope) return;
    const owner = worktreeToggleTargetOwnerRef.current;
    if (owner === null) return;
    worktreeCollapseStore.targets.set(owner, worktreeToggleTargetsRef.current);
    setCollapsed((current) => {
      let next = current;
      for (const target of registeredWorktreeToggleTargets(worktreeCollapseStore)) {
        if (Object.prototype.hasOwnProperty.call(next, target.key)) continue;
        next = { ...next, [target.key]: !target.hasFocus };
      }
      return next;
    });
    return () => {
      worktreeCollapseStore.targets.delete(owner);
    };
  }, [setCollapsed, worktreeCollapseStore, worktreeToggleScope, worktreeToggleTargetSignature]);
  useEffect(() => {
    if (!worktreeToggleScope || !onWorktreeToggleAvailabilityChange) return;
    onWorktreeToggleAvailabilityChange(worktreeToggleScope, worktreeToggleTargetsRef.current.length > 0);
    return () => onWorktreeToggleAvailabilityChange(worktreeToggleScope, false);
  }, [onWorktreeToggleAvailabilityChange, worktreeToggleScope, worktreeToggleTargetSignature]);
  useEffect(() => {
    if (!worktreeToggleScope) return;
    const handleBulkToggle = (event: Event) => {
      const scope = (event as CustomEvent<{ scope?: string }>).detail?.scope;
      if (scope !== worktreeToggleScope || handledWorktreeBulkToggleEvents.has(event)) return;
      const targets = registeredWorktreeToggleTargets(worktreeCollapseStore);
      if (targets.length === 0) return;
      handledWorktreeBulkToggleEvents.add(event);
      setCollapsed((current) => {
        const allExpanded = targets.every((target) => {
          const closed = current[target.key] !== undefined ? current[target.key] : !target.hasFocus;
          return !closed;
        });
        const next = { ...current };
        for (const target of targets) next[target.key] = allExpanded;
        return next;
      });
    };
    window.addEventListener("pi-web:worktree-bulk-toggle", handleBulkToggle);
    return () => window.removeEventListener("pi-web:worktree-bulk-toggle", handleBulkToggle);
  }, [setCollapsed, worktreeCollapseStore, worktreeToggleScope]);

  if (showProjectPath && !virtualization) {
    const projectSections = new Map<string, T[]>();
    for (const item of items) {
      const session = sessionOf(item);
      const key = JSON.stringify([deviceOf?.(item) ?? "local", session.projectKey ?? session.projectRoot ?? session.cwd]);
      const rows = projectSections.get(key) ?? [];
      rows.push(item);
      projectSections.set(key, rows);
    }
    return [...projectSections].map(([key, rows]) => {
      const session = sessionOf(rows[0]);
      const path = session.projectRoot ?? session.cwd;
      return <section key={key}>
        <div style={{ padding: "4px 10px", color: "#60a5fa", overflowWrap: "anywhere", fontSize: 11 }}>{path}</div>
        <WorktreeSessionBuckets items={rows} sessionOf={sessionOf} deviceOf={deviceOf} renderItems={renderItems}
          mainLabel={mainLabel} worktreeLabel={worktreeLabel} focusSessionId={focusSessionId} focusSessionKey={focusSessionKey}
          inventoryProjectKey={session.projectKey} inventoryProjectRoot={path} inventoryDeviceId={deviceOf?.(rows[0])}
          inventoryUrl={`/api/worktrees?cwd=${encodeURIComponent(path)}`} onNewSession={onNewSession} />
      </section>;
    });
  }

  const groupIsClosed = (group: WorktreeSessionGroup, groupItems: T[] = itemsForGroup(group)) => collapsed[group.key] !== undefined
    ? collapsed[group.key]
    : group.kind === "worktree" && !hasGroupFocus(groupItems);
  if (virtualization) {
    const virtualRows: Array<SessionSidebarRow<T, WorktreeSessionGroup>> = [];
    const rowGroups = new Map<string, WorktreeSessionGroup>();
    const seenProjects = new Set<string>();
    const appendTreeRows = (nodes: WorktreeVirtualTreeNode<T>[], depth: number, group: WorktreeSessionGroup) => {
      for (const node of nodes) {
        const session = sessionOf(node.item);
        const id = JSON.stringify([group.key, session.id]);
        const collapsed = virtualization.collapsedSessionIds?.has(session.id) ?? false;
        rowGroups.set(id, group);
        virtualRows.push({
          kind: "session",
          id,
          session: node.item,
          depth,
          hasChildren: node.children.length > 0,
          collapsed,
          height: virtualization.rowHeights?.[id] ?? SESSION_ROW_HEIGHT,
        });
        if (node.children.length > 0 && !collapsed) appendTreeRows(node.children, depth + 1, group);
      }
    };
    for (const group of orderedGroups) {
      const project = projectByGroup.get(group.key);
      if (showProjectPath && project && !seenProjects.has(project.id)) {
        seenProjects.add(project.id);
        const id = `project:${deviceOf ? project.id : project.root}`;
        virtualRows.push({ kind: "project", id, path: project.root, height: virtualization.rowHeights?.[id] ?? PROJECT_ROW_HEIGHT });
      }
      const groupItems = itemsForGroup(group);
      if (group.kind === "project") {
        appendTreeRows(virtualization.buildTree(groupItems), 0, group);
        continue;
      }
      const closed = groupIsClosed(group, groupItems);
      virtualRows.push({
        kind: "bucket",
        id: `bucket:${group.key}`,
        bucket: { id: group.key, label: group.label, items: groupItems, value: group },
        collapsed: closed,
        height: virtualization.rowHeights?.[`bucket:${group.key}`] ?? SUBPROJECT_ROW_HEIGHT,
      });
      if (!closed) appendTreeRows(virtualization.buildTree(groupItems), 0, group);
    }
    const localTop = Math.max(0, virtualization.scrollTop - virtualization.originOffset);
    const localViewport = Math.max(0, virtualization.viewportHeight - Math.max(0, virtualization.originOffset - virtualization.scrollTop));
    const pinned = new Set<string>();
    for (const row of virtualRows) {
      if (virtualization.pinnedIds?.has(row.id) || (row.kind === "session" && virtualization.pinnedIds?.has(sessionOf(row.session).id))) pinned.add(row.id);
    }
    const window = getVirtualRowWindow(virtualRows, localTop, localViewport, virtualization.overscanRows ?? 4, pinned);

    const renderBucketHeader = (group: WorktreeSessionGroup, groupItems: T[], closed: boolean): ReactNode => {
      const label = displayLabel(group);
      const hasItems = groupItems.length > 0;
      const isEditing = renamingKey === group.key;
      const isConfirmingDelete = deletingKey === group.key;
      const actions = groupActions(group);
      const indicator = hasItems ? (
        <span style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 11, height: 22, flexShrink: 0, color: closed ? "#dc2626" : undefined, transform: closed ? "none" : "rotate(90deg)", transition: "transform 0.12s" }}><ChevronRight size={11} strokeWidth={1.9} aria-hidden="true" /></span>
      ) : (
        <span aria-hidden="true" style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 11, height: 22, flexShrink: 0 }}><span style={{ width: 4, height: 4, borderRadius: "50%", background: "currentColor", opacity: 0.55 }} /></span>
      );
      const toggle = hasItems ? (
        <button className="activity-subproject-toggle" type="button" onClick={() => setCollapsed((current) => ({ ...current, [group.key]: !closed }))} aria-expanded={!closed} title={group.path || undefined} aria-label={closed ? t("worktreeBuckets.expand", { label }) : t("worktreeBuckets.collapse", { label })}>
          {indicator}
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</span>
        </button>
      ) : (
        <span className="activity-subproject-toggle activity-subproject-toggle-empty" tabIndex={0} aria-label={label} style={{ cursor: "default" }}>
          {indicator}
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</span>
        </span>
      );
      const title = isEditing ? (
        <>
          {hasItems ? (
            <button className="activity-subproject-toggle activity-subproject-toggle-editing" type="button" onClick={() => setCollapsed((current) => ({ ...current, [group.key]: !closed }))} aria-expanded={!closed}>
              {indicator}
            </button>
          ) : (
            <span className="activity-subproject-toggle activity-subproject-toggle-editing activity-subproject-toggle-empty" aria-hidden="true" style={{ cursor: "default" }}>{indicator}</span>
          )}
          <div className="activity-subproject-rename activity-subproject-rename-inline" role="group" aria-label={t("worktreeBuckets.renameBranchFor", { label: group.label })} onClick={(e) => e.stopPropagation()}>
            <input autoFocus value={renameValue} disabled={mutationBusy} onChange={(e) => setRenameValue(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void handleRename(group); if (e.key === "Escape") setRenamingKey(null); }} aria-label={t("worktreeBuckets.renameBranch")} />
            <button type="button" disabled={mutationBusy || !renameValue.trim()} onClick={() => void handleRename(group)} title={t("chat.confirm")} aria-label={t("chat.confirm")}><Check size={13} aria-hidden="true" /></button>
            <button type="button" disabled={mutationBusy} onClick={() => setRenamingKey(null)} title={t("i18n.cancel")} aria-label={t("i18n.cancel")}><X size={13} aria-hidden="true" /></button>
          </div>
        </>
      ) : toggle;
      return (
        <>
          <div className="activity-subproject-header activity-subproject-header-sidebar">
            <WorktreeContextMenu group={group} onRenameRequest={actions.rename} onDeleteRequest={actions.remove} onNewSessionRequest={actions.newSession} onOpenChange={(open) => virtualization.onInteractionChange?.(`bucket:${group.key}`, open)}>
              {title}
            </WorktreeContextMenu>
            {associationCount(group, groupItems.length)}
            {actions.newSession && <button className="activity-project-action" type="button" onClick={(e) => { e.stopPropagation(); actions.newSession!(); }} title={t("worktreeBuckets.newSessionIn", { label })} aria-label={t("worktreeBuckets.newSessionIn", { label })}><MessageSquarePlus size={14} strokeWidth={1.8} aria-hidden="true" /></button>}
          </div>
          {mutationError && isEditing && <div role="alert" style={{ padding: "2px 10px 4px", color: "#dc2626", fontSize: 10 }}>{mutationError}</div>}
          {isConfirmingDelete && renderDeleteConfirm(group)}
          {mutationError && isConfirmingDelete && <div role="alert" style={{ padding: "2px 10px 4px", color: "#dc2626", fontSize: 10 }}>{mutationError}</div>}
        </>
      );
    };

    return (
      <div data-virtual-worktree-window="true" style={{ position: "relative", height: window.totalHeight }}>
        {window.indices.map((index) => {
          const row = virtualRows[index];
          return (
            <MeasuredWorktreeVirtualRow key={row.id} rowId={row.id} top={window.offsets[index]} height={row.height} onMeasure={virtualization.onRowMeasure}>
              {row.kind === "project"
                ? <div style={{ padding: "4px 10px", color: "#60a5fa", overflowWrap: "anywhere", fontSize: 11 }}>{row.path}</div>
                : row.kind === "bucket"
                  ? renderBucketHeader(row.bucket.value, row.bucket.items, row.collapsed)
                  : <AssociationContext.Provider value={rowGroups.get(row.id)?.associations ?? null}>{virtualization.renderSession(row.session, row.depth, row.hasChildren, row.collapsed)}</AssociationContext.Provider>}
            </MeasuredWorktreeVirtualRow>
          );
        })}
      </div>
    );
  }

  return orderedGroups.map((group) => {
    const groupItems = itemsForGroup(group);
    if (group.kind === "project") {
      return <div key={group.key}>{renderItems(groupItems)}</div>;
    }
    const closed = groupIsClosed(group, groupItems);
    const label = displayLabel(group);
    const hasItems = groupItems.length > 0;

    const isEditing = renamingKey === group.key;
    const isConfirmingDelete = deletingKey === group.key;
    const actions = groupActions(group);
    const indicator = hasItems ? (
      <span style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 11, height: 22, flexShrink: 0, color: closed ? "#dc2626" : undefined, transform: closed ? "none" : "rotate(90deg)", transition: "transform 0.12s" }}>
        <ChevronRight size={11} strokeWidth={1.9} aria-hidden="true" />
      </span>
    ) : (
      <span aria-hidden="true" style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 11, height: 22, flexShrink: 0 }}><span style={{ width: 4, height: 4, borderRadius: "50%", background: "currentColor", opacity: 0.55 }} /></span>
    );
    const toggle = hasItems ? (
      <button
        className="activity-subproject-toggle"
        type="button"
        onClick={() => setCollapsed((current) => ({ ...current, [group.key]: !closed }))}
        aria-expanded={!closed}
        title={group.path || undefined}
        aria-label={closed ? t("worktreeBuckets.expand", { label }) : t("worktreeBuckets.collapse", { label })}
      >
        {indicator}
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {label}
        </span>
      </button>
    ) : (
      <span className="activity-subproject-toggle activity-subproject-toggle-empty" tabIndex={0} aria-label={label} style={{ cursor: "default" }}>
        {indicator}
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</span>
      </span>
    );

    const title = isEditing ? (
      <>
        {hasItems ? (
          <button className="activity-subproject-toggle activity-subproject-toggle-editing" type="button" onClick={() => setCollapsed((current) => ({ ...current, [group.key]: !closed }))} aria-expanded={!closed}>
            {indicator}
          </button>
        ) : (
          <span className="activity-subproject-toggle activity-subproject-toggle-editing activity-subproject-toggle-empty" aria-hidden="true" style={{ cursor: "default" }}>{indicator}</span>
        )}
        <div className="activity-subproject-rename activity-subproject-rename-inline" role="group" aria-label={t("worktreeBuckets.renameBranchFor", { label: group.label })} onClick={(e) => e.stopPropagation()}>
          <input
            autoFocus
            value={renameValue}
            disabled={mutationBusy}
            onChange={(e) => setRenameValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleRename(group);
              if (e.key === "Escape") setRenamingKey(null);
            }}
            aria-label={t("worktreeBuckets.renameBranch")}
          />
          <button type="button" disabled={mutationBusy || !renameValue.trim()} onClick={() => void handleRename(group)} title={t("chat.confirm")} aria-label={t("chat.confirm")}><Check size={13} aria-hidden="true" /></button>
          <button type="button" disabled={mutationBusy} onClick={() => setRenamingKey(null)} title={t("i18n.cancel")} aria-label={t("i18n.cancel")}><X size={13} aria-hidden="true" /></button>
        </div>
      </>
    ) : toggle;

    return (
      <section key={group.key} data-worktree-group={group.kind}>
        <div className="activity-subproject-header activity-subproject-header-sidebar">
          <WorktreeContextMenu
            group={group}
            onRenameRequest={actions.rename}
            onDeleteRequest={actions.remove}
            onNewSessionRequest={actions.newSession}
          >
            {title}
          </WorktreeContextMenu>
          {associationCount(group, group.items.length)}
          {actions.newSession && (
            <button
              className="activity-project-action"
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                actions.newSession!();
              }}
              title={t("worktreeBuckets.newSessionIn", { label })}
              aria-label={t("worktreeBuckets.newSessionIn", { label })}
            >
              <MessageSquarePlus size={14} strokeWidth={1.8} aria-hidden="true" />
            </button>
          )}
        </div>
        {mutationError && isEditing && <div role="alert" style={{ padding: "2px 10px 4px", color: "#dc2626", fontSize: 10 }}>{mutationError}</div>}
        {isConfirmingDelete && renderDeleteConfirm(group)}
        {mutationError && isConfirmingDelete && <div role="alert" style={{ padding: "2px 10px 4px", color: "#dc2626", fontSize: 10 }}>{mutationError}</div>}
        {!closed && <AssociationContext.Provider value={group.associations ?? null}>{renderItems(groupItems)}</AssociationContext.Provider>}
      </section>
    );
  });
}
