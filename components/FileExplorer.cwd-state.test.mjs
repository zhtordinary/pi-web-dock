import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("./FileExplorer.tsx", import.meta.url), "utf8");

test("file tree clears stale roots and reloads when cwd or peer changes", () => {
  assert.match(source, /const prevWorkspaceRef = useRef<\{ cwd: string; peer\?: string \} \| null>\(null\);/);
  assert.match(source, /const workspaceChanged = prevWorkspaceRef\.current === null \|\| prevWorkspaceRef\.current\.cwd !== cwd \|\| prevWorkspaceRef\.current\.peer !== remotePeer;/);
  assert.match(source, /prevWorkspaceRef\.current = \{ cwd, peer: remotePeer \};/);
  assert.match(source, /if \(workspaceChanged\) \{[\s\S]*?setRoots\(\[\]\);[\s\S]*?setLoading\(true\);/);
  assert.match(source, /const requestPeer = remotePeer;[\s\S]*?fetchEntries\(cwd, filter, requestPeer\)/);
  assert.match(source, /clearNavigationState\(\);[\s\S]*?\}, \[clearNavigationState, cwd, remotePeer, filter, filterProjectKey, filterReady, filterScope, refreshKey, treeRefreshKey\]\);/);
});


test("uses a visible blue treatment for the located current file", () => {
  assert.match(source, /data-file-tree-located=\{located \? "true" : undefined\}/);
  const row = source.slice(source.indexOf("ref={rowRef}"), source.indexOf("{node.isDir && !confirmingDelete"));
  const background = row.match(/background: ([^\n]+),/)?.[1];
  const boxShadow = row.match(/boxShadow: ([^\n]+),/)?.[1];
  assert.ok(background && boxShadow);
  const current = { confirmingDelete: null, located: true, hovered: false };
  assert.equal(vm.runInNewContext(background, current), "rgba(37,99,235,0.16)");
  assert.match(vm.runInNewContext(boxShadow, current), /#3b82f6/);
  assert.equal(vm.runInNewContext(background, { ...current, confirmingDelete: {} }), "rgba(239,68,68,0.08)");
});

test("filter settings panel supports toggling, closing on Escape, and saves custom names", () => {
  assert.match(source, /toggleFilterSettings: \(\) => void;/);
  assert.match(source, /closeFilterSettings: \(\) => void;/);
  assert.match(source, /onFilterSettingsOpenChange\?: \(open: boolean\) => void;/);
  assert.match(source, /const toggleFilterSettings = useCallback/);
  assert.match(source, /const closeFilterSettings = useCallback/);
  assert.match(source, /if \(settingsOpenRef\.current\) \{\s*closeFilterSettings\(\);\s*\} else \{\s*openFilterSettings\(\);\s*\}/);
  assert.match(source, /event\.key === "Escape"[\s\S]*?closeFilterSettings\(\)/);
});

test("filter settings panel uses a text save-and-close header, inline git-ignored hint, and unified left-aligned footer buttons", () => {
  const panelStart = source.indexOf("{settingsOpen && (");
  const panelEnd = source.indexOf("{!changesCollapsed && (", panelStart);
  assert.ok(panelStart >= 0 && panelEnd > panelStart);
  const panel = source.slice(panelStart, panelEnd);
  assert.match(panel, /<button[\s\S]*?display: "inline-flex", alignItems: "center", justifyContent: "center", height: 28, padding: "0 8px", borderRadius: 6, border: "1px solid var\(--border\)", background: "var\(--bg\)", color: "var\(--text-muted\)", cursor: "pointer", fontSize: 12[\s\S]*?t\("settings\.saveAndClose"\)/);
  assert.doesNotMatch(panel, /<DismissButton onClick=\{closeFilterSettings\}/);
  const hintIndex = panel.indexOf('t("explorerFilter.gitIgnoredHint")');
  const customNamesIndex = panel.indexOf('t("explorerFilter.customNames")');
  const restoreIndex = panel.indexOf('t("explorerFilter.restoreDefaults")');
  assert.ok(hintIndex > 0 && customNamesIndex > hintIndex && restoreIndex > customNamesIndex);
  assert.match(panel, /justifyContent: "flex-start", gap: 8/);
  assert.equal((panel.match(/height: 28, padding: "0 14px"/g) ?? []).length, 2);
  assert.equal((panel.match(/fontSize: 12, fontWeight: 600/g) ?? []).length, 2);
  assert.match(panel, /border: "1px solid color-mix\(in srgb, var\(--text-muted\) 35%, transparent\)"/);
  assert.match(panel, /t\("explorerFilter\.done"\)/);
});
