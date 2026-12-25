import { getRelativeFilePath, normalizeFilePathSlashes } from "./file-paths.ts";

export const PICK_CANCEL = "pi-web/pick-cancel";
export const PICK_DONE = "pi-web/picked";
export const PICK_HELLO = "pi-web/pick-hello";
export const PICK_READY = "pi-web/pick-ready";
export const PICK_SET = "pi-web/pick";

export function parsePickedLines(value: unknown): { startLine: number; endLine: number } | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{1,9})(?:-(\d{1,9}))?$/.exec(value);
  if (!match) return null;
  const startLine = Number(match[1]);
  const endLine = match[2] === undefined ? startLine : Number(match[2]);
  return startLine >= 1 && endLine >= startLine ? { startLine, endLine } : null;
}

function decodeSegments(pathname: string): string[] | null {
  try { return pathname.split("/").map(decodeURIComponent); } catch { return null; }
}

/**
 * Keep a picker response inside the file that opened the preview. The current
 * srcDoc document reports about:srcdoc; that is intentionally treated as the
 * entry file rather than trusting an arbitrary page name from the frame.
 */
export function pickedPagePath(entryFile: string, entryUrl: string, pagePathname: unknown): string | null {
  if (typeof pagePathname !== "string") return null;
  if (pagePathname === "about:srcdoc" || pagePathname === "about:blank" || pagePathname === "") return entryFile;
  // A hostile page cannot name another file unless the browser reports the
  // same preview directory prefix that Reader created for this entry.
  const prefix = entryUrl.slice(0, entryUrl.lastIndexOf("/") + 1);
  if (!entryUrl.startsWith("/api/") || !prefix.endsWith("/") || !pagePathname.startsWith(prefix)) return null;
  const page = decodeSegments(pagePathname.slice(prefix.length));
  if (!page || page.some((segment) => !segment || segment === "." || segment === ".." || /[\0-\x1f\x7f"']/.test(segment))) return null;
  const filename = page.at(-1) ?? "";
  if (!/\.html?$/i.test(filename)) return null;
  const slash = Math.max(entryFile.lastIndexOf("/"), entryFile.lastIndexOf("\\"));
  const directory = slash >= 0 ? entryFile.slice(0, slash + 1) : "";
  return `${directory}${page.join("/")}`;
}

export function pickedMentionPath(entryFile: string, entryUrl: string, pagePathname: unknown, cwd?: string): string | null {
  const page = pickedPagePath(entryFile, entryUrl, pagePathname);
  return page === null ? null : getRelativeFilePath(normalizeFilePathSlashes(page), cwd);
}
