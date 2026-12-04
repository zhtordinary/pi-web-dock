import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { getAgentDir, parseFrontmatter, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { applyFastModeToPayload, parseFastModeSelection, type FastModeSelection } from "./response-speed";

function readConfig(path: string): string | undefined {
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.size > 1024 * 1024) return undefined;
    return readFileSync(path, "utf8");
  } catch { return undefined; }
}

function profileSpeed(name: string, prompt: string, cwd: string, trusted: boolean, agentDir: string): FastModeSelection {
  const builtin = join(agentDir, "npm", "node_modules", "pi-subagents", "agents");
  const directories = [join(agentDir, "agents"), builtin];
  if (trusted) {
    for (let root = realpathSync(cwd); root !== homedir() && root !== dirname(root); root = dirname(root)) {
      for (const config of [".pi", ".agents"]) {
        const dir = join(root, config, "agents");
        try {
          const location = relative(root, realpathSync(dir));
          if (location !== ".." && !location.startsWith(".." + sep) && !isAbsolute(location)) directories.push(dir);
        } catch { /* No physical profile directory here. */ }
      }
    }
  }

  const matches = new Set<FastModeSelection>();
  for (const directory of directories) {
    const source = readConfig(join(directory, name + ".md"));
    if (source === undefined) continue;
    const { body, frontmatter } = parseFrontmatter(source);
    // pi-subagents adds skill, memory and acceptance sections after the profile prompt.
    const text = body.trim();
    if (frontmatter.name !== name || !text || (prompt !== text && !prompt.startsWith(text + "\n"))) continue;
    let mode = parseFastModeSelection(frontmatter.responseSpeed);
    if (directory === builtin) {
      const settings = JSON.parse(readConfig(realpathSync(join(agentDir, "settings.json"))) ?? "{}");
      const overrides = settings.piWebSubagentSpeed;
      if (overrides && Object.hasOwn(overrides, name)) mode = parseFastModeSelection(overrides[name]) ?? mode;
    }
    matches.add(mode ?? "default");
  }
  // Identical names and prompt bodies can still refer to distinct scoped profiles.
  return matches.size === 1 ? [...matches][0] : "default";
}

/** Local native pi-subagents children get this extension through the required-child snapshot. */
export function registerChildResponseSpeed(pi: ExtensionAPI): void {
  let speed = "default" as FastModeSelection;
  pi.on("before_agent_start", (event, ctx) => {
    speed = "default";
    // Use the launch-only preamble from the installed runner, not conversation text.
    const { customPrompt, appendSystemPrompt } = event.systemPromptOptions;
    const marker = /^<active_agent name="([A-Za-z0-9][A-Za-z0-9._-]{0,159})"\/>\r?\n\r?\n/;
    const prompt = customPrompt ?? appendSystemPrompt;
    const match = marker.exec(prompt);
    if (match) {
      try { speed = profileSpeed(match[1], prompt.slice(match[0].length).trim(), ctx.cwd, ctx.isProjectTrusted(), getAgentDir()); }
      catch { /* Unavailable preferences do not request a premium tier. */ }
    }
  });
  pi.on("before_provider_request", ({ payload }, ctx) => {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)
      || !ctx.model || !("model" in payload) || payload.model !== ctx.model.id) return undefined;
    const next = applyFastModeToPayload(payload, speed, ctx.model);
    return next === payload ? undefined : next;
  });
}
