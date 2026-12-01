import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./SessionActivityPanel.tsx", import.meta.url), "utf8");

test("expanded activity recap gives task tree a circular task-flow heading", () => {
  assert.match(source, /data-session-task-flow/);
  assert.match(source, /sessionActivity\.taskFlow/);
  assert.match(source, /recapDisplay\.taskFlow\.length > 0 \? \(\s*<div data-session-task-flow>/);
  assert.match(source, /borderRadius: "50%"/);
});

test("activity filter triggers use the same readable font size in panel and sidebar", () => {
  assert.match(source, /const selectStyle: React\.CSSProperties = \{[\s\S]*fontSize: 11/);
  assert.match(source, /const sidebarSelectStyle: React\.CSSProperties = \{[\s\S]*fontSize: 11/);
  assert.equal((source.match(/optionFontSize=\{11\}/g) ?? []).length, 2);
});

test("activity panel keeps initial cache and only refreshes replayed SSE frames during a request", () => {
  assert.match(source, /const prevRefreshKeyRef = useRef\(refreshKey\);\s*[\s\S]*?if \(prevRefreshKeyRef\.current === refreshKey\) return;\s*\n\s*prevRefreshKeyRef\.current = refreshKey;/);
  assert.match(source, /const isSnapshotOrReplay = parsed\.snapshot === true \|\| parsed\.replay === true;\s*\n\s*if \(!isSnapshotOrReplay \|\| refreshInFlightRef\.current !== null\) scheduleRefresh\(device\);/);
});
