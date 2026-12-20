import assert from "node:assert/strict";
import test from "node:test";

import { clearFileTabAnchor, getFileTabId, MAX_KEPT_FILE_TABS, openFileTab, replaceFileTab, saveFileViewerState, updateKeptFileTabIds } from "./file-tab-state.ts";

const tabA = {
  id: "file:/repo/a.ts",
  label: "a.ts",
  filePath: "/repo/a.ts",
  viewerRevision: 0,
  viewerState: {
    displayMode: "source",
    wrapLines: true,
    scrollTop: 240,
    scrollLeft: 16,
  },
};

const tabB = {
  id: "file:/repo/b.ts",
  label: "b.ts",
  filePath: "/repo/b.ts",
  viewerRevision: 0,
};

const openA = {
  fileName: "a.ts",
  filePath: "/repo/a.ts",
  tabId: "file:/repo/a.ts",
};

test("saving viewer state updates only the matching revision", () => {
  const tabs = [tabA, tabB];
  const nextState = { ...tabA.viewerState, scrollTop: 480 };
  const saved = saveFileViewerState(tabs, tabA.id, 0, nextState);

  assert.notStrictEqual(saved, tabs);
  assert.deepEqual(saved[0].viewerState, nextState);
  assert.strictEqual(saved[1], tabB);

  const stale = saveFileViewerState(saved, tabA.id, 9, tabA.viewerState);
  assert.strictEqual(stale, saved);
});

test("keyboard replacement reuses the active tab and resets the viewer identity", () => {
  const replacement = replaceFileTab([tabA], tabA.id, {
    ...openA,
    fileName: "b.ts",
    filePath: "/repo/b.ts",
    tabId: tabB.id,
  });

  assert.equal(replacement.activeTabId, tabB.id);
  assert.equal(replacement.tabs.length, 1);
  assert.equal(replacement.tabs[0].id, tabB.id);
  assert.equal(replacement.tabs[0].filePath, "/repo/b.ts");
  assert.equal(replacement.tabs[0].viewerState, undefined);
});

test("keyboard replacement selects an already-open target without creating a tab", () => {
  const replacement = replaceFileTab([tabA, tabB], tabA.id, {
    ...openA,
    fileName: "b.ts",
    filePath: "/repo/b.ts",
    tabId: tabB.id,
  });

  assert.deepEqual(replacement.tabs, [tabA, tabB]);
  assert.equal(replacement.activeTabId, tabB.id);
});

test("saving viewer state preserves an unsaved draft", () => {
  const draft = { content: "draft", version: "version-1" };
  const saved = saveFileViewerState([tabA, tabB], tabA.id, 0, { ...tabA.viewerState, editDraft: draft });
  assert.deepEqual(saved[0].viewerState.editDraft, draft);
});

test("opening an existing tab normally preserves its state and revision", () => {
  const tabs = [tabA, tabB];
  assert.strictEqual(openFileTab(tabs, openA), tabs);
});

test("same path on different peers gets different tab identities", () => {
  assert.notEqual(
    getFileTabId("/repo/a.ts"),
    getFileTabId("/repo/a.ts", "debian"),
  );
});

test("changing the source session remounts the viewer without losing its state", () => {
  const [next] = openFileTab([tabA], { ...openA, sourceSessionId: "session-2" });
  assert.equal(next.sourceSessionId, "session-2");
  assert.equal(next.viewerRevision, 1);
  assert.strictEqual(next.viewerState, tabA.viewerState);
});

test("opening from the same source session preserves the viewer revision", () => {
  const tab = { ...tabA, sourceSessionId: "session-1" };
  const tabs = [tab];
  assert.strictEqual(
    openFileTab(tabs, { ...openA, sourceSessionId: "session-1" }),
    tabs,
  );
});

test("changing source while forcing diff increments the revision once", () => {
  const [next] = openFileTab([tabA], {
    ...openA,
    sourceSessionId: "session-2",
    modeHint: "diff",
  });
  assert.equal(next.sourceSessionId, "session-2");
  assert.equal(next.viewerRevision, 1);
  assert.equal(next.viewerState.displayMode, "diff");
});

test("every explicit diff activation resets the mode and increments the revision", () => {
  const first = openFileTab([tabA, tabB], { ...openA, modeHint: "diff" });
  assert.equal(first[0].viewerRevision, 1);
  assert.deepEqual(first[0].viewerState, {
    displayMode: "diff",
    wrapLines: true,
    scrollTop: 0,
    scrollLeft: 0,
  });

  const returnedToSource = saveFileViewerState(first, tabA.id, 1, tabA.viewerState);
  const second = openFileTab(returnedToSource, { ...openA, modeHint: "diff" });
  assert.equal(second[0].viewerRevision, 2);
  assert.equal(second[0].viewerState.displayMode, "diff");
});

test("a remounted viewer ignores the previous revision's late cleanup", () => {
  const reopened = openFileTab([tabA], { ...openA, modeHint: "diff" });
  const stale = saveFileViewerState(reopened, tabA.id, 0, tabA.viewerState);
  assert.strictEqual(stale, reopened);
  assert.equal(stale[0].viewerState.displayMode, "diff");
});

test("a Markdown fragment selects preview and remounts an existing tab", () => {
  const [first] = openFileTab([tabA], { ...openA, anchor: "#target-heading" });
  assert.equal(first.anchor, "#target-heading");
  assert.equal(first.viewerRevision, 1);
  assert.equal(first.viewerState.displayMode, "preview");
  assert.equal(first.viewerState.scrollTop, 0);
  assert.equal(first.viewerState.wrapLines, true);
  const [second] = openFileTab([first], { ...openA, anchor: "#target-heading" });
  assert.equal(second.viewerRevision, 2, "the same link can jump again after scrolling");
});

test("a new tab retains its requested Markdown fragment", () => {
  const [next] = openFileTab([], { ...openA, anchor: "#target-heading" });
  assert.equal(next.anchor, "#target-heading");
  assert.equal(next.initialDisplayMode, "preview");
});

test("only the current revision consumes an applied Markdown fragment", () => {
  const [opened] = openFileTab([tabA], { ...openA, anchor: "#target-heading" });
  const saved = saveFileViewerState([opened], tabA.id, 1, opened.viewerState);
  assert.equal(saved[0].anchor, "#target-heading", "saving before rendering must not consume the fragment");
  assert.strictEqual(clearFileTabAnchor(saved, tabA.id, 0), saved);
  const cleared = clearFileTabAnchor(saved, tabA.id, 1);
  assert.equal(cleared[0].anchor, undefined);
  assert.equal(cleared[0].viewerState.displayMode, "preview");
});

test("a PDF page link remounts the viewer so the document jumps", () => {
  const [next] = openFileTab([tabA], { ...openA, page: 12 });
  assert.equal(next.page, 12);
  assert.equal(next.viewerRevision, 1);
  assert.strictEqual(next.viewerState, tabA.viewerState);
});

test("reopening the same PDF page keeps the viewer mounted", () => {
  const tabs = [{ ...tabA, page: 12 }];
  assert.strictEqual(openFileTab(tabs, { ...openA, page: 12 }), tabs);
});

test("opening another page of the same PDF increments the revision", () => {
  const [next] = openFileTab([{ ...tabA, page: 12 }], { ...openA, page: 13 });
  assert.equal(next.page, 13);
  assert.equal(next.viewerRevision, 1);
});

test("opening a PDF without a page fragment clears a previous jump", () => {
  const [next] = openFileTab([{ ...tabA, page: 12 }], openA);
  assert.equal(next.page, undefined);
  assert.equal(next.viewerRevision, 1);
});

test("changing a tab project root remounts without changing its device identity", () => {
  const tab = { ...tabA, remotePeer: "device-a", cwd: "/repo/worktree-a", projectRoot: "/repo" };
  const [next] = openFileTab([tab], {
    ...openA,
    remotePeer: "device-a",
    cwd: "/repo/worktree-a",
    projectRoot: "/repo-b",
  });
  assert.equal(next.remotePeer, "device-a");
  assert.equal(next.cwd, "/repo/worktree-a");
  assert.equal(next.projectRoot, "/repo-b");
  assert.equal(next.viewerRevision, 1);
});

test("updateKeptFileTabIds keeps the active tab plus the two most recent tabs", () => {
  assert.equal(MAX_KEPT_FILE_TABS, 3);
  const tabs = [tabA, tabB,
    { id: "file:/repo/c.ts", filePath: "/repo/c.ts" },
    { id: "file:/repo/d.ts", filePath: "/repo/d.ts" }];
  let kept = updateKeptFileTabIds([], [tabs[0]], tabs[0].id);
  assert.deepEqual(kept, [tabs[0].id]);
  kept = updateKeptFileTabIds(kept, tabs.slice(0, 2), tabs[1].id);
  assert.deepEqual(kept, [tabs[1].id, tabs[0].id]);
  kept = updateKeptFileTabIds(kept, tabs.slice(0, 3), tabs[2].id);
  assert.deepEqual(kept, [tabs[2].id, tabs[1].id, tabs[0].id]);
  kept = updateKeptFileTabIds(kept, tabs, tabs[0].id);
  assert.deepEqual(kept, [tabs[0].id, tabs[2].id, tabs[1].id]);
  kept = updateKeptFileTabIds(kept, tabs, tabs[3].id);
  assert.deepEqual(kept, [tabs[3].id, tabs[0].id, tabs[2].id]);
  assert.strictEqual(updateKeptFileTabIds(kept, tabs, "terminal:1"), kept);
  assert.deepEqual(updateKeptFileTabIds(kept, tabs.slice(1), tabs[3].id), [tabs[3].id, tabs[2].id]);
});
