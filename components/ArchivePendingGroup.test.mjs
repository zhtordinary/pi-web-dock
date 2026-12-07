import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const source = await readFile(new URL("./ArchivePendingGroup.tsx", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const deps = {
  react: React,
  "react/jsx-runtime": jsxRuntime,
  "lucide-react": { Archive: () => null, AlertTriangle: () => null },
  "@/hooks/useI18n": { useI18n: () => ({ t: key => key }) },
  "@/lib/session-display": { sessionDisplayTitle: session => session.name || session.id },
  "@/lib/session-activity-types": {
    archiveIntentAllowedActions: (intent) => {
      if (intent.stale) return [];
      if (intent.allowedActions) return intent.allowedActions;
      if (intent.phase === "blocked") return ["retry", "cancel"];
      if (intent.phase === "waiting") return ["cancel"];
      return [];
    },
  },
};
const mod = { exports: {} };
new Function("require", "module", "exports", compiled)(name => { assert.ok(name in deps, name); return deps[name]; }, mod, mod.exports);

test("pending and blocked archives render actions from backend allowedActions without review confirmation", () => {
  const base = { operationId: "operation-a", sessionId: "session-a", deviceId: "local", revision: 1,
    createdAt: "now", updatedAt: "now", device: { id: "local", name: "Local" }, session: { id: "session-a", name: "Session A" } };
  const html = renderToStaticMarkup(React.createElement(mod.exports.ArchivePendingGroup, { localDeviceId: "local", onChanged() {}, intents: [
    { ...base, phase: "waiting", allowedActions: ["cancel"] },
    { ...base, operationId: "operation-b", sessionId: "session-b", phase: "blocked", reason: "archive_bundle_conflict", allowedActions: ["retry", "cancel"], session: null },
    { ...base, operationId: "operation-c", phase: "moving", allowedActions: [] },
    { ...base, operationId: "operation-d", phase: "waiting", allowedActions: ["cancel"], stale: true },
    { ...base, operationId: "operation-e", phase: "blocked", reason: "archive_sibling_upgrade_required", allowedActions: ["retry", "cancel"] },
    { ...base, operationId: "operation-f", sessionId: "session-f", phase: "waiting", allowedActions: ["cancel"], displayTitle: "Saved title", session: { id: "session-f", firstMessage: "(no messages)" } },
  ] }));
  assert.match(html, /archivePending\.title/);
  assert.match(html, /archivePending\.subtitle/);
  assert.match(html, /Session A/);
  assert.match(html, /Saved title/);
  assert.match(html, /session-b/);
  assert.match(html, /archivePending\.blocked/);
  assert.equal((html.match(/archivePending\.retry/g) ?? []).length, 2);
  assert.equal((html.match(/archivePending\.cancel/g) ?? []).length, 5);
  assert.doesNotMatch(html, /archivePending\.review/);
  assert.doesNotMatch(html, /archivePending\.unknown/);
  assert.match(html, /archivePending\.offline/);
  assert.match(html, /archivePending\.siblingUpgrade/);
  assert.doesNotMatch(html, /archive_bundle_conflict/);
  assert.match(html, /disabled=""/);
  assert.doesNotMatch(html, /archivePending\.completed/);
  assert.doesNotMatch(source, /body\?\.error/);
  assert.doesNotMatch(source, /unknown\|unconfirmed/);
  assert.doesNotMatch(source, /reviewConfirm/);
  assert.match(source, /dispatchEvent\(new Event\("pi-archive-intents-changed"\)\)/);
  assert.match(source, /savedTitles\.current/);
});
