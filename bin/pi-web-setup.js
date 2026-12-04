"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createInterface } = require("node:readline/promises");
const { parseArgs } = require("node:util");
const { withSdkSettingsLease } = require("./reader-settings-lease.cjs");
const { getPublicProfile } = require("./public-agent-profile.cjs");

function parseSetupOptions(args = []) {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      args,
      options: { profile: { type: "string" }, help: { type: "boolean", short: "h" } },
      strict: true,
      allowPositionals: true,
    }));
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\nUse pi-web-dock setup --help to see available options.`);
  }
  if (values.help) return { help: true };
  if (positionals.length) throw new Error(`Unexpected argument(s): ${positionals.join(" ")}\nUse pi-web-dock setup --help to see available options.`);
  if (typeof values.profile !== "string" || !values.profile.trim()) {
    throw new Error("Missing required option: --profile <name>\nUse pi-web-dock setup --help to see available options.");
  }
  return { help: false, profile: values.profile.trim() };
}

function getSetupHelpText() {
  return `Usage: pi-web-dock setup --profile <name>

Prepare public Pi packages without replacing existing packages.

Options:
      --profile <name>      Setup profile (currently: full)
  -h, --help                Show this help message and exit

Matching installed versions are reused. Conflicts stop setup without changes.
Missing packages are installed in an isolated Pi Web Dock directory after confirmation.
`;
}

function packageNameMatchesSource(source, name) {
  if (typeof source !== "string") return false;
  const normalized = source.startsWith("npm:") ? source.slice(4) : source;
  return normalized === name || normalized.startsWith(`${name}@`);
}

function readInstalledPackage(installedPath, fsModule = fs) {
  if (!installedPath) return undefined;
  try {
    const manifest = JSON.parse(fsModule.readFileSync(path.join(installedPath, "package.json"), "utf8"));
    if (typeof manifest.name !== "string" || typeof manifest.version !== "string") return undefined;
    return { name: manifest.name, version: manifest.version };
  } catch {
    return undefined;
  }
}

function inspectPackage(manager, spec, fsModule = fs) {
  const configured = manager.listConfiguredPackages().filter((entry) => {
    if (entry.scope !== "user") return false;
    const ownSource = entry.source.startsWith(`pi-web-dock-setup${path.sep}package-`)
      && entry.source.endsWith(path.join("node_modules", ...spec.name.split("/")));
    return ownSource || packageNameMatchesSource(entry.source, spec.name)
      || readInstalledPackage(entry.installedPath, fsModule)?.name === spec.name;
  });
  if (configured.length > 1) return { action: "conflict", spec, reason: "multiple configured sources" };
  const entry = configured[0];
  if (entry && packageNameMatchesSource(entry.source, spec.name)
    && entry.source !== spec.source && entry.source !== `npm:${spec.name}`) {
    return { action: "conflict", spec, reason: `configured ${entry.source}` };
  }
  const installedPath = entry?.installedPath ?? manager.getInstalledPath(spec.source, "user");
  const installed = readInstalledPackage(installedPath, fsModule);
  if (installedPath && !installed) return { action: "conflict", spec, reason: `cannot read package metadata at ${installedPath}` };
  if (installed && (installed.name !== spec.name || installed.version !== spec.version)) {
    return { action: "conflict", spec, reason: `installed ${installed.name}@${installed.version}` };
  }
  return { action: installed ? "reuse" : "install", spec, configuredSource: entry?.source };
}

function readSettings(settingsPath) {
  let text;
  try { text = fs.readFileSync(settingsPath, "utf8"); }
  catch (error) {
    if (error.code === "ENOENT") {
      try { fs.lstatSync(settingsPath); } catch (statError) { if (statError.code === "ENOENT") return {}; throw statError; }
    }
    throw error;
  }
  return parseSettings(text, settingsPath);
}

function parseSettings(text, settingsPath) {
  let value;
  try { value = text ? JSON.parse(text.replace(/^\uFEFF/, "")) : {}; }
  catch (error) { throw new Error(`Invalid Pi settings: ${settingsPath}`, { cause: error }); }
  if (!value || typeof value !== "object" || Array.isArray(value) || (value.packages !== undefined && !Array.isArray(value.packages))) {
    throw new Error(`Invalid Pi settings: ${settingsPath}`);
  }
  return value;
}

async function confirmSetup(message) {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try { return /^(y|yes)$/i.test((await terminal.question(`${message} [y/N] `)).trim()); }
  catch { return false; }
  finally { terminal.close(); }
}

async function installIsolatedPackage(spec, { agentDir, cwd, sdk }) {
  fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  const agentRoot = fs.realpathSync(agentDir);
  const store = path.join(agentRoot, "pi-web-dock-setup");
  try { fs.mkdirSync(store, { mode: 0o700 }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  const info = fs.lstatSync(store);
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o022) !== 0
    || (typeof process.getuid === "function" && info.uid !== process.getuid())) {
    throw new Error(`Unsafe setup directory: ${store}`);
  }
  const stage = fs.mkdtempSync(path.join(store, "package-"));
  try {
    const settingsManager = sdk.SettingsManager.inMemory({}, { projectTrusted: false });
    const manager = new sdk.DefaultPackageManager({ cwd, agentDir: stage, settingsManager, commandOutput: "inherit" });
    await manager.install(spec.source);
    const installedPath = path.join(stage, "npm", "node_modules", ...spec.name.split("/"));
    const installed = readInstalledPackage(installedPath);
    if (installed?.name !== spec.name || installed.version !== spec.version) {
      throw new Error(`Installed version mismatch: ${spec.name}@${spec.version}`);
    }
    return { installedPath, stage };
  } catch (error) {
    fs.rmSync(stage, { recursive: true, force: true });
    throw error;
  }
}

async function registerPackages(agentDir, expectedPackages, registrations) {
  if (!registrations.length) return;
  fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  const settingsPath = path.join(agentDir, "settings.json");
  withSdkSettingsLease(settingsPath, (current) => {
    const settings = parseSettings(current, settingsPath);
    const packages = settings.packages ?? [];
    if (JSON.stringify(packages) !== expectedPackages) throw new Error("Pi package settings changed during setup; no settings were written.");
    for (const { previousSource, source } of registrations) {
      const newEntry = source.startsWith("npm:") ? source : { source };
      if (!previousSource) { packages.push(newEntry); continue; }
      const index = packages.findIndex((entry) => (typeof entry === "string" ? entry : entry?.source) === previousSource);
      if (index < 0) throw new Error(`Configured package changed during setup: ${previousSource}`);
      packages[index] = typeof packages[index] === "string" ? newEntry : { ...packages[index], source };
    }
    settings.packages = packages;
    return `${JSON.stringify(settings, null, 2)}\n`;
  });
}

async function setupProfile({
  profile, cwd = process.cwd(), agentDir, manager, settingsManager,
  confirm = confirmSetup, installPackage = installIsolatedPackage,
  register = registerPackages, fsModule = fs, log = console.log,
} = {}) {
  const specs = getPublicProfile(profile);
  const sdk = manager && settingsManager && agentDir ? undefined : await import("@earendil-works/pi-coding-agent");
  const root = agentDir ?? sdk.getAgentDir();
  const expectedPackages = JSON.stringify(readSettings(path.join(root, "settings.json")).packages ?? []);
  const actualSettings = settingsManager ?? sdk.SettingsManager.create(cwd, root, { projectTrusted: false });
  const errors = actualSettings.drainErrors();
  if (errors.length) throw new Error(`Cannot read Pi settings: ${errors.map((item) => item.error.message).join("; ")}`);
  if (JSON.stringify(actualSettings.getGlobalSettings().packages ?? []) !== expectedPackages) {
    throw new Error("Pi package settings changed during setup; please retry.");
  }
  const actualManager = manager ?? new sdk.DefaultPackageManager({ cwd, agentDir: root, settingsManager: actualSettings, commandOutput: "capture" });
  const plans = specs.map((spec) => inspectPackage(actualManager, spec, fsModule));
  const conflicts = plans.filter((plan) => plan.action === "conflict");
  if (conflicts.length) {
    for (const plan of conflicts) log(`Conflict: ${plan.spec.name}@${plan.spec.version}; ${plan.reason}. Nothing was changed.`);
    return { profile, exitCode: 2, installed: [], reused: [], conflicts: conflicts.map((plan) => plan.spec.name) };
  }
  const changes = plans.filter((plan) => plan.action === "install" || !plan.configuredSource);
  for (const plan of plans) log(`${plan.action === "reuse" ? "Reuse" : "Install"}: ${plan.spec.name}@${plan.spec.version}`);
  if (!changes.length) return { profile, exitCode: 0, installed: [], reused: plans.map((plan) => plan.spec.name), conflicts: [] };
  log(`Pi agent directory: ${root}\nMissing packages will be downloaded and registered; existing package files will not be changed.`);
  if (!await confirm("Continue")) return { profile, exitCode: 1, installed: [], reused: [], conflicts: [], cancelled: true };

  const installed = [];
  const reused = [];
  const registrations = [];
  const stages = [];
  try {
    for (const plan of plans) {
      if (plan.action === "reuse") {
        reused.push(plan.spec.name);
        if (!plan.configuredSource) registrations.push({ source: plan.spec.source });
        continue;
      }
      const result = await installPackage(plan.spec, { agentDir: root, cwd, sdk });
      stages.push(result.stage);
      installed.push(plan.spec.name);
      registrations.push({ previousSource: plan.configuredSource, source: path.relative(fs.realpathSync(root), result.installedPath) });
      log(`Installed in: ${result.installedPath}`);
    }
    const latest = specs.map((spec) => inspectPackage(actualManager, spec, fsModule));
    if (latest.some((plan, index) => plan.action !== plans[index].action || plan.configuredSource !== plans[index].configuredSource)) {
      throw new Error("Installed Pi packages changed during setup; please retry.");
    }
  } catch (error) {
    for (const stage of stages) fs.rmSync(stage, { recursive: true, force: true });
    throw error;
  }
  try { await register(root, expectedPackages, registrations); }
  catch (error) {
    if (stages.length) log(`Registration result is unknown; installed packages were preserved at: ${stages.join(", ")}`);
    throw error;
  }
  log(`Public Pi environment ready: ${installed.length} installed, ${reused.length} reused.`);
  return { profile, exitCode: 0, installed, reused, conflicts: [] };
}

async function runSetupCommand(args = process.argv.slice(2), options = {}) {
  const log = options.log ?? console.log;
  const parsed = parseSetupOptions(args);
  if (parsed.help) { log(getSetupHelpText()); return { help: true, exitCode: 0 }; }
  return setupProfile({ ...options, profile: parsed.profile, log });
}

module.exports = { getSetupHelpText, inspectPackage, installIsolatedPackage, parseSetupOptions, readInstalledPackage, registerPackages, runSetupCommand, setupProfile };
