import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import vm from "node:vm";
import { createJiti } from "jiti";

const source = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { TranscriptReader } = await jiti.import("../lib/transcript-reader.ts");
const { escapeSearchRegex, parseSessionSearchTerms } = await jiti.import("../lib/session-search-text.ts");

const match = { entryId: "target", messageIndex: 4, blockIndex: 0, offset: 10, matchIndex: 3, before: "", match: "needle", after: "" };

function searchHarness(changeQuery = false) {
  const calls = [], active = [], pendingScrolls = [], scrolled = [];
  const scope = { sessionId: "s", peer: null, leafId: "leaf" };
  const ctx = {
    useCallback: (fn) => fn,
    sessionSearchQuery: "needle",
    sessionSearchQueryRef: { current: "needle" },
    sessionSearchMatchIndex: -1,
    activeSearchMatch: null,
    historyScopeReady: true,
    historyLoading: false,
    pendingAutoJumpQueryRef: { current: null },
    pendingScrollMatchRef: { current: null },
    searchNavGenerationRef: { current: 0 },
    mountedSearchMatchesRef: { current: [] },
    mountedSearchKeyRef: { current: "" },
    setFollow() {},
    setSessionSearchMatchIndex: (value) => { ctx.sessionSearchMatchIndex = value; },
    setActiveSearchMatch: (value) => {
      ctx.activeSearchMatch = value;
      active.push(value);
      if (value) pendingScrolls.push(ctx.pendingScrollMatchRef.current);
    },
    setActiveSearchRanges: (value) => {
      ctx.activeRanges = typeof value === "function" ? value(ctx.activeRanges ?? []) : value;
    },
    scrollContainerRef: { current: null },
    scrollSessionSearchMatch: (target) => { scrolled.push(target); },
    entryIds: ["target"],
    session: { id: "s" },
    sessionSearchHighlightVersion: 0,
  };
  const reader = new TranscriptReader(scope);
  reader.goToEntry = async (entryId) => {
    calls.push({ kind: "window", entryId });
    if (changeQuery) ctx.sessionSearchQueryRef.current = "different";
  };
  reader.loadContent = async () => {
    assert.fail("direct jump must not request sliced visible content excerpts");
  };
  ctx.reader = reader;
  ctx.history = { search: { current: { query: "needle", matches: [match], before: null, after: null } } };
  vm.createContext(ctx);
  const start = source.indexOf("  const navigateSessionSearch = useCallback");
  const end = source.indexOf("\n\n  useLayoutEffect(() => {\n    if (!activeSearchMatch)", start);
  assert.ok(start >= 0 && end > start);
  vm.runInContext(stripTypeScriptTypes(source.slice(start, end) + "\nglobalThis.navigate = navigateSessionSearch;"), ctx);
  return { ctx, calls, active, pendingScrolls, scrolled };
}

test("search navigation jumps directly to the entry without fetching sliced visible content excerpts", async () => {
  const h = searchHarness();
  await h.ctx.navigate(1);
  assert.deepEqual(h.calls, [{ kind: "window", entryId: "target" }]);
  assert.equal(h.active.length, 1);
  assert.equal(h.active[0].entryId, "target");
  assert.equal(h.pendingScrolls[0], match);
});

test("a changed query cannot publish a stale search-match focus", async () => {
  const h = searchHarness(true);
  await h.ctx.navigate(1);
  assert.equal(h.active.length, 0);
});

function installHighlightEffect(h, inlineText = null, { rowEntryId = "target", query = "needle" } = {}) {
  const { ctx } = h;
  ctx.sessionSearchQuery = query;
  ctx.sessionSearchQueryRef.current = query;
  const row = {
    getAttribute: (name) => name === "data-entry-id" ? rowEntryId : null,
    dataset: { entryId: rowEntryId },
  };
  const parent = {
    tagName: "P",
    closest: (selector) => selector === "[data-chat-message-row][data-entry-id]" ? row : null,
    replaceChild() { assert.fail("React text must not be replaced"); },
  };
  const textNode = {
    textContent: inlineText,
    parentElement: parent,
    ownerDocument: {
      createRange: () => ({
        start: 0, end: 0, node: null,
        setStart(node, start) { this.node = node; this.start = start; },
        setEnd(_node, end) { this.end = end; },
      }),
    },
  };
  Object.assign(ctx, {
    useEffect: (fn) => { ctx.highlightEffect = fn; },
    useLayoutEffect: (fn) => { ctx.activeLayoutEffect = fn; },
    searchEffectRunRef: { current: 0 },
    messageContentRef: { current: null },
    background: false,
    highlightTerm: null,
    sessionSearchSessionTotal: 6,
    sessionSearchSessionTotalZero: false,
    messages: [{ role: "user", content: inlineText ?? "bounded preview", id: rowEntryId }],
    entryIds: [rowEntryId],
    parseSessionSearchTerms,
    escapeSearchRegex,
    setSessionSearchMountedMatchCount: (value) => { ctx.mountedCount = value; },
    setSessionSearchRanges: (value) => { ctx.highlightRanges = typeof value === "function" ? value(ctx.highlightRanges ?? []) : value; },
    setSessionSearchHighlightVersion: (fn) => { ctx.sessionSearchHighlightVersion = fn(ctx.sessionSearchHighlightVersion); },
    setTimeout: () => 1,
    clearTimeout() {},
    NodeFilter: { SHOW_TEXT: 4 },
    document: {
      createTreeWalker: () => {
        let seen = false;
        return {
          currentNode: textNode,
          nextNode: () => { if (seen || inlineText === null) return false; seen = true; return true; },
        };
      },
    },
  });
  ctx.scrollContainerRef.current = {
    querySelectorAll: (selector) => {
      if (selector === "[data-session-searchable='true']") return inlineText === null ? [] : [parent];
      if (selector === "[data-chat-message-row][data-entry-id]") return [row];
      return [];
    },
  };
  const start = source.indexOf("  const sessionSearchSessionTotalZero =");
  const end = source.indexOf("\n  const navigateSessionSearch =", start);
  assert.ok(start >= 0 && end > start);
  vm.runInContext(stripTypeScriptTypes(source.slice(start, end)), ctx);
  const layoutStart = source.indexOf("  useLayoutEffect(() => {\n    if (!activeSearchMatch)");
  const layoutEnd = source.indexOf("\n\n  // Publish every visible metric", layoutStart);
  assert.ok(layoutStart >= 0 && layoutEnd > layoutStart);
  vm.runInContext(stripTypeScriptTypes(source.slice(layoutStart, layoutEnd)), ctx);
  let cleanup;
  return () => {
    cleanup?.();
    cleanup = ctx.highlightEffect();
    ctx.activeLayoutEffect();
  };
}

for (const inlineText of [null, "one inline needle"]) {
  test(`server search cursor survives DOM highlighting with ${inlineText === null ? "only deferred hits" : "fewer mounted hits"}`, async () => {
    const h = searchHarness();
    const hits = Array.from({ length: 6 }, (_, index) => ({ ...match, offset: 10000 + index * 100, matchIndex: index }));
    const pages = [0, 3].map((offset) => ({ query: "needle", total: 6, offset,
      matches: hits.slice(offset, offset + 3), before: offset ? "before" : null, after: offset ? null : "after" }));
    h.ctx.history.search.current = pages[0];
    h.ctx.reader.nextSearchPage = async () => (h.ctx.history.search.current = pages[1]);
    h.ctx.reader.previousSearchPage = async () => (h.ctx.history.search.current = pages[0]);
    const highlight = installHighlightEffect(h, inlineText);
    highlight();
    for (let index = 0; index < 5; index += 1) {
      await h.ctx.navigate(1);
      h.ctx.messages = [{ ...h.ctx.messages[0], id: `window-${index}` }];
      highlight();
      assert.equal(h.ctx.sessionSearchMatchIndex, index % 3);
    }
    assert.equal(h.calls.filter((call) => call.kind === "window").length, 5);
    await h.ctx.navigate(-1);
    highlight();
    await h.ctx.navigate(-1);
    highlight();
    assert.equal(h.ctx.history.search.current.offset, 0);
    assert.equal(h.ctx.sessionSearchMatchIndex, 2);
    assert.equal(h.ctx.mountedCount, inlineText === null ? 0 : 1);
    assert.equal(h.ctx.highlightRanges.length, inlineText === null ? 0 : 1);
  });
}

test("active search match highlights the closest mounted range in green and scrolls directly to it", async () => {
  const h = searchHarness();
  const hits = [
    { entryId: "target", messageIndex: 2, blockIndex: 0, offset: 6, matchIndex: 0, before: "", match: "needle", after: "" },
    { entryId: "target", messageIndex: 2, blockIndex: 0, offset: 17, matchIndex: 1, before: "", match: "needle", after: "" },
  ];
  h.ctx.history.search.current = { query: "needle", total: 2, offset: 0, matches: hits, before: null, after: null };
  const runHighlightAndLayout = installHighlightEffect(h, "first needle and needle end");
  runHighlightAndLayout();
  await h.ctx.navigate(1);
  h.ctx.activeLayoutEffect();
  assert.equal(h.ctx.activeRanges.length, 1);
  assert.equal(h.ctx.activeRanges[0].start, 6);
  assert.equal(h.scrolled.length, 1);
  assert.equal(h.scrolled[0].start, 6);

  await h.ctx.navigate(1);
  h.ctx.activeLayoutEffect();
  assert.equal(h.ctx.activeRanges.length, 1);
  assert.equal(h.ctx.activeRanges[0].start, 17);
  assert.equal(h.scrolled.length, 2);
  assert.equal(h.scrolled[1].start, 17);
});

test("multi-term search highlights all matched terms inside the transcript", () => {
  const h = searchHarness();
  const runHighlightAndLayout = installHighlightEffect(h, "alpha middle beta", { query: "alpha beta" });
  runHighlightAndLayout();
  assert.equal(h.ctx.mountedCount, 2);
  assert.deepEqual(Array.from(h.ctx.highlightRanges, (range) => [range.start, range.end]), [[0, 5], [13, 17]]);
});

test("opening with highlightTerm auto-jumps immediately to match 0 while manual Cmd+F waits for Next", async () => {
  const h = searchHarness();
  const hits = Array.from({ length: 3 }, (_, index) => ({ ...match, entryId: `window-${index}`, offset: 10000 + index * 100, matchIndex: index }));
  const page = { query: "needle", total: 3, offset: 0, matches: hits, before: null, after: null };
  h.ctx.history.search.current = null;
  h.ctx.reader.searchHistory = async () => { h.ctx.history.search.current = page; return page; };
  const initial = source.match(/const \[sessionSearchMatchIndex, setSessionSearchMatchIndex\] = useState\((-?\d+)\)/);
  assert.ok(initial);
  h.ctx.sessionSearchMatchIndex = Number(initial[1]);
  Object.assign(h.ctx, {
    sessionSearchOpen: true,
    useEffect: (fn) => { h.ctx.searchEffect = fn; },
    setSessionSearchSessionTotal: (value) => { h.ctx.total = value; },
    setTimeout: (callback) => { callback(); return 1; },
    clearTimeout() {},
  });
  const jumpStart = source.indexOf("  const jumpToSearchMatch = useCallback");
  const jumpEnd = source.indexOf("\n\n  // Search is produced by the same branch projection", jumpStart);
  assert.ok(jumpStart >= 0 && jumpEnd > jumpStart);
  vm.runInContext(stripTypeScriptTypes(source.slice(jumpStart, jumpEnd)), h.ctx);
  const start = source.indexOf("  // Search is produced by the same branch projection");
  const end = source.indexOf("  const sessionSearchSessionTotalZero =", start);
  assert.ok(start >= 0 && end > start);
  vm.runInContext(stripTypeScriptTypes(source.slice(start, end)), h.ctx);

  // Manual search (pendingAutoJumpQueryRef = null) keeps cursor at -1 until first Next.
  h.ctx.searchEffect();
  await Promise.resolve();
  assert.equal(h.ctx.sessionSearchMatchIndex, -1);
  assert.equal(h.calls.length, 0);
  await h.ctx.navigate(1);
  assert.equal(h.calls.find((call) => call.kind === "window").entryId, "window-0");

  // Search-result open (pendingAutoJumpQueryRef = "needle") immediately locates match 0.
  h.calls.length = 0;
  h.ctx.sessionSearchMatchIndex = -1;
  h.ctx.pendingAutoJumpQueryRef.current = "needle";
  h.ctx.searchEffect();
  await new Promise(setImmediate);
  assert.equal(h.ctx.sessionSearchMatchIndex, 0);
  assert.equal(h.calls[0].entryId, "window-0");
});
