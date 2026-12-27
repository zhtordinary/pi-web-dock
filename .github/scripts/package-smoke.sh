#!/usr/bin/env bash
# Pack the built checkout, install the tarball into an empty project, and check
# that the installed CLI starts and serves the app on loopback.
set -euo pipefail

work="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/pi-web-dock-package.XXXXXXXX")"
source_license="$PWD/LICENSE"
cleanup() {
  status=$?
  trap - EXIT
  if [ -e "$work/server.active" ]; then
    echo "Package smoke shutdown unverified; preserved $work" >&2
    exit 1
  fi
  rm -rf -- "$work"
  exit "$status"
}
trap cleanup EXIT
mkdir -p "$work/pack" "$work/app" "$work/home"
pack_json="$work/pack.json"
if [ "$#" -eq 0 ]; then
  npm pack --json --pack-destination "$work/pack" > "$pack_json"
elif [ "$#" -eq 1 ] && [ -f "$1" ] && [ ! -L "$1" ]; then
  tarball="$(node -p 'require("node:path").resolve(process.argv[1])' "$1")"
  npm pack --dry-run --json "$tarball" > "$pack_json"
else
  echo "Expected no argument or one physical npm tarball" >&2
  exit 1
fi
# npm names a scoped package tarball <scope>-<name>-<version>.tgz.
filename="$(node - "$pack_json" <<'NODE'
const { readFileSync } = require("node:fs");
const [packJson] = process.argv.slice(2);
const output = readFileSync(packJson, "utf8");
const lines = output.split(/\r?\n/);
const start = lines.findIndex((line) => line.trim() === "[");
if (start < 0) throw new Error("npm pack metadata is missing");
const [pack] = JSON.parse(lines.slice(start).join("\n"));
if (!pack?.filename || !pack.integrity || !Array.isArray(pack.files)) throw new Error("npm pack metadata is incomplete");
const files = new Set(pack.files.map(({ path }) => path));
for (const path of [".next/diagnostics", ".next/trace", ".next/trace-build"]) {
  if (files.has(path)) throw new Error(`diagnostic build file must not be packed: ${path}`);
}
if ([...files].some((path) => path.startsWith(".next/diagnostics/") || path.startsWith(".next/types/"))) throw new Error("diagnostic or generated Next files must not be packed");
if ([...files].some((path) => path.startsWith(".next/") && path.endsWith(".js.map"))) throw new Error("browser source maps must not be packed");
if ([...files].some((path) => path.startsWith(".next/") && path.endsWith(".nft.json"))) throw new Error("build dependency traces must not be packed");
for (const path of [".next/BUILD_ID", ".next/required-server-files.json", ".next/server/app/page.js"]) {
  if (!files.has(path)) throw new Error(`runtime build file missing from package: ${path}`);
}
process.stdout.write(pack.filename);
NODE
)"
if [ "$#" -eq 0 ]; then tarball="$work/pack/$filename"; fi
node - "$pack_json" "$tarball" <<'NODE'
const { createHash } = require("node:crypto");
const { readFileSync, statSync } = require("node:fs");
const [packJson, tarball] = process.argv.slice(2);
const [pack] = JSON.parse(readFileSync(packJson, "utf8"));
const bytes = readFileSync(tarball);
console.log(`package tarball: ${tarball}`);
console.log(`package tarball bytes: ${statSync(tarball).size}`);
console.log(`package tarball sha256: ${createHash("sha256").update(bytes).digest("hex")}`);
console.log(`package tarball npm integrity: ${pack.integrity}`);
console.log(`package tarball file count: ${pack.files.length}`);
console.log(`package source license sha256: ${createHash("sha256").update(readFileSync("LICENSE")).digest("hex")}`);
NODE

cd "$work/app"
npm init -y >/dev/null
npm install --no-audit --no-fund "$tarball"
cmp -- "$source_license" node_modules/@zhtordinary/pi-web-dock/LICENSE
echo "installed package LICENSE matches the source"
npx --no-install pi-web-dock --help | grep -q "Usage: pi-web-dock"

node - "$work" 30151 <<'NODE'
const { spawn, spawnSync } = require("node:child_process");
const { readFileSync, writeFileSync, unlinkSync } = require("node:fs");
const { connect } = require("node:net");
const { join, resolve } = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");
const [work, portArg] = process.argv.slice(2);
const home = join(work, "home");
const marker = join(work, "server.active");
const port = Number(portArg);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("invalid package smoke port");
const hostname = "127.0.0.1";
const url = `http://${hostname}:${port}/`;
const windows = process.platform === "win32";

function assertPortIdle() {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: hostname, port });
    socket.once("connect", () => { socket.destroy(); reject(new Error("package smoke port is already listening")); });
    socket.once("error", error => error.code === "ECONNREFUSED" ? resolve() : reject(error));
    socket.setTimeout(2000, () => { socket.destroy(); reject(new Error("package smoke port state is unknown")); });
  });
}

async function smoke() {
  await assertPortIdle();
  writeFileSync(marker, "", { flag: "wx" });
  // Start the actual installed launcher without a shell or npx PID in between.
  const child = spawn(process.execPath, [resolve("node_modules/@zhtordinary/pi-web-dock/bin/pi-web.js"), "--port", String(port), "--hostname", hostname], {
    detached: !windows,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, HOME: home, USERPROFILE: home, PI_WEB_NO_OPEN: "1", PI_WEB_SKIP_VERSION_CHECK: "1" },
  });
  let closed = false, spawnError, interrupted, output = "";
  const done = new Promise(resolve => child.once("close", () => { closed = true; resolve(true); }));
  child.once("error", error => { spawnError = error; });
  for (const stream of [child.stdout, child.stderr]) stream.on("data", data => { output = (output + data).slice(-8192); });
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => { interrupted = signal; });
  const reaped = ms => Promise.race([done, wait(ms, false, { ref: false })]);
  const signalGroup = signal => {
    try { process.kill(-child.pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
  };
  try {
    const deadline = performance.now() + 180_000;
    let ready = false;
    while (performance.now() < deadline) {
      if (interrupted) throw new Error(`package smoke interrupted by ${interrupted}`);
      if (spawnError) throw spawnError;
      if (child.exitCode !== null || child.signalCode !== null) throw new Error("installed launcher exited before HTTP readiness");
      const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(2500) }).catch(() => null);
      if (response) await response.body?.cancel();
      if (response?.ok) { ready = true; break; }
      await wait(1000);
    }
    if (!ready) throw new Error("installed package did not serve the loopback homepage");
    const installed = JSON.parse(readFileSync(resolve("node_modules/@zhtordinary/pi-web-dock/package.json"), "utf8"));
    const versionResponse = await fetch(new URL("api/app-update", url), { signal: AbortSignal.timeout(5000) });
    if (!versionResponse.ok) throw new Error("installed package version endpoint failed");
    const version = await versionResponse.json();
    if (version.currentVersion !== (installed.piWebReaderVersion ?? installed.version)) {
      throw new Error("installed Reader version does not match its source identity");
    }
    console.log(`installed Reader ${version.currentVersion}; npm package ${installed.version}`);
  } catch (error) {
    console.error(output);
    throw error;
  } finally {
    if (!closed && child.pid) {
      if (!windows) signalGroup("SIGTERM");
      else if (child.exitCode === null && child.signalCode === null) {
        const result = spawnSync(join(process.env.SystemRoot, "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { timeout: 10_000, windowsHide: true });
        if (result.status !== 0) throw new Error("cannot stop the owned Windows package smoke process tree");
      }
    }
    if (!await reaped(10_000)) {
      if (!windows && child.pid) signalGroup("SIGKILL");
      if (!await reaped(5000)) throw new Error("package smoke launcher or its descendant pipes did not close");
    }
    await assertPortIdle();
    unlinkSync(marker);
  }
  if (interrupted) throw new Error(`package smoke interrupted by ${interrupted}`);
  console.log(`pi-web-dock served ${url} and stopped; loopback port released`);
}
smoke().catch(error => { console.error(error.message); process.exit(1); });
NODE
