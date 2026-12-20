import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./WorktreeGraphOverlay.tsx", import.meta.url), "utf8");

test("graph snapshots retain display-only associated session rows while actions wait for a fresh graph", () => {
  assert.match(source, /snapshotGraph\(previous\)/);
  assert.match(source, /disabled=\{!graphFresh\}/);
  assert.match(source, /selectedWorktree\?\.associatedSessions/);
  assert.doesNotMatch(source, /openReaderEventSource/);
  assert.doesNotMatch(source, /event\.kind !== "session"/);
  assert.doesNotMatch(source, /session-runs\\?scope=local/);
  assert.doesNotMatch(source, new RegExp(["creation", "History"].join("")));
});
