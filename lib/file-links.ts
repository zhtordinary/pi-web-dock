interface LocalFileClickEvent {
  defaultPrevented: boolean;
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

export function shouldOpenLocalFileInApp(event: LocalFileClickEvent): boolean {
  // Browsers block file:// navigation from Pi Web's HTTP origin, so the
  // platform primary modifier must use the same in-app preview as a plain click.
  return !event.defaultPrevented
    && event.button === 0
    && !event.shiftKey
    && !event.altKey;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeFilePathSlashes(filePath: string): string {
  if (/^[a-zA-Z]:[\\/]/.test(filePath) || filePath.startsWith("\\\\")) {
    return filePath.replace(/\\/g, "/");
  }
  return filePath;
}

export function isBareFileLineHref(href: string): boolean {
  return /^[^\s/:?#]+\.[a-zA-Z0-9]+:\d+(?:[:-]\d+)?(?:[?#]|$)/.test(href);
}

export interface FileLineRange {
  start: number;
  end: number;
}

export interface FileLinkTarget {
  page?: number;
  lines?: FileLineRange;
}

const LINE_SUFFIX = /:(\d+)(?:([:-])(\d+))?$/;
const LINE_FRAGMENT = /^L(\d+)(?:-L?(\d+))?$/i;

function parseFileLineRange(startText: string, endText?: string): FileLineRange | undefined {
  const start = Number(startText);
  if (!Number.isSafeInteger(start) || start < 1) return undefined;
  const end = endText === undefined ? start : Number(endText);
  return { start, end: Number.isSafeInteger(end) && end > start ? end : start };
}

function hrefFragment(href: string): string {
  const hash = href.indexOf("#");
  return hash < 0 ? "" : href.slice(hash + 1).trim();
}

function parseLineFragment(href: string): FileLineRange | undefined {
  const match = LINE_FRAGMENT.exec(hrefFragment(href));
  return match ? parseFileLineRange(match[1], match[2]) : undefined;
}

function parseLineSuffix(href: string): FileLineRange | undefined {
  const clean = href.split("#", 1)[0].split("?", 1)[0];
  const match = LINE_SUFFIX.exec(clean);
  return match ? parseFileLineRange(match[1], match[2] === "-" ? match[3] : undefined) : undefined;
}

function stripLineSuffix(filePath: string): string {
  return filePath.replace(/:\d+(?:(?::|-)\d+)?$/, "");
}

function normalizeLocalPath(filePath: string): string {
  const normalized = normalizeFilePathSlashes(filePath);
  const isWindowsDrive = /^[a-zA-Z]:\//.test(normalized);
  const isUnc = normalized.startsWith("//");
  const leadingSlash = normalized.startsWith("/") && !isWindowsDrive && !isUnc;
  const parts: string[] = [];
  const rootParts = isWindowsDrive ? 1 : isUnc ? 2 : 0;

  for (const part of normalized.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length > rootParts && parts[parts.length - 1] !== "..") {
        parts.pop();
      } else if (!leadingSlash && !isWindowsDrive && !isUnc) {
        parts.push(part);
      }
      continue;
    }
    parts.push(part);
  }

  const joined = parts.join("/");
  if (isWindowsDrive) return joined;
  if (isUnc) return `//${joined}`;
  return leadingSlash ? `/${joined}` : joined;
}

function isPathInside(candidate: string, root: string): boolean {
  const normalizedCandidate = normalizeLocalPath(candidate).replace(/\/+$/, "");
  const normalizedRoot = normalizeLocalPath(root).replace(/\/+$/, "");
  const windows = /^[a-zA-Z]:\//.test(normalizedCandidate) || /^[a-zA-Z]:\//.test(normalizedRoot);
  const candidatePath = windows ? normalizedCandidate.toLowerCase() : normalizedCandidate;
  const rootPath = windows ? normalizedRoot.toLowerCase() : normalizedRoot;
  return candidatePath === rootPath || candidatePath.startsWith(`${rootPath}/`);
}

function looksLikeRelativeFileHref(href: string): boolean {
  if (href.startsWith("#") || href.startsWith("?")) return false;
  if (href.startsWith("./") || href.startsWith("../")) return true;
  if (href.includes("/")) return true;
  return /(^|\/)\.?[^/]+\.[^/.]+$/.test(href);
}

function fileUrlToPath(href: string): string | null {
  try {
    const url = new URL(href);
    if (url.protocol !== "file:") return null;
    const pathname = safeDecode(url.pathname);
    if (url.hostname) {
      return `//${url.hostname}${pathname.startsWith("/") ? pathname : `/${pathname}`}`;
    }
    if (/^\/[a-zA-Z]:\//.test(pathname)) return pathname.slice(1);
    return pathname;
  } catch {
    return null;
  }
}

export function resolveLocalFileHref(
  href: string | undefined,
  baseDir?: string,
  relativeRoot?: string,
): string | null {
  return resolveLocalFileLink(href, baseDir, relativeRoot === undefined ? null : relativeRoot)?.path ?? null;
}

function resolveLocalFileHrefParts(
  href: string | undefined,
  baseDir?: string,
  relativeRoot: string | null = baseDir === undefined ? null : baseDir,
): { path: string; target?: FileLinkTarget } | null {
  if (!href) return null;

  const cleanHref = href.split("#", 1)[0].split("?", 1)[0].trim();
  if (!cleanHref) return null;

  let candidate: string | null = null;
  const decodedHref = safeDecode(cleanHref);
  const isBackslashUncPath = decodedHref.startsWith("\\\\");
  const normalizedHref = normalizeFilePathSlashes(decodedHref);
  const lowerHref = normalizedHref.toLowerCase();

  if (lowerHref.startsWith("/api/") || lowerHref.startsWith("/_next/")) return null;
  if (!isBackslashUncPath && normalizedHref.startsWith("//")) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/i.test(normalizedHref) && !lowerHref.startsWith("file:") && !/^[a-zA-Z]:\//.test(normalizedHref) && !isBareFileLineHref(normalizedHref)) {
    return null;
  }

  if (lowerHref.startsWith("file:")) {
    // Decode only the parsed pathname so encoded delimiters stay in the filename.
    candidate = fileUrlToPath(cleanHref);
  } else if (/^[a-zA-Z]:\//.test(normalizedHref) || normalizedHref.startsWith("/")) {
    candidate = normalizedHref;
  } else if (baseDir && looksLikeRelativeFileHref(normalizedHref)) {
    candidate = `${normalizeFilePathSlashes(baseDir).replace(/\/+$/, "")}/${normalizedHref}`;
  }

  if (!candidate) return null;
  const normalizedCandidate = normalizeLocalPath(candidate);
  const isRelative = !lowerHref.startsWith("file:")
    && !/^[a-zA-Z]:\//.test(normalizedHref)
    && !normalizedHref.startsWith("/");
  const filePath = stripLineSuffix(normalizedCandidate);
  if (isRelative && relativeRoot && !isPathInside(filePath, relativeRoot)) return null;
  return { path: filePath };
}

/** Resolve a local link and preserve a source line/range or PDF page target. */
export function resolveLocalFileLink(
  href: string | undefined,
  baseDir?: string,
  relativeRoot: string | null = baseDir === undefined ? null : baseDir,
): { path: string; target?: FileLinkTarget } | null {
  const resolved = resolveLocalFileHrefParts(href, baseDir, relativeRoot);
  if (!resolved || !href) return null;
  const lines = parseLineSuffix(href) ?? parseLineFragment(href);
  const page = parsePdfPageFragment(href) ?? undefined;
  return { path: resolved.path, target: page || lines ? { ...(page ? { page } : {}), ...(lines ? { lines } : {}) } : undefined };
}

const PDF_PAGE_FRAGMENT = /^page=(\d+)$/i;

/**
 * Read the PDF Open Parameters page selector (`#page=12`) from a markdown href.
 *
 * Only the `page` fragment is understood; every other fragment is ignored so
 * that unknown anchors keep their previous behaviour. Returns null when the href
 * has no usable page fragment.
 */
export function parsePdfPageFragment(href: string | undefined): number | null {
  if (!href) return null;
  const match = hrefFragment(href).match(PDF_PAGE_FRAGMENT);
  if (!match) return null;
  const page = Number.parseInt(match[1], 10);
  return Number.isInteger(page) && page > 0 ? page : null;
}

/** Resolve a filesystem path without applying URL or source-location syntax. */
export function resolveLocalFilePath(filePath: string | undefined, baseDir?: string): string | null {
  if (!filePath) return null;

  const windowsStyle = /^[a-zA-Z]:[\\/]/.test(filePath) ||
    filePath.startsWith("\\\\") ||
    (baseDir !== undefined && (/^[a-zA-Z]:[\\/]/.test(baseDir) || baseDir.startsWith("\\\\")));
  const normalizeSlashes = (value: string) => windowsStyle ? value.replace(/\\/g, "/") : value;
  const normalizedPath = normalizeSlashes(filePath);
  const normalizedBase = baseDir ? normalizeSlashes(baseDir).replace(/\/+$/, "") : undefined;

  const isDriveAbsolute = /^[a-zA-Z]:\//.test(normalizedPath);
  const isUncAbsolute = normalizedPath.startsWith("//");
  let candidate: string;

  if (isDriveAbsolute || isUncAbsolute) {
    candidate = normalizedPath;
  } else if (normalizedPath.startsWith("/")) {
    const windowsRoot = normalizedBase?.match(/^([a-zA-Z]:)(?:\/|$)/)?.[1]
      ?? normalizedBase?.match(/^(\/\/[^/]+\/[^/]+)(?:\/|$)/)?.[1];
    candidate = windowsRoot ? `${windowsRoot}${normalizedPath}` : normalizedPath;
  } else {
    if (normalizedBase === undefined) return null;
    candidate = `${normalizedBase}/${normalizedPath}`;
  }

  return normalizeLocalPath(candidate);
}
