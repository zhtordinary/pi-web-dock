import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const source = await readFile(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");
const appShell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const sessionItemSource = source.slice(source.indexOf("function SessionItem("));

function compileSourceExpression(expression, context) {
  const output = ts.transpileModule(`globalThis.__compiled = (${expression});`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  runInNewContext(output, context);
  return context.__compiled;
}

function sourceCallback(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `missing production callback: ${startMarker}`);
  const block = source.slice(start, end);
  const open = block.indexOf("useCallback(") + "useCallback(".length;
  const deps = block.lastIndexOf("  }, [");
  assert.ok(open >= "useCallback(".length && deps > open, `missing callback dependencies: ${startMarker}`);
  return block.slice(open, deps + 3).replace(/,\\s*$/, "");
}

function sourceEffect(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `missing production effect: ${startMarker}`);
  const block = source.slice(source.lastIndexOf("useEffect(() => {", start), end + endMarker.length);
  const open = block.indexOf("useEffect(") + "useEffect(".length;
  const deps = block.lastIndexOf("  }, [");
  assert.ok(open >= "useEffect(".length && deps > open, `missing effect dependencies: ${startMarker}`);
  return block.slice(open, deps + 3).replace(/,\\s*$/, "");
}

function sessionRefreshHarness() {
  const loadExpression = sourceCallback(
    "  const loadSessions = useCallback",
    "  useEffect(() => {",
  );
  const runningExpression = sourceEffect(
    "    const snapshotReady = !loading && sessionListSnapshotView === showArchived;",
    "  }, [effectiveRunningSessionIds, selectedSessionId, allSessions, loadSessions, onBackgroundTaskDone, loading, sessionListSnapshotView, showArchived]);",
  );
  const state = {
    loading: true,
    snapshotView: null,
    allSessions: [],
    running: new Set(),
    unread: new Set(),
    requests: [],
    loads: [],
    completed: [],
  };
  const refs = {
    currentArchiveView: { current: false },
    sessionLoadRequest: { current: 0 },
    sessionLoadInFlight: { current: null },
    previousRunning: { current: new Set() },
    pendingRunning: { current: { view: false, ids: new Set() } },
    pendingCompleted: { current: { view: false, ids: new Set() } },
  };
  const fetch = (url) => new Promise((resolve, reject) => state.requests.push({ url, resolve, reject }));
  const loadSessionActivityTimes = async () => {};
  const runLoad = (...args) => {
    const promise = loadSessions(...args);
    state.loads.push(promise);
    return promise;
  };
  const base = {
    fetch,
    URLSearchParams,
    showArchived: false,
    currentArchiveViewRef: refs.currentArchiveView,
    sessionLoadRequestRef: refs.sessionLoadRequest,
    sessionLoadInFlightRef: refs.sessionLoadInFlight,
    loadSessionActivityTimes,
    shouldApplySessionListResponse: (requestId, currentId) => requestId === currentId,
    setLoading: (value) => { state.loading = value; },
    setAllSessions: (value) => { state.allSessions = typeof value === "function" ? value(state.allSessions) : value; },
    setSessionListSnapshotView: (value) => { state.snapshotView = value; },
    setError: () => {},
  };
  const loadSessions = compileSourceExpression(loadExpression, base);
  const applyRunning = (running) => {
    state.running = running;
    const context = {
      effectiveRunningSessionIds: running,
      selectedSessionId: null,
      allSessions: state.allSessions,
      loadSessions: runLoad,
      onBackgroundTaskDone: (ids) => state.completed.push(Array.from(ids)),
      loading: state.loading,
      sessionListSnapshotView: state.snapshotView,
      showArchived: false,
      pendingRunningRefreshRef: refs.pendingRunning,
      pendingBackgroundDoneRef: refs.pendingCompleted,
      previousRunningSessionIdsRef: refs.previousRunning,
      setUnreadSessionIds: (update) => { state.unread = typeof update === "function" ? update(state.unread) : update; },
    };
    return compileSourceExpression(runningExpression, context)();
  };
  return { state, load: runLoad, applyRunning };
}

test("local unread storage follows other tabs without using filtered session lists", () => {
  const start = source.indexOf('const UNREAD_SESSIONS_STORAGE_KEY =');
  const end = source.indexOf('/**\n * Return all projects', start);
  assert.ok(start >= 0 && end > start);
  const helperSource = `${source.slice(start, end)}\nglobalThis.helpers = { loadUnreadSessionIds, watchUnreadSessionIds };`;
  const script = ts.transpileModule(helperSource, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const values = new Map();
  const localStorage = { getItem: (key) => values.get(key) ?? null };
  const listeners = new Set();
  const window = {
    localStorage,
    addEventListener: (type, listener) => { assert.equal(type, "storage"); listeners.add(listener); },
    removeEventListener: (type, listener) => { assert.equal(type, "storage"); listeners.delete(listener); },
  };
  const context = { window };
  runInNewContext(script, context);
  const changes = [];
  const stop = context.helpers.watchUnreadSessionIds((ids) => changes.push([...ids]));
  const emit = (key, area = localStorage) => { for (const listener of listeners) listener({ key, storageArea: area }); };
  const key = "pi-web:unread-session-ids";
  values.set(key, JSON.stringify(["active", "archived"]));
  emit(key);
  values.set(key, JSON.stringify(["archived"]));
  emit(key);
  values.set(key, "broken json");
  emit(key);
  values.set(key, JSON.stringify({ id: "not an array" }));
  emit(key);
  values.clear();
  emit(null);
  emit("another-key");
  emit(key, {});
  assert.deepEqual(changes, [["active", "archived"], ["archived"], [], [], []]);
  stop();
  assert.equal(listeners.size, 0);
  assert.doesNotMatch(source, /existingIds\.has\(id\)/);
  assert.match(source, /previous\.size === next\.size && \[\.\.\.previous\]\.every\(\(id\) => next\.has\(id\)\)/);
  assert.match(source, /externalUnreadUpdateRef\.current === unreadSessionIds/);
  assert.match(source, /onSessionDeleted=\{\(id\) => \{ handleSessionDeleted\(id\)/);
});

test("file-manager actions belong to Reader file menus and the file viewer", async () => {
  assert.doesNotMatch(source, /open-in-explorer|openInFileManager|FileManagerAvailability|fileManagerError|FolderOutput|toolbarControl/);
  const explorer = await readFile(new URL("./ExplorerSection.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(explorer, /toolbarControl/);
  for (const component of ["FileExplorer.tsx", "FileViewer.tsx"]) {
    const readerSource = await readFile(new URL(`./${component}`, import.meta.url), "utf8");
    assert.match(readerSource, /files\/reveal/);
    assert.match(readerSource, /files\.openInFolder/);
  }
  for (const removed of [
    "../app/api/open-in-explorer/route.ts",
    "../app/api/open-in-explorer/route.test.mjs",
    "../lib/open-in-file-manager.ts",
    "../lib/open-in-file-manager.test.mjs",
  ]) {
    await assert.rejects(access(new URL(removed, import.meta.url)), { code: "ENOENT" });
  }
});

test("context-injected sessions participate in sidebar lineage", () => {
  assert.match(source, /const parentId = lineageParentId\(s\)/);
});

test("search source labels render once and retain relative time", () => {
  const searchResult = source.slice(source.indexOf("function SearchResultItem("));
  assert.equal((searchResult.match(/searchLabels\.join/g) ?? []).length, 1);
  assert.match(searchResult, /relativeTime\(hit\.activityAt \?\? hit\.modified\)/);
});

test("context-injected sessions use the context icon without the fork glyph", () => {
  assert.match(sessionItemSource, /session\.contextSourceSessionId && \(\n/);
  assert.match(sessionItemSource, /session\.parentSessionId \|\| session\.relation\?\.kind === "fork" \|\| \(!session\.contextSourceSessionId && depth > 0\)/);
  assert.match(sessionItemSource, /forkOriginLabelKey\(session\.relation\)/);
  assert.doesNotMatch(sessionItemSource, /session\.parentSessionId \|\| session\.contextSourceSessionId \|\|/);
});

test("subagent rows default to hidden and expose shared model/context-menu behavior", () => {
  assert.match(source, /useSubagentVisibility/);
  assert.match(source, /visibleSubagentSessions/);
  assert.match(source, /sessionDisplayTitle\(session, 50\)/);
  assert.match(source, /SessionListMeta session=\{session\}/);
  assert.match(source, /onSubagentContextMenu=\{openSubagentContextMenu\}/);
  assert.match(source, /setSubagentVisibility\(subagentContextMenu\.id/);
});

test("keeps only the selected hidden subagent visible without changing visibility settings", () => {
  const start = source.indexOf("  const visibleSubagentSessions = useMemo(");
  const end = source.indexOf("  const subagentParentIds = useMemo(", start);
  assert.ok(start >= 0 && end > start);
  const visibilityBlock = source.slice(start, end);
  assert.match(visibilityBlock, /if \(session\.id === selectedSessionId \|\| !isHiddenRelation\(session\.relation\)\) return true;/);
  assert.doesNotMatch(visibilityBlock, /setSubagentVisibility/);
});

test("only Shift+click bypasses session deletion confirmation", () => {
  assert.match(
    sessionItemSource,
    /const handleDeleteClick[\s\S]*?if \(e\.shiftKey\) \{\s*void performDelete\(\);\s*\} else \{\s*setConfirmDelete\(true\);/,
  );
});

test("does not register row-level session deletion shortcuts", () => {
  assert.doesNotMatch(sessionItemSource, /const handleKeyDown/);
  assert.doesNotMatch(sessionItemSource, /onKeyDown=\{handleKeyDown\}/);
  assert.doesNotMatch(sessionItemSource, /tabIndex=\{0\}/);
});

test("the shell owns running-session SSE and its bounded visible-tab fallback", () => {
  assert.match(appShell, /openReaderEventSource\(\["running"\]\)/);
  assert.doesNotMatch(appShell, /new EventSource\("\/api\/agent\/running\/events"\)/);
  assert.match(appShell, /fetch\("\/api\/agent\/running"/);
  assert.match(appShell, /RUNNING_SESSIONS_POLL_MS/);
  assert.match(appShell, /RUNNING_SESSIONS_POLL_TIMEOUT_MS/);
  assert.match(appShell, /signal: current.signal/);
  assert.match(appShell, /document\.addEventListener\("visibilitychange", onVisibilityChange\)/);
  assert.doesNotMatch(source, /fetch\("\/api\/agent\/running"/);
});

test("session visibility remains caller-controlled across reader transitions", () => {
  assert.match(source, /const sessionsOpen = controlledSessionsOpen \?\? internalSessionsOpen/);
  assert.doesNotMatch(source, /previousReaderModeRef/);
  assert.doesNotMatch(source, /if \(readerMode\) \{[\s\S]{0,180}setSessionsOpen/);
  assert.doesNotMatch(source, /setSessionsOpen\(false\)[\s\S]{0,120}setSessionsOpen\(true\)/);
});

test("raw session sidebar shares activity time and subproject visibility state", () => {
  assert.match(source, /useSharedActivityFilters/);
  assert.match(source, /session-runs\?scope=local/);
  assert.match(source, /lastActivityAt/);
  assert.match(source, /isWithinActivityTimeRange/);
  assert.match(source, /autoHideEmptySubprojects/);
  assert.match(source, /autoHiddenSubprojectIds/);
  assert.match(source, /filterSubprojectItems/);
  assert.match(source, /visibleFilteredSessions/);
});
test("coalesces sidebar activity reads without reusing completed cache", () => {
  assert.match(source, /import \{ clearSessionActivityCache, fetchSessionActivity \} from "@\/lib\/session-activity-fetch";/);
  assert.match(source, /const activityUrl = `\/api\/session-runs\?scope=local\$\{showArchived \? "&archived=1" : ""\}`;/);
  assert.match(source, /const body = await fetchSessionActivity<[\s\S]*?>\(activityUrl, \{ force: true \}\);/);
  assert.doesNotMatch(source, /const response = await fetch\(`\/api\/session-runs\?scope=local/);
});

test("the session sidebar and chat consume the same shell running-session set", () => {
  assert.match(source, /runningSessionIds: Set<string>/);
  assert.match(appShell, /runningSessionIds=\{runningSessionIds\}/);
  assert.match(appShell, /sessionRunning=\{Boolean\(selectedSession && runningSessionIds\.has\(selectedSession\.id\)\)\}/);
  assert.doesNotMatch(source, /setRunningSessionIds|onRunningSessionIdsChange/);
});

test("includes project activity counts in accessible labels", () => {
  assert.match(
    source,
    /aria-label=\{`\$\{t\("sidebar\.agentRunning"\)\} \(\$\{activity\.running\}\)`\}/,
  );
  assert.match(
    source,
    /aria-label=\{`\$\{t\("sidebar\.newSessionActivity"\)\} \(\$\{activity\.unread\}\)`\}/,
  );
});

test("does not persist an unchanged fallback title ending in whitespace", () => {
  assert.match(
    sessionItemSource,
    /const name = renameValue\.trim\(\);[\s\S]*?if \(renameValue === title \|\| name === \(session\.name \?\? ""\)\) return;/,
  );
});

test("offers the downstream context-menu hook only on a normal session row", () => {
  assert.match(sessionItemSource, /const handleContextMenu[\s\S]*?dispatchSessionRowContextMenu\(\{/);
  assert.match(
    sessionItemSource,
    /onContextMenu=\{confirmDelete \|\| renaming \? undefined : handleContextMenu\}/,
  );
});

test("initial running events wait for the first session snapshot before forcing refresh", async () => {
  const h = sessionRefreshHarness();
  const initialLoad = h.load(true, false, true);
  assert.deepEqual(h.state.requests.map(({ url }) => url), ["/api/sessions?summary=1"]);

  h.applyRunning(new Set(["running-before-first-frame"]));
  assert.deepEqual(h.state.requests.map(({ url }) => url), ["/api/sessions?summary=1"], "loading must not issue force=1");

  h.state.requests[0].resolve({ ok: true, json: async () => ({ sessions: [] }) });
  await initialLoad;
  assert.equal(h.state.loading, false);
  assert.equal(h.state.snapshotView, false);

  h.applyRunning(new Set(["running-before-first-frame"]));
  assert.deepEqual(h.state.requests.map(({ url }) => url), ["/api/sessions?summary=1", "/api/sessions?force=1"], "the pending unlisted run refreshes after the first frame");
});

test("first-frame running completion refreshes and reports background completion", async () => {
  const h = sessionRefreshHarness();
  const initialLoad = h.load(true, false, true);
  h.applyRunning(new Set(["background-session"]));
  h.state.requests[0].resolve({ ok: true, json: async () => ({ sessions: [] }) });
  await initialLoad;
  h.applyRunning(new Set(["background-session"]));
  h.state.requests[1].resolve({ ok: true, json: async () => ({ sessions: [{ id: "background-session" }] }) });
  await h.state.loads[1];

  h.state.allSessions = [{ id: "background-session" }];
  h.applyRunning(new Set());
  assert.deepEqual(h.state.requests.map(({ url }) => url), ["/api/sessions?summary=1", "/api/sessions?force=1", "/api/sessions?force=1"]);
  assert.deepEqual(h.state.completed, [["background-session"]]);
  assert.ok(h.state.unread.has("background-session"));
});

test("manual and lifecycle refreshes bypass the server session-list cache", () => {
  assert.match(source, /params\.set\("force", "1"\)/);
  assert.match(source, /params\.set\("summary", "1"\)/);
  assert.match(source, /fetch\(`\/api\/sessions\$\{query \? `\?\$\{query\}` : ""\}`/);
  assert.match(source, /cache: "no-store"/);
  assert.match(source, /const previousShowArchivedRef = useRef\(showArchived\);/);
  assert.match(source, /const viewChanged = previousShowArchivedRef\.current !== showArchived;/);
  assert.match(source, /loadSessions\(isFirst \|\| viewChanged, !isFirst && !viewChanged, isFirst && !showArchived\)/);
  assert.match(source, /onClick=\{handleRefreshSessions\}/);
  assert.match(source, /loadSessions\(false, true\);[\s\S]*?onBackgroundTaskDone/);
});

test("does not expose disk-backed actions for transient sessions", () => {
  assert.match(sessionItemSource, /if \(session\.transient\) return;/);
  assert.match(sessionItemSource, /\{hover\.hovered && !session\.transient && \(/);
});

test("archive action releases its busy state after a successful response", () => {
  const start = sessionItemSource.indexOf("const handleArchiveClick");
  const end = sessionItemSource.indexOf("const handleContextMenu", start);
  const archiveSource = sessionItemSource.slice(start, end);
  assert.match(
    archiveSource,
    /finally \{\s*setArchiving\(false\);\s*\}/,
  );
  assert.match(archiveSource, /if \(archiving \|\| isRunning \|\| lifecycleManagedByParent\) return;/);
  const searchResultSource = source.slice(source.indexOf("function SearchResultItem("));
  assert.match(searchResultSource, /if \(busy \|\| isRunning \|\| lifecycleManagedByParent\) return;/);
  assert.match(searchResultSource, /disabled=\{isRunning \|\| lifecycleManagedByParent\}/);
  const searchArchive = searchResultSource.slice(searchResultSource.indexOf("const archive = async"), searchResultSource.indexOf("const remove = async"));
  assert.doesNotMatch(searchArchive, /confirmSessionLifecycleScope|window\.confirm/);
  assert.match(searchArchive, /fetch\(`\/api\/sessions\/\$\{encodeURIComponent\(hit\.id\)\}\/archive`/);
  const searchRemove = searchResultSource.slice(searchResultSource.indexOf("const remove = async"));
  assert.doesNotMatch(searchRemove, /confirmSessionLifecycleScope|window\.confirm/);
  assert.match(searchRemove, /fetch\(`\/api\/sessions\/\$\{encodeURIComponent\(hit\.id\)\}`, \{ method: "DELETE" \}\)/);
  const performDelete = sessionItemSource.slice(sessionItemSource.indexOf("const performDelete"), sessionItemSource.indexOf("const handleDeleteClick"));
  assert.doesNotMatch(performDelete, /confirmSessionLifecycleScope|window\.confirm/);
  assert.match(performDelete, /fetch\(`\/api\/sessions\/\$\{encodeURIComponent\(session\.id\)\}`, \{ method: "DELETE" \}\)/);
});

test("archive and restore submit directly without a lifecycle confirmation", async () => {
  const expression = sourceCallback("  const handleArchiveClick = useCallback", "  const handleContextMenu = useCallback");
  for (const [archived, ok] of [[false, true], [true, true], [false, false]]) {
    const requests = [], busy = [], errors = [], completed = [], events = [];
    let confirmations = 0;
    const callback = compileSourceExpression(expression, {
      session: { id: "session/id", archived }, archiving: false, isRunning: false, lifecycleManagedByParent: false, Error,
      setArchiveError: (value) => errors.push(value), setArchiving: (value) => busy.push(value),
      confirmSessionLifecycleScope: async () => { confirmations += 1; return false; },
      fetch: async (url, init) => { requests.push({ url, method: init.method, body: JSON.parse(init.body) }); return { ok }; },
      assertSessionMutationOk: async (response) => { if (!response.ok) throw new Error("rejected"); },
      clearSessionActivityCache: () => {}, onArchived: (id) => completed.push(id),
      window: { dispatchEvent: (event) => events.push(event.type) }, Event: class { constructor(type) { this.type = type; } },
    });
    let stopped = false;
    await callback({ stopPropagation: () => { stopped = true; } });
    assert.equal(stopped, true);
    assert.equal(confirmations, 0);
    assert.deepEqual(requests, [{ url: "/api/sessions/session%2Fid/archive", method: "POST", body: { archived: !archived } }]);
    assert.deepEqual(busy, [true, false]);
    assert.deepEqual(completed, ok ? ["session/id"] : []);
    assert.deepEqual(events, ok ? ["pi-archive-intents-changed"] : []);
    assert.deepEqual(errors, ok ? [null] : [null, "rejected"]);
  }
});

test("deleting a search result invalidates the active chat and checks the response", () => {
  const searchResultSource = source.slice(source.indexOf("function SearchResultItem("));
  assert.match(source, /<SearchResultItem[\s\S]*?onSessionDeleted=\{handleSessionDeleted\}/);
  assert.match(sessionItemSource, /const response = await fetch\([\s\S]*?assertSessionMutationOk\(response\)/);
  assert.match(searchResultSource, /await assertSessionMutationOk\(res\);[\s\S]*?onSessionDeleted\?\.\(hit\.id\)/);
});


test("Explorer visibility remains caller-controlled across reader transitions", () => {
  assert.ok(source.includes("controlledExplorerOpen?: boolean"));
  assert.ok(source.includes("const explorerOpen = controlledExplorerOpen ?? internalExplorerOpen;"));
  assert.ok(source.includes("onExplorerOpenChange?."));
  assert.doesNotMatch(source, /previousReaderModeRef/);
  assert.doesNotMatch(source, /if \(!previousReaderModeRef\.current && readerModeTransition\) setExplorerOpen\(true\);/);
  assert.doesNotMatch(source, /setExplorerOpen\(false\)/);
});

test("does not rehydrate controlled Explorer state on sidebar remount", () => {
  const start = source.indexOf("// Browser storage is unavailable during server rendering.");
  const end = source.indexOf("useEffect(() => watchUnreadSessionIds", start);
  assert.ok(start >= 0 && end > start);
  assert.match(source.slice(start, end), /if \(controlledExplorerOpen !== undefined\) return;/);
});


test("sidebar coalesces passive requests without swallowing forced freshness", () => {
  for (const [name, route] of [
    ["loadSessionActivityTimes", "/api/session-runs?scope=local"],
    ["loadSessions", "/api/sessions"],
  ]) {
    const block = source.slice(source.indexOf(`const ${name} = useCallback`), source.indexOf("  }, [", source.indexOf(`const ${name} = useCallback`)));
    assert.ok(block.includes("if (previous?.view === showArchived && !force) return previous.promise;"));
    assert.ok(block.includes("if (previous?.view === showArchived) await previous.promise;"));
    assert.ok(block.includes("currentArchiveViewRef.current !== showArchived"));
    assert.ok(block.includes(route));
  }
  assert.match(source, /const requestId = \+\+sessionLoadRequestRef\.current/);
  assert.match(source, /const requestId = \+\+activityLoadRequestRef\.current/);
  assert.match(source, /void loadSessionActivityTimes\(force\)/);
});

test("keeps session and search empty states behind their loading states", () => {
  assert.match(
    source,
    /loadSessions\(isFirst \|\| viewChanged, !isFirst && !viewChanged, isFirst && !showArchived\)/,
  );
  assert.match(
    source,
    /!loading && !error && searchQuery\.trim\(\)\.length > 0 && !searchLoading && searchResults && visibleSearchResults\.length === 0/,
  );
});

test("sidebar refreshes pending archive intents via SSE and archive notifications", () => {
  assert.match(source, /openReaderEventSource\(\["activity", "activity_meta"\]\)/);
  assert.match(source, /parsed\.kind === "session"/);
  assert.match(source, /dispatchEvent\(new Event\("pi-archive-intents-changed"\)\)/);
});
