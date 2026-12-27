import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

const panelPath = fileURLToPath(new URL("./SessionActivityPanel.tsx", import.meta.url));
const source = readFileSync(panelPath, "utf8");
const panel = source.slice(source.indexOf("export function SessionActivityPanel"), source.indexOf("export function SessionActivitySidebar"));
const row = source.slice(source.indexOf("function SessionActivityRow"), source.indexOf("function SessionActivitySidebarRow"));
const globalsCss = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");

test("activity panel header keeps sidebar filter order", () => {
  const device = panel.indexOf('activityScope !== "local"');
  const archive = panel.indexOf('ariaLabel={t("sessionActivity.archiveView")}', device);
  const newProject = panel.indexOf("<NewProjectButton onRefresh={activity.refresh}", archive);
  assert.ok(device >= 0 && device < archive && archive < newProject);
});

test("archived view removes only collection scope while preserving shared filters", () => {
  assert.match(source, /export function resolveActivityScopeForArchiveView\(activityScope: ActivityScope, archiveView: ArchiveView\)/);
  assert.match(source, /return archiveView === "archived" && activityScope !== "local" \? "all" : activityScope/);
  assert.match(panel, /const classificationScope = resolveActivityScope[\s\S]*?const activityScope = resolveActivityScopeForArchiveView\(classificationScope, state\.archiveView\)/);
  assert.match(source.slice(source.indexOf("export function SessionActivitySidebar")), /const activityScope = resolveActivityScopeForArchiveView\(classificationScope, filters\.archiveView\)/);
});

test("hide-empty-project toggle shares the search row and search expands on focus", () => {
  assert.match(source, /hideEmptyProjects: boolean/);
  assert.match(source, /function SessionActivityHideEmptyProjectsToggle/);
  assert.match(source, /fullLabel: string/);
  assert.match(source, /shortLabel: string/);
  assert.match(source, /className="session-hide-empty-projects-label-full"/);
  assert.match(source, /className="session-hide-empty-projects-label-short"/);
  assert.match(source, /aria-pressed=\{checked\}/);
  assert.match(source, /className="session-hide-empty-toggle-mark"/);
  assert.match(source, /fontSize: 11/);
  assert.equal((source.match(/toggleOption=\{\{/g) ?? []).length, 0);
  assert.match(globalsCss, /\.session-activity-sidebar,\s*\.session-activity-panel \{\s*container-type: inline-size;/);
  assert.match(globalsCss, /\.session-hide-empty-toggle \{\s*container-type: inline-size;\s*container-name: session-hide-empty-toggle;/);
  assert.match(globalsCss, /@container session-hide-empty-toggle \(max-width: 99px\)/);
  assert.match(globalsCss, /@container \(max-width: 259px\)[\s\S]*?grid-template-columns: minmax\(0, 1fr\) !important/);
  assert.equal((source.match(/data-session-search-layout/g) ?? []).length, 2);
  assert.equal((source.match(/data-session-search-expanded=\{searchExpanded \? "true" : "false"\}/g) ?? []).length, 2);
  assert.match(source, /const searchExpanded = searchFocused \|\| searchQuery\.trim\(\)\.length > 0/);
  assert.equal((source.match(/onFocus=\{\(\) => setSearchFocused\(true\)\}/g) ?? []).length, 2);
  assert.equal((source.match(/onBlur=\{\(\) => setSearchFocused\(false\)\}/g) ?? []).length, 2);
  const panelSearch = panel.slice(panel.indexOf("data-session-search-layout"), panel.indexOf("data-session-search-layout") + 900);
  assert.match(panelSearch, /SessionActivityHideEmptyProjectsToggle checked=\{state\.hideEmptyProjects\}/);
  const sidebar = source.slice(source.indexOf("export function SessionActivitySidebar"));
  const sidebarSearch = sidebar.slice(sidebar.indexOf("data-session-search-layout"), sidebar.indexOf("data-session-search-layout") + 900);
  assert.match(sidebarSearch, /SessionActivityHideEmptyProjectsToggle checked=\{filters\.hideEmptyProjects\}/);
  assert.match(source, /filters\.hideEmptyProjects && isProjectGroup/);
  assert.match(source, /sorted\.filter\(\(\[, items\]\) => items\.length > 0\)/);
});

test("expanded recap renders body without repeating title", () => {
  assert.match(row, /const recapDisplay = sessionRecapDisplay\(item\.lastRecap\)/);
  assert.match(row, /recapDisplay\.body \|\| t\("sessionActivity\.noRecap"\)/);
  assert.doesNotMatch(row, /item\.lastRecap\?\.title|recapDisplay\.title/);
});

test("compact filters preserve content-sized menu widths", () => {
  const filter = source.slice(source.indexOf("function FilterSelect("), source.indexOf("type ActivityProjectInfo"));
  assert.doesNotMatch(filter, /menuMinWidth=/);
  const floatingSource = readFileSync(new URL("./ReaderFloatingSelect.tsx", import.meta.url), "utf8");
  assert.match(floatingSource, /menuMinWidth = "max-content"/);
  assert.match(floatingSource, /width: "max-content"/);
});

test("floating menus use the viewport height rather than clipping a short option list", () => {
  const floatingSource = readFileSync(new URL("./ReaderFloatingSelect.tsx", import.meta.url), "utf8");
  assert.match(floatingSource, /maxHeight: "calc\(100dvh - 16px\)"/);
  assert.match(floatingSource, /overflowY: "auto"/);
});

test("activity rows share subagent visibility, model titles, and child status projection", () => {
  assert.match(source, /useSubagentVisibility/);
  assert.match(source, /filterVisibleSubagentItems/);
  assert.match(source, /sessionTitle\(item\)/);
  assert.match(source, /sessionModelLabel\(modelValue\)/);
  assert.match(source, /title=\{modelValue \?\? modelLabel\}/);
  assert.match(source, /hasSubagents=\{hasSubagentChildren\(/);
  assert.match(source, /visibleSubagentParentIds\.has\(item\.session\.id\)/);
  assert.match(source, /hasSubagentChild\(activityItems \?\? \[\], hit\.id/);
  assert.match(source, /visibleSearchResults = filterSearchResults[\s\S]*?isVisibleSubagentSession/);
});

test("keeps panel and activity-sidebar empty states behind data loading", () => {
  assert.equal(
    (source.match(/!activity\.loading && activity\.hasCurrentSnapshot && !activity\.incompleteSnapshot && activity\.groups\.length === 0/g) ?? []).length,
    2,
  );
});
