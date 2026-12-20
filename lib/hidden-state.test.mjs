import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-hidden-"));
const hiddenFile = path.join(directory, "hidden.json");
process.env.PI_WEB_HIDDEN_FILE = hiddenFile;
const hidden = await import("./hidden-state.ts");

test.after(() => fs.rmSync(directory, { recursive: true, force: true }));

test("starts empty and persists add/remove", async () => {
  globalThis.__piHiddenStateCache = undefined;
  assert.deepEqual(hidden.readHiddenState(), { sessions: [], projects: [], devices: [], visibleSessions: [] });
  hidden.setHidden("session", "s1", true);
  hidden.setHidden("project", "/proj", true);
  const projects = process.platform === "win32" ? ["/proj", path.resolve("/proj").toLowerCase()] : ["/proj"];
  assert.deepEqual(hidden.readHiddenState(), { sessions: ["s1"], projects, devices: [], visibleSessions: [] });
  hidden.setHidden("session", "s1", false);
  assert.deepEqual(hidden.readHiddenState(), { sessions: [], projects, devices: [], visibleSessions: ["s1"] });
  const persisted = JSON.parse(fs.readFileSync(hiddenFile, "utf8"));
  assert.equal(persisted.schemaVersion, 1);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(hiddenFile).mode & 0o777, 0o600);
  }
});

test("dedupes ids and ignores invalid entries on load", () => {
  globalThis.__piHiddenStateCache = undefined;
  hidden.setHidden("device", "d1", true);
  hidden.setHidden("device", "d1", true);
  fs.writeFileSync(hiddenFile, JSON.stringify({ schemaVersion: 1, sessions: ["s1", "s1", 7, ""], projects: "nope", devices: ["d1"] }));
  globalThis.__piHiddenStateCache = undefined;
  assert.deepEqual(hidden.readHiddenState(), { sessions: ["s1"], projects: [], devices: ["d1"], visibleSessions: [] });
});

test("idempotent remove and blank id are no-ops", () => {
  globalThis.__piHiddenStateCache = undefined;
  fs.rmSync(hiddenFile, { force: true });
  hidden.setHidden("session", "s1", true);
  hidden.setHidden("session", "s1", false);
  hidden.setHidden("session", "s1", false);
  hidden.setHidden("session", "  ", true);
  assert.deepEqual(hidden.readHiddenState(), { sessions: [], projects: [], devices: [], visibleSessions: ["s1"] });
});

test("moving a session out of a hidden project creates only the needed visibility exception", () => {
  globalThis.__piHiddenStateCache = undefined;
  fs.rmSync(hiddenFile, { force: true });
  hidden.setHidden("project", "p1", true);
  hidden.setHidden("session", "s1", true);
  hidden.restoreSessionForStorage("s1", "p1");
  assert.deepEqual(hidden.readHiddenState(), { sessions: [], projects: ["p1"], devices: [], visibleSessions: ["s1"] });

  hidden.restoreSessionForStorage("s2", "p2");
  assert.deepEqual(hidden.readHiddenState(), { sessions: [], projects: ["p1"], devices: [], visibleSessions: ["s1"] });
});

test("restoring a project clears every child hide and visibility exception without affecting other projects", () => {
  globalThis.__piHiddenStateCache = undefined;
  fs.rmSync(hiddenFile, { force: true });
  hidden.setHidden("project", "p1", true);
  hidden.setHidden("session", "s1", true);
  hidden.setHidden("session", "s2", false);
  hidden.setHidden("session", "s3", true);
  hidden.setHidden("session", "exception", false);
  hidden.setHidden("session", "other", true);
  const sessions = [
    { id: "s1", projectKey: "p1" },
    { id: "s2", projectKey: "p2" },
    { id: "s3", projectKey: "p1" },
    { id: "exception", projectKey: "p1" },
    { id: "other", projectKey: "p2" },
  ];
  hidden.clearProjectHidden("p1", sessions);
  assert.deepEqual(hidden.readHiddenState(), { sessions: ["other"], projects: [], devices: [], visibleSessions: ["s2"] });
  assert.equal(hidden.isHidden("d1", "s1", "p1"), false);
  assert.equal(hidden.isHidden("d1", "s3", "p1"), false);
  assert.equal(hidden.isHidden("d1", "inherited", "p1"), false);
  hidden.clearProjectHidden("p1", sessions);
  assert.deepEqual(hidden.readHiddenState(), { sessions: ["other"], projects: [], devices: [], visibleSessions: ["s2"] });
});

test("session visibility override beats inherited project hiding and direct hide wins", () => {
  globalThis.__piHiddenStateCache = undefined;
  fs.rmSync(hiddenFile, { force: true });
  hidden.setHidden("project", "p1", true);
  assert.equal(hidden.isHidden("d1", "s1", "p1"), true);
  hidden.setHidden("session", "s1", false);
  assert.equal(hidden.isHidden("d1", "s1", "p1"), false);
  hidden.setHidden("session", "s1", true);
  assert.equal(hidden.isHidden("d1", "s1", "p1"), true);
  hidden.setHidden("device", "d1", true);
  hidden.setHidden("session", "s4", false);
  assert.equal(hidden.isHidden("d1", "s2", "p2"), true);
  assert.equal(hidden.isHidden("d1", "s4", "p2"), true);
  assert.equal(hidden.isHidden("d2", "s3", undefined), false);
});

test("archived sessions ignore hidden state without changing the stored state", () => {
  globalThis.__piHiddenStateCache = undefined;
  fs.rmSync(hiddenFile, { force: true });
  hidden.setHidden("device", "d1", true);
  hidden.setHidden("project", "p1", true);
  hidden.setHidden("session", "s1", true);
  const state = hidden.readHiddenState();
  assert.equal(hidden.isHidden("d1", "s1", "p1", true), false);
  assert.equal(hidden.isHiddenInState(state, "d1", "s1", "p1", true), false);
  assert.deepEqual(hidden.readHiddenState(), state);
});

function seedLegacyMissingProject() {
  const project = path.join(directory, "Missing-Project");
  const other = path.join(directory, "Unrelated-Project");
  const alias = process.platform === "win32" ? project.replaceAll("\\", "/").toUpperCase() : project;
  fs.writeFileSync(hiddenFile, JSON.stringify({ schemaVersion: 1, sessions: ["legacy"], projects: [project, other], devices: [], visibleSessions: [] }));
  globalThis.__piHiddenStateCache = undefined;
  return { project, other, alias };
}

test("legacy missing project aliases keep inherited hiding and support session restore", () => {
  const { alias } = seedLegacyMissingProject();
  assert.equal(hidden.isHidden("d1", "new-session", alias), true);
  hidden.restoreSessionForStorage("legacy", alias);
  assert.equal(hidden.isHidden("d1", "legacy", alias), false);
  assert.deepEqual(hidden.readHiddenState().visibleSessions, ["legacy"]);
});

test("unhiding a legacy missing project alias preserves unrelated projects", () => {
  const { other, alias } = seedLegacyMissingProject();
  hidden.setHidden("project", alias, false);
  assert.deepEqual(hidden.readHiddenState().projects, [other]);
});

test("restoring a legacy missing project alias clears its child hides only", () => {
  const { project, other, alias } = seedLegacyMissingProject();
  hidden.clearProjectHidden(alias, [{ id: "legacy", projectKey: project }]);
  const state = hidden.readHiddenState();
  assert.deepEqual(state.projects, [other]);
  assert.deepEqual(state.sessions, []);
});

test("legacy tagged and untagged missing Windows project paths match both ways", () => {
  const { project, other, alias } = seedLegacyMissingProject();
  const taggedProject = `path:${project}`;
  const taggedAlias = `path:${alias}`;
  if (process.platform !== "win32") {
    assert.equal(hidden.isHidden("d1", "new-session", taggedAlias), false);
    return;
  }
  assert.equal(hidden.isHidden("d1", "new-session", taggedAlias), true);
  hidden.setHidden("project", taggedAlias, false);
  assert.deepEqual(hidden.readHiddenState().projects, [other]);

  fs.writeFileSync(hiddenFile, JSON.stringify({ schemaVersion: 1, sessions: ["legacy"], projects: [taggedProject, other], devices: [], visibleSessions: [] }));
  globalThis.__piHiddenStateCache = undefined;
  assert.equal(hidden.isHidden("d1", "new-session", alias), true);
  hidden.clearProjectHidden(alias, [{ id: "legacy", projectKey: taggedProject }]);
  assert.deepEqual(hidden.readHiddenState().projects, [other]);
  assert.deepEqual(hidden.readHiddenState().sessions, []);
});

test("clearing a deleted session removes direct and visible records", () => {
  globalThis.__piHiddenStateCache = undefined;
  fs.rmSync(hiddenFile, { force: true });
  hidden.setHidden("session", "s1", false);
  hidden.setHidden("session", "s2", true);
  hidden.clearSessionHidden("s1");
  hidden.clearSessionHidden("s2");
  assert.deepEqual(hidden.readHiddenState(), { sessions: [], projects: [], devices: [], visibleSessions: [] });
});
