import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const route = await readFile(new URL("./route.ts", import.meta.url), "utf8");

test("explicit session lookup avoids active and archived list scans", () => {
  const start = route.indexOf("if (requestedSessionId)");
  const end = route.indexOf("if (archivedOnly)", start);
  assert.ok(start >= 0 && end > start);
  const direct = route.slice(start, end);
  assert.match(direct, /readSessionInfoReadOnly\(requestedSessionId\)/);
  assert.doesNotMatch(direct, /listAllSessions|listArchivedSessions|session-runs/);
});

test("session list keeps the unscoped contract and supports project-scoped listings", () => {
  assert.match(route, /const projectRoot = searchParams\.get\("projectRoot"\)/);
  assert.match(route, /listProjectSessions\(root, getRpcSessionInfos\(\)\)/);
  assert.match(route, /isAbsolute\(root\)/);
  assert.match(route, /listAllSessions\(\{ force \}\)/);
  assert.match(route, /if \(archivedOnly\)/);
  assert.ok(route.indexOf("if (archivedOnly)") < route.indexOf("if (projectRoot !== null)"));
});
