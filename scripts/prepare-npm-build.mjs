import { lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const packageRoot = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
const buildRoot = join(packageRoot, ".next");
const anonymousRoot = "/__pi_web_dock_build__";
const ignoredDirectories = new Set(["cache", "dev", "diagnostics", "types"]);
const ignoredFiles = new Set(["trace", "trace-build"]);

function pathForms(path) {
  if (!path || path === parse(path).root) return [];
  return [...new Set([
    path,
    path.replaceAll("\\", "/"),
    JSON.stringify(path).slice(1, -1),
    path.replaceAll("/", "\\/"),
    encodeURI(path.replaceAll("\\", "/")),
    pathToFileURL(path).href,
  ])].filter(Boolean);
}

const buildStat = lstatSync(buildRoot);
if (!buildStat.isDirectory() || buildStat.isSymbolicLink()) throw new Error("A physical production build is required before npm packing");
let required;
try {
  required = JSON.parse(readFileSync(join(buildRoot, "required-server-files.json"), "utf8"));
} catch {
  throw new Error("Production build metadata is invalid");
}
const appDir = required.appDir;
let physicalAppDir;
try {
  physicalAppDir = appDir === anonymousRoot ? anonymousRoot : realpathSync(appDir);
} catch {
  physicalAppDir = null;
}
if (typeof appDir !== "string" || (appDir !== anonymousRoot && physicalAppDir !== packageRoot)) {
  throw new Error("Production build identity does not match the package root");
}

const replacements = [];
if (appDir !== anonymousRoot) {
  for (const source of pathForms(appDir).sort((a, b) => b.length - a.length)) {
    replacements.push([source, source.startsWith("file:") ? `file://${anonymousRoot}` : anonymousRoot]);
  }
}
const homeForms = [...new Set([homedir(), process.env.HOME, process.env.USERPROFILE].flatMap(pathForms))]
  .filter((path) => path.length >= 4);
const changes = [];
const decoder = new TextDecoder("utf-8", { fatal: true });

function visit(directory, atRoot = false) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (atRoot && (ignoredDirectories.has(entry.name) || ignoredFiles.has(entry.name))) continue;
    if (entry.name.endsWith(".js.map")) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      visit(path);
      continue;
    }
    if (!entry.isFile()) throw new Error("Production build contains a non-regular entry");
    // Next dependency traces are deployment metadata excluded by package.json.
    if (entry.name.endsWith(".nft.json")) continue;
    const bytes = readFileSync(path);
    if (![...replacements.map(([source]) => source), ...homeForms].some((form) => bytes.includes(Buffer.from(form)))) continue;
    let text;
    try {
      text = decoder.decode(bytes);
    } catch {
      throw new Error("Production build contains a private path in a non-text asset");
    }
    const original = text;
    for (const [source, target] of replacements) text = text.replaceAll(source, target);
    if (homeForms.some((form) => text.includes(form))) throw new Error("unmapped private home path in build output");
    if (text !== original) changes.push([path, text]);
  }
}

visit(buildRoot, true);
for (const [path, text] of changes) writeFileSync(path, text);
console.error(`npm build paths normalized: ${changes.length} files`);
