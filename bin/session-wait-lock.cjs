/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const fs = require("node:fs");
const childProcess = require("node:child_process");
function startIdentity(pid, platform = process.platform, runPs = childProcess.execFileSync) {
  if (platform === "linux") { try { return `linux:${fs.readFileSync(`/proc/${pid}/stat`, "utf8").trim().split(" ")[21] || ""}`; } catch { return null; } }
  if (platform === "darwin") { try { return `darwin:${runPs("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" }).trim()}`; } catch { return null; } }
  if (platform === "win32") {
    try {
      const start = runPs("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().Ticks`], { encoding: "utf8" }).trim();
      return start ? `windows:${start}` : null;
    } catch { return null; }
  }
  return null;
}
function isAlive(pid, token, platform = process.platform, current = (value) => startIdentity(value, platform), kill = (value, signal) => process.kill(value, signal)) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { kill(pid, 0); } catch (error) { return error?.code === "EPERM"; }
  if (!token) return true;
  const now = current(pid);
  return typeof now === "string" && now.length > 0 && now === token;
}
module.exports = { startIdentity, isAlive };
