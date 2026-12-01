"use strict";
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

function acquireSessionLifecycleLease(agentDir, sessionId, mode = "shared") {
  if (typeof sessionId !== "string" || !sessionId || !["shared", "exclusive"].includes(mode)) throw new TypeError("Invalid session lifecycle lease");
  fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  const root = path.join(fs.realpathSync(agentDir), "session-lifecycle-locks");
  try { fs.mkdirSync(root, { mode: 0o700 }); } catch (error) { if (error.code !== "EEXIST") throw error; }
  const info = fs.lstatSync(root);
  if (!info.isDirectory() || info.isSymbolicLink() || fs.realpathSync(root) !== root) throw new Error("Session lifecycle lock directory must be physical");
  const file = path.join(root, `${createHash("sha256").update(sessionId).digest("hex")}.sqlite`);
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error("Session lifecycle lock must be a single-link regular file");
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  let db;
  try {
    db = new DatabaseSync(file);
    fs.chmodSync(file, 0o600);
    db.exec(mode === "exclusive" ? "PRAGMA busy_timeout=0; BEGIN EXCLUSIVE" : "PRAGMA busy_timeout=0; BEGIN; SELECT name FROM sqlite_schema LIMIT 1");
  } catch (error) {
    try { db?.close(); } catch { /* preserve acquisition failure */ }
    if (error.errcode === 5 || error.errcode === 6) throw Object.assign(new Error("Session lifecycle lock conflict"), { code: "ELOCKED", cause: error });
    throw error;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try { db.exec("ROLLBACK"); } finally { db.close(); }
  };
}
module.exports = { acquireSessionLifecycleLease };
