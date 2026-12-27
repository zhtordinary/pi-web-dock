#!/usr/bin/env bash
# Pack the built checkout, install the tarball into an empty project, and check
# that the installed CLI starts and serves the app on loopback.
set -euo pipefail

work="${RUNNER_TEMP:-$(mktemp -d)}/pi-web-dock-package"
source_license="$PWD/LICENSE"
server=""
server_pgid=""
stop_server() {
  [ -n "$server" ] || return 0
  if [ -n "$server_pgid" ]; then
    kill -TERM -- "-$server_pgid" 2>/dev/null || true
    for _ in $(seq 1 10); do
      kill -0 -- "-$server_pgid" 2>/dev/null || break
      sleep 1
    done
    kill -KILL -- "-$server_pgid" 2>/dev/null || true
    server=""
    server_pgid=""
    return 0
  fi
  children=""
  if command -v pgrep >/dev/null 2>&1; then children="$(pgrep -P "$server" || true)"; fi
  kill "$server" 2>/dev/null || true
  for child in $children; do kill "$child" 2>/dev/null || true; done
  server=""
}
cleanup() {
  status=$?
  trap - EXIT
  stop_server
  rm -rf -- "$work"
  exit "$status"
}
trap cleanup EXIT
rm -rf -- "$work"
mkdir -p "$work/pack" "$work/app" "$work/home"
pack_json="$work/pack.json"
npm pack --json --pack-destination "$work/pack" > "$pack_json"
# npm names a scoped package tarball <scope>-<name>-<version>.tgz.
tarball="$(node - "$pack_json" <<'NODE'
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
tarball="$work/pack/$tarball"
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

port=30151
if command -v setsid >/dev/null 2>&1; then
  HOME="$work/home" USERPROFILE="$work/home" PI_WEB_NO_OPEN=1 PI_WEB_SKIP_VERSION_CHECK=1 \
    setsid npx --no-install pi-web-dock --port "$port" > "$work/server.log" 2>&1 &
  server=$!
  server_pgid="$server"
else
  HOME="$work/home" USERPROFILE="$work/home" PI_WEB_NO_OPEN=1 PI_WEB_SKIP_VERSION_CHECK=1 \
    npx --no-install pi-web-dock --port "$port" > "$work/server.log" 2>&1 &
  server=$!
fi
ready=""
for _ in $(seq 1 90); do
  if curl -fsS -o /dev/null "http://127.0.0.1:$port/"; then ready=1; break; fi
  sleep 2
done
stop_server
if [ -z "$ready" ]; then
  cat "$work/server.log"
  exit 1
fi
echo "pi-web-dock served http://127.0.0.1:$port/"
