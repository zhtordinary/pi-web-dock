import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

const panelPath = fileURLToPath(new URL("./SessionActivityPanel.tsx", import.meta.url));
const source = readFileSync(panelPath, "utf8");
const panel = source.slice(source.indexOf("export function SessionActivityPanel"), source.indexOf("export function SessionActivitySidebar"));
const row = source.slice(source.indexOf("function SessionActivityRow"), source.indexOf("function SessionActivitySidebarRow"));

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

test("archive dropdown owns an independent current-filter empty-project toggle", () => {
  assert.match(source, /hideEmptyProjects: boolean/);
  assert.match(source, /toggleOption=\{\{ label: t\("sessionActivity\.hideEmptyProjects"\), checked: state\.hideEmptyProjects/);
  assert.match(source, /toggleOption=\{\{ label: t\("sessionActivity\.hideEmptyProjects"\), checked: filters\.hideEmptyProjects/);
  assert.match(source, /filters\.hideEmptyProjects && isProjectGroup/);
  assert.match(source, /sorted\.filter\(\(\[, items\]\) => items\.length > 0\)/);
  const floatingSource = readFileSync(new URL("./ReaderFloatingSelect.tsx", import.meta.url), "utf8");
  assert.match(floatingSource, /kind\?: "option" \| "group" \| "toggle"/);
  assert.match(floatingSource, /if \(option\.kind === "toggle"\)/);
  assert.match(floatingSource, /data-reader-floating-toggle/);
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
