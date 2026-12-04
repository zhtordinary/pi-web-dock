/* Settings lease compatibility is derived from pi-subagents; see LICENSE.pi-subagents. */
/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const waitCell = new Int32Array(new SharedArrayBuffer(4));
const held = globalThis.__readerSettingsLeases ??= new Set();

function settingsTarget(file) {
  let target = path.isAbsolute(file) ? file : `${process.cwd()}${path.sep}${file}`;
  if (target.endsWith(path.sep)) throw new Error("Settings path must name a file");
  for (let depth = 0; depth < 40; depth++) {
    try {
      target = fs.realpathSync.native(target);
      const info = fs.statSync(target);
      if (!info.isFile()) throw new Error("Settings path must name a regular file");
      if (info.nlink > 1) throw Object.assign(new Error("Settings files must not be hard-linked"), { code: "ESTATEALIAS" });
      return target;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const parent = fs.realpathSync.native(path.dirname(target));
    const unresolved = path.join(parent, path.basename(target));
    try {
      const link = fs.readlinkSync(unresolved);
      target = path.isAbsolute(link) ? link : `${parent}${path.sep}${link}`;
    } catch (error) {
      if (error.code === "ENOENT") return unresolved;
      throw error;
    }
  }
  throw Object.assign(new Error("Too many settings symlinks"), { code: "ELOOP" });
}

function processStart(pid) {
  if (process.platform !== "linux") return undefined;
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return raw.slice(raw.lastIndexOf(")") + 1).trim().split(/\s+/)[19];
  } catch { return undefined; }
}

function lockOwner(lock) {
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(lock, "owner.json"), "utf8"));
    if (typeof owner.token !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(owner.token)
      || typeof owner.hostname !== "string" || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) return undefined;
    return owner;
  } catch { return undefined; }
}

function ownerIsDead(owner) {
  if (owner.hostname !== os.hostname()) return false;
  try { process.kill(owner.pid, 0); } catch (error) { return error.code === "ESRCH"; }
  const start = processStart(owner.pid);
  return owner.processStart !== undefined && start !== undefined && owner.processStart !== start;
}

function trySettingsLease(lock) {
  const owner = { token: randomUUID(), pid: process.pid, hostname: os.hostname(), processStart: processStart(process.pid) };
  try {
    fs.mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const previous = lockOwner(lock);
    if (!previous || !ownerIsDead(previous)) return undefined;
    // Retain the retired directory as a fence against a delayed reclaimer.
    const retired = `${lock}.retired-${previous.token}`;
    try { fs.renameSync(lock, retired); } catch (failure) {
      if (failure.code === "ENOENT" || lockOwner(retired)?.token === previous.token) return undefined;
      throw failure;
    }
    if (lockOwner(retired)?.token !== previous.token) throw new Error("Retired settings lock owner changed");
    return trySettingsLease(lock);
  }
  try {
    fs.writeFileSync(path.join(lock, "owner.json"), JSON.stringify(owner), { flag: "wx", mode: 0o600 });
  } catch (error) {
    fs.rmSync(lock, { recursive: true, force: true });
    throw error;
  }
  return () => {
    if (lockOwner(lock)?.token !== owner.token) throw new Error("Settings lock ownership changed");
    fs.rmSync(lock, { recursive: true });
  };
}

function acquireSettingsLease(file, waitMs = 0) {
  if (!Number.isSafeInteger(waitMs) || waitMs < 0) throw new TypeError("Invalid settings lock timeout");
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const target = settingsTarget(file);
  const lock = `${target}.write-lock`;
  if (held.has(lock)) throw Object.assign(new Error("Settings file is busy"), { code: "ELOCKED" });
  const deadline = performance.now() + waitMs;
  let release;
  do {
    release = trySettingsLease(lock);
    if (release) break;
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw Object.assign(new Error("Settings file is busy"), { code: "ELOCKED" });
    Atomics.wait(waitCell, 0, 0, Math.min(10, remaining));
  } while (true);
  try {
    if (settingsTarget(file) !== target) throw new Error("Settings target changed while locking");
    held.add(lock);
    return { target, release: () => {
      try { release(); } finally { held.delete(lock); }
    } };
  } catch (error) {
    release();
    throw error;
  }
}

function settingsUnchanged(file, target, before) {
  if (settingsTarget(file) !== target) return false;
  const now = fs.statSync(target, { throwIfNoEntry: false, bigint: true });
  if (!before || !now) return before === now;
  return before.dev === now.dev && before.ino === now.ino && before.ctimeNs === now.ctimeNs;
}

function withSdkSettingsLease(file, edit, readOnly = false) {
  if (readOnly && !fs.existsSync(file)) { edit(undefined); return; }
  const { target, release } = acquireSettingsLease(file, readOnly ? 200 : 5_000);
  try {
    const before = fs.statSync(target, { throwIfNoEntry: false, bigint: true });
    const current = before ? fs.readFileSync(target, "utf8") : undefined;
    const next = edit(current);
    if (next !== undefined) {
      if (readOnly) throw new Error("A settings read attempted to write");
      const temp = path.join(path.dirname(target), `.${path.basename(target)}-${randomUUID()}.tmp`);
      const mode = before ? Number(before.mode & 0o777n) : 0o600;
      const fd = fs.openSync(temp, "wx", 0o600);
      try {
        try {
          fs.writeFileSync(fd, next, "utf8");
          fs.fchmodSync(fd, mode);
          fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        if (!settingsUnchanged(file, target, before)) throw new Error("Settings target changed before write");
        fs.renameSync(temp, target);
      } catch (error) {
        try { fs.unlinkSync(temp); } catch (failure) { if (failure.code !== "ENOENT") throw failure; }
        throw error;
      }
    }
  } finally {
    release();
  }
}

module.exports = { acquireSettingsLease, settingsTarget, settingsUnchanged, withSdkSettingsLease };

// A maintenance process holds the same lease by keeping our input pipe open.
if (require.main === module) {
  const [, , command, file] = process.argv;
  if (command !== "hold" || !file || process.argv.length !== 4) throw new Error("Expected hold SETTINGS_PATH");
  const { target, release } = acquireSettingsLease(file, 5_000);
  process.stdin.once("end", release);
  process.stdin.resume();
  process.stdout.write(`${JSON.stringify({ target })}\n`);
}
