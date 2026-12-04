import { readActivityConfig } from "./activity-peers";

// Additional CSP frame sources cannot contain directive separators or keywords.
const SOURCE_EXPRESSION = /^(?:\*|[a-z][a-z0-9+.-]*:|(?:[a-z][a-z0-9+.-]*:\/\/)?(?:\*|(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])(?::(?:\d{1,5}|\*))?\/?)$/i;

let warnedValue: string | undefined;

export function frameAncestorSources(value = process.env.PI_WEB_FRAME_ANCESTORS): string[] {
  const entries = (value ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
  const valid = entries.filter((entry) => SOURCE_EXPRESSION.test(entry));
  if (valid.length !== entries.length && warnedValue !== value) {
    warnedValue = value;
    console.warn("[pi-web] PI_WEB_FRAME_ANCESTORS: ignoring invalid frame sources");
  }
  return valid;
}

function configuredPeerOrigins(): string[] {
  const peers = readActivityConfig().peers;
  const origins = new Set<string>();
  if (!Array.isArray(peers)) return [];
  for (const peer of peers) {
    if (!peer || typeof peer.id !== "string" || !peer.id.trim() || typeof peer.url !== "string") continue;
    try {
      const url = new URL(peer.url);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) continue;
      origins.add(url.origin);
      // AppShell pairs the production and preview ports when it opens a peer.
      const paired: Record<string, string> = { "30141": "30142", "30142": "30141", "30143": "30144", "30144": "30143" };
      if (paired[url.port]) { url.port = paired[url.port]; origins.add(url.origin); }
    } catch {
      // Invalid peer configuration grants no framing access.
    }
  }
  return [...origins];
}

function allFrameSources(value: string | undefined): string[] {
  return [...new Set([...configuredPeerOrigins(), ...frameAncestorSources(value)])];
}

export function frameAncestorsDirective(value = process.env.PI_WEB_FRAME_ANCESTORS): string {
  return ["frame-ancestors", "'self'", ...allFrameSources(value)].join(" ");
}

export function pageFramingHeaders(value = process.env.PI_WEB_FRAME_ANCESTORS): [string, string][] {
  const sources = allFrameSources(value);
  const headers: [string, string][] = [["Content-Security-Policy", ["frame-ancestors", "'self'", ...sources].join(" ")]];
  if (sources.length === 0) headers.push(["X-Frame-Options", "SAMEORIGIN"]);
  return headers;
}
