import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import {
  DOCX_PREVIEW_MAX_BYTES,
  IMAGE_PREVIEW_MAX_BYTES,
  documentPreviewKind,
  getAudioMime,
  getDocumentMime,
  getFileExt,
  getImageMime,
  getVideoMime,
} from "@/lib/file-types";
import { resolveDirentIsDirectory } from "@/lib/file-dirent";
import { compareExplorerEntries } from "@/lib/explorer-filter";
import { moveToSystemTrash } from "@/lib/file-trash";
import { isApiRequestAllowed } from "@/lib/request-security";
import { frameAncestorsDirective } from "@/lib/frame-ancestors";
import { getFileTreeVisibility } from "@/lib/file-tree-visibility";
import {
  inspectUploadTargets,
  parseUploadConflictStrategy,
  validateUploadFileNames,
  writeUploadFileAtomic,
} from "@/lib/file-upload";
import { uploadFolder } from "@/lib/folder-upload";
import {
  explorerFilterFromSearchParams,
  shouldHideEntry,
  type ExplorerFilterSettings,
} from "@/lib/explorer-filter";
import { parseFormDataWithinLimit, RequestBodyTooLargeError } from "@/lib/bounded-form-data";
import {
  fileVersion,
  MAX_EDIT_REQUEST_BYTES,
  TEXT_EDIT_MAX_BYTES,
  writeTextFileAtomicSync,
} from "@/lib/file-edit";
import { filePathFromApiSegments, samePath } from "@/lib/paths";
import { hasWindowsStreamSegment, isPathWithinRoots } from "@/lib/path-security";
import { assertWorktreeDirectoryIdentity, linkedWorktreeForTrash, listWorktrees, resolveProject, unregisterTrashedWorktree } from "@/lib/worktree";
import { assertWorktreeRemovalSafe } from "@/lib/worktree-removal-safety";
import { assertFileRenameGitSafe, renamePathNoClobberSync } from "@/lib/file-rename";
import { isBinaryTextFile, readTextPreviewChunk } from "@/lib/text-preview";
import { encodeEditedText, sha256Hex, textEditInfo } from "@/lib/text-edit";
import {
  createReaderStreamWriter,
  registerReaderStreamCloser,
  type ReaderStreamDiagnostic,
} from "@/lib/reader-event-stream";

import { hasParentDirectorySegment } from "@/lib/path-security";
import { watchDirectory } from "@/lib/watch-directory";

const FILE_REQUEST_TYPES = ["list", "read", "download", "meta", "preview", "watch"] as const;
type FileRequestType = typeof FILE_REQUEST_TYPES[number];
const FILE_REQUEST_TYPE_SET = new Set<string>(FILE_REQUEST_TYPES);
// One limit for all files in a multipart request; a single file may use all of it.
const MAX_UPLOAD_TOTAL_BYTES = 100 * 1024 * 1024;
// Multipart boundaries and headers are not file bytes, but must be bounded too.
const MAX_UPLOAD_REQUEST_BYTES = MAX_UPLOAD_TOTAL_BYTES + 1024 * 1024;
const MAX_RENAME_REQUEST_BYTES = 16 * 1024;
const MAX_CREATE_REQUEST_BYTES = 16 * 1024;

// The source view highlights every language here but text, pdf and word with
// the Prism grammar of that name (refractor/all); a name it lacks renders
// plain. "html" and "markdown" also turn on FileViewer's Preview, so templates
// that are not pages take "markup". `.m` stays plain: Objective-C and MATLAB
// both use it.
const EXT_TO_LANGUAGE: Record<string, string> = {
  ts: "typescript", tsx: "tsx", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "jsx", mjs: "javascript", cjs: "javascript",
  py: "python", rb: "ruby", php: "php", lua: "lua", pl: "perl", r: "r",
  go: "go", rs: "rust", java: "java", kt: "kotlin", kts: "kotlin", swift: "swift",
  scala: "scala", groovy: "groovy", gradle: "groovy", dart: "dart", zig: "zig",
  c: "c", cpp: "cpp", h: "c", hpp: "cpp", cs: "csharp", mm: "objectivec",
  ex: "elixir", exs: "elixir", hs: "haskell", ml: "ocaml", clj: "clojure", nix: "nix",
  html: "html", htm: "html", vue: "markup", svelte: "markup", astro: "markup",
  css: "css", scss: "scss", less: "less",
  json: "json", jsonl: "json", yaml: "yaml", yml: "yaml",
  toml: "toml", ini: "ini", cfg: "ini", properties: "properties",
  xml: "xml", md: "markdown", mdx: "markdown", tex: "latex",
  sh: "bash", bash: "bash", zsh: "bash", fish: "bash",
  ps1: "powershell", psm1: "powershell", bat: "batch", cmd: "batch",
  sql: "sql", graphql: "graphql", gql: "graphql", proto: "protobuf",
  dockerfile: "dockerfile", tf: "hcl", hcl: "hcl", diff: "diff", patch: "diff",
  env: "bash", gitignore: "bash", txt: "text",
  pdf: "pdf", docx: "word",
};

function getLanguage(filePath: string): string {
  const base = path.basename(filePath).toLowerCase();
  // Special full-name matches
  if (base === "dockerfile" || base.startsWith("dockerfile.")) return "dockerfile";
  if (base === ".env" || base.startsWith(".env.")) return "bash";
  if (base === "makefile" || base === "gnumakefile") return "makefile";
  const ext = base.split(".").pop() ?? "";
  return Object.hasOwn(EXT_TO_LANGUAGE, ext) ? EXT_TO_LANGUAGE[ext] : "text";
}

function parseFileRequestType(value: string): FileRequestType | null {
  return FILE_REQUEST_TYPE_SET.has(value) ? (value as FileRequestType) : null;
}

interface DirectoryIdentity {
  dev: bigint;
  ino: bigint;
  birthtimeNs: bigint;
}

function directoryIdentity(stat: fs.BigIntStats): DirectoryIdentity {
  return { dev: stat.dev, ino: stat.ino, birthtimeNs: stat.birthtimeNs };
}

function sameDirectoryIdentity(left: DirectoryIdentity, right: DirectoryIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}

function isCreateDirectoryStillBound(
  directory: string,
  identity: DirectoryIdentity,
): boolean {
  try {
    const currentRealDirectory = fs.realpathSync(directory);
    const currentStat = fs.statSync(directory, { bigint: true });
    return samePath(currentRealDirectory, directory)
      && currentStat.isDirectory()
      && sameDirectoryIdentity(directoryIdentity(currentStat), identity);
  } catch {
    return false;
  }
}

async function getUploadDirectory(segments: string[]): Promise<
  { directory: string; requestedDirectory: string; identity: DirectoryIdentity } | { response: NextResponse }
> {
  const directory = filePathFromApiSegments(segments);
  if (hasParentDirectorySegment(directory)) {
    return { response: NextResponse.json({ error: "Invalid path" }, { status: 400 }) };
  }
  if (hasWindowsStreamSegment(directory)) {
    return { response: NextResponse.json({ error: "Access denied" }, { status: 403 }) };
  }

  let stat: fs.BigIntStats;
  try {
    stat = fs.statSync(directory, { bigint: true });
  } catch {
    return { response: NextResponse.json({ error: "Upload directory not found" }, { status: 404 }) };
  }
  if (!stat.isDirectory()) {
    return { response: NextResponse.json({ error: "Upload target is not a directory" }, { status: 400 }) };
  }

  let realDirectory: string;
  let realDirectoryStat: fs.BigIntStats;
  try {
    realDirectory = fs.realpathSync(directory);
    realDirectoryStat = fs.statSync(realDirectory, { bigint: true });
  } catch {
    return { response: NextResponse.json({ error: "Upload directory not found" }, { status: 404 }) };
  }
  if (!realDirectoryStat.isDirectory() || !sameDirectoryIdentity(stat, realDirectoryStat)) {
    return { response: NextResponse.json({ error: "Upload directory changed during resolution" }, { status: 409 }) };
  }

  return { directory: realDirectory, requestedDirectory: directory, identity: directoryIdentity(realDirectoryStat) };
}

function parseUploadFileNames(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) return null;
  return value;
}

async function readJsonWithinLimit(request: Request, maxBytes: number): Promise<unknown> {
  const declared = request.headers.get("content-length");
  if (declared && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    throw new RequestBodyTooLargeError();
  }

  const reader = request.body?.getReader();
  if (!reader) return null;

  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new RequestBodyTooLargeError();
      }
      size += value.byteLength;
      const chunk = new Uint8Array(value.byteLength);
      chunk.set(value);
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error("Invalid JSON body");
  }
}

function parseFileEditBody(value: unknown): { content: string; version?: string; base?: string } | null {
  if (!value || typeof value !== "object") return null;
  const body = value as { content?: unknown; version?: unknown; base?: unknown };
  if (typeof body.content !== "string") return null;
  if (typeof body.base === "string") {
    if (!/^[0-9a-f]{64}$/.test(body.base)) return null;
    return { content: body.content, base: body.base };
  }
  if (typeof body.version !== "string" || body.version.length === 0 || body.version.length > 1024) return null;
  return { content: body.content, version: body.version };
}

function parseFileRenameBody(value: unknown): { name: string } | null {
  if (!value || typeof value !== "object") return null;
  const body = value as { name?: unknown };
  if (typeof body.name !== "string") return null;
  const name = body.name.trim();
  return name ? { name } : null;
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  if (!isApiRequestAllowed(request)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }

  try {
    const { path: segments } = await params;
    const type = request.nextUrl.searchParams.get("type") ?? "upload";
    if (type === "allow-link") return NextResponse.json({ error: "Directory links no longer require approval" }, { status: 410 });

    const uploadDirectory = await getUploadDirectory(segments);
    if ("response" in uploadDirectory) return uploadDirectory.response;
    const { directory, identity: directoryIdentityAtStart } = uploadDirectory;

    if (type === "create-folder" || type === "create-file") {
      let createBody: unknown;
      try {
        createBody = await readJsonWithinLimit(request, MAX_CREATE_REQUEST_BYTES);
      } catch (error) {
        if (error instanceof RequestBodyTooLargeError) {
          return NextResponse.json({ error: "Create request is too large" }, { status: 413 });
        }
        throw error;
      }
      const parsed = parseFileRenameBody(createBody);
      if (!parsed) {
        return NextResponse.json({ error: "name is required" }, { status: 400 });
      }
      const validationError = validateUploadFileNames([parsed.name]);
      if (validationError) {
        return NextResponse.json({ error: validationError }, { status: 400 });
      }

      if (!isCreateDirectoryStillBound(directory, directoryIdentityAtStart)) {
        return NextResponse.json({ error: "Upload directory changed during create" }, { status: 409 });
      }
      const targetPath = path.join(directory, parsed.name);
      try {
        fs.lstatSync(targetPath);
        return NextResponse.json({ error: "A file or folder with that name already exists" }, { status: 409 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }

      try {
        if (type === "create-folder") {
          fs.mkdirSync(targetPath);
        } else {
          fs.writeFileSync(targetPath, "", { flag: "wx" });
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          return NextResponse.json({ error: "A file or folder with that name already exists" }, { status: 409 });
        }
        throw error;
      }
      return NextResponse.json({
        created: true,
        path: targetPath,
        name: parsed.name,
        isDir: type === "create-folder",
      });
    }

    if (type === "upload-check") {
      const body = await request.json().catch(() => null) as { fileNames?: unknown } | null;
      const fileNames = parseUploadFileNames(body?.fileNames);
      if (!fileNames) {
        return NextResponse.json({ error: "fileNames must be an array of strings" }, { status: 400 });
      }
      const validationError = validateUploadFileNames(fileNames);
      if (validationError) {
        return NextResponse.json({ error: validationError }, { status: 400 });
      }
      return NextResponse.json(inspectUploadTargets(directory, fileNames));
    }

    const conflict = request.nextUrl.searchParams.get("conflict");
    if (type === "upload-tree") {
      try {
        const { status, data } = await uploadFolder(request, uploadDirectory, conflict, MAX_UPLOAD_TOTAL_BYTES, MAX_UPLOAD_REQUEST_BYTES);
        return NextResponse.json(data, { status });
      } catch (error) {
        if (error instanceof RequestBodyTooLargeError) {
          return NextResponse.json({ error: "Uploads must total 100MB or less" }, { status: 413 });
        }
        if (!isCreateDirectoryStillBound(directory, directoryIdentityAtStart)) {
          return NextResponse.json({ error: "Upload directory changed during upload" }, { status: 409 });
        }
        throw error;
      }
    }
    if (type !== "upload") {
      return NextResponse.json({ error: "Invalid upload request type" }, { status: 400 });
    }

    const strategy = parseUploadConflictStrategy(conflict);
    if (!strategy) {
      return NextResponse.json({ error: "Invalid conflict strategy" }, { status: 400 });
    }

    let formData: FormData;
    try {
      formData = await parseFormDataWithinLimit(request, MAX_UPLOAD_REQUEST_BYTES);
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        return NextResponse.json({ error: "Uploads must total 100MB or less" }, { status: 413 });
      }
      throw error;
    }
    const files = formData.getAll("files").filter((entry): entry is File => typeof entry !== "string");
    if (files.reduce((total, file) => total + file.size, 0) > MAX_UPLOAD_TOTAL_BYTES) {
      return NextResponse.json({ error: "Uploads must total 100MB or less" }, { status: 413 });
    }
    const fileNames = files.map((file) => file.name);
    // Duplicate names are valid input for batch conflict handling; the loop below
    // reports later same-target writes instead of rejecting the whole request.
    const validationError = validateUploadFileNames([...new Set(fileNames)]);
    if (validationError) {
      return NextResponse.json({ error: validationError }, { status: 400 });
    }

    if (!isCreateDirectoryStillBound(directory, directoryIdentityAtStart)) {
      return NextResponse.json({ error: "Upload directory changed during upload" }, { status: 409 });
    }

    const inspection = inspectUploadTargets(directory, fileNames);
    if (strategy === "error" && inspection.conflicts.length > 0) {
      return NextResponse.json({
        error: "One or more files already exist",
        conflicts: inspection.conflicts,
        nonReplaceable: inspection.nonReplaceable,
      }, { status: 409 });
    }

    const conflictSet = new Set(inspection.conflicts);
    const nonReplaceableSet = new Set(inspection.nonReplaceable);
    const uploaded: string[] = [];
    const skipped: string[] = [];
    const errors: Array<{ name: string; error: string }> = [];
    // Track targets this request has published. Device/inode identity catches
    // case-folded aliases on case-insensitive filesystems; the normalized path
    // remains a safe fallback when a mocked or transient lstat has no inode.
    const writtenTargets = new Set<string>();
    const writtenTargetPaths = new Set<string>();
    const destinationKey = (target: string): string => {
      const normalized = path.resolve(target);
      return process.platform === "win32" ? normalized.toLowerCase() : normalized;
    };
    const fileKey = (target: string): string | undefined => {
      try {
        const stat = fs.lstatSync(target);
        return `${stat.dev}:${stat.ino}`;
      } catch {
        return undefined;
      }
    };

    for (const file of files) {
      const destination = path.join(directory, file.name);
      if (conflictSet.has(file.name) && strategy === "skip") {
        skipped.push(file.name);
        continue;
      }
      if (conflictSet.has(file.name) && nonReplaceableSet.has(file.name)) {
        errors.push({ name: file.name, error: "Cannot replace a directory or symbolic link" });
        continue;
      }

      if (!isCreateDirectoryStillBound(directory, directoryIdentityAtStart)) {
        errors.push({ name: file.name, error: "Upload directory changed during upload" });
        continue;
      }

      let bytes: Buffer;
      try {
        bytes = Buffer.from(await file.arrayBuffer());
      } catch (error) {
        errors.push({ name: file.name, error: error instanceof Error ? error.message : String(error) });
        continue;
      }

      if (!isCreateDirectoryStillBound(directory, directoryIdentityAtStart)) {
        errors.push({ name: file.name, error: "Upload directory changed during upload" });
        continue;
      }

      try {
        const replacing = conflictSet.has(file.name);
        if (replacing) {
          const key = fileKey(destination);
          if (writtenTargetPaths.has(destinationKey(destination)) || (key && writtenTargets.has(key))) {
            throw Object.assign(new Error("Already exists"), { code: "EEXIST" });
          }
        }
        // Large writes yield to the event loop; the helper keeps the final
        // destination check and same-directory rename atomic.
        await writeUploadFileAtomic(destination, bytes, {
          replaceExisting: replacing,
        });
        const key = fileKey(destination);
        writtenTargetPaths.add(destinationKey(destination));
        if (key) writtenTargets.add(key);
        uploaded.push(file.name);
      } catch (error) {
        errors.push({ name: file.name, error: error instanceof Error ? error.message : String(error) });
      }
    }

    return NextResponse.json(
      { uploaded, skipped, errors },
      { status: errors.length > 0 ? 207 : 200 },
    );
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  if (!isApiRequestAllowed(request)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }

  try {
    const { path: segments } = await params;
    const filePath = filePathFromApiSegments(segments);
    if (hasParentDirectorySegment(filePath)) return NextResponse.json({ error: "Invalid path" }, { status: 400 });
    if (hasWindowsStreamSegment(filePath)) return NextResponse.json({ error: "Access denied" }, { status: 403 });

    let renameBody: unknown;
    try {
      renameBody = await readJsonWithinLimit(request, MAX_RENAME_REQUEST_BYTES);
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        return NextResponse.json({ error: "Rename request is too large" }, { status: 413 });
      }
      throw error;
    }
    const parsed = parseFileRenameBody(renameBody);
    if (!parsed) {
      return NextResponse.json({ error: "name is required" }, { status: 400 });
    }
    const validationError = validateUploadFileNames([parsed.name]);
    if (validationError) {
      return NextResponse.json({ error: validationError }, { status: 400 });
    }

    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(filePath);
    } catch {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    if (!stat.isFile() && !stat.isDirectory() && !stat.isSymbolicLink()) {
      return NextResponse.json({ error: "Only files, folders, and symbolic links can be renamed" }, { status: 400 });
    }
    const parentPath = path.dirname(filePath);
    const targetPath = path.join(parentPath, parsed.name);
    if (samePath(filePath, targetPath)) {
      return NextResponse.json({ renamed: false, oldPath: filePath, path: filePath });
    }

    try {
      fs.lstatSync(targetPath);
      return NextResponse.json({ error: "A file or folder with that name already exists" }, { status: 409 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    try {
      await assertFileRenameGitSafe(filePath, targetPath, stat, AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]));
    } catch (error) {
      const message = error instanceof Error && error.message.startsWith("Rename refused:")
        ? error.message : "Rename refused: Git checkout safety could not be verified";
      return NextResponse.json({ error: message }, { status: 409 });
    }

    try {
      renamePathNoClobberSync(filePath, targetPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        return NextResponse.json({ error: "A file or folder with that name already exists" }, { status: 409 });
      }
      throw error;
    }
    return NextResponse.json({ renamed: true, oldPath: filePath, path: targetPath });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  if (!isApiRequestAllowed(request)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }

  try {
    const { path: segments } = await params;
    const filePath = filePathFromApiSegments(segments);
    if (hasParentDirectorySegment(filePath)) return NextResponse.json({ error: "Invalid path" }, { status: 400 });
    if (hasWindowsStreamSegment(filePath)) return NextResponse.json({ error: "Access denied" }, { status: 403 });

    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    if (!stat.isFile()) {
      return NextResponse.json({ error: "Not a file" }, { status: 400 });
    }
    if (stat.size > TEXT_EDIT_MAX_BYTES) {
      return NextResponse.json({ error: "File is too large to edit (>2MB)" }, { status: 413 });
    }

    let parsed: unknown;
    try {
      parsed = await readJsonWithinLimit(request, MAX_EDIT_REQUEST_BYTES);
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        return NextResponse.json({ error: "Edit request is too large" }, { status: 413 });
      }
      throw error;
    }
    const body = parseFileEditBody(parsed);
    if (!body) {
      return NextResponse.json({ error: "content and version or base are required" }, { status: 400 });
    }
    if (Buffer.byteLength(body.content, "utf8") > TEXT_EDIT_MAX_BYTES) {
      return NextResponse.json({ error: "Edited file must be 2MB or smaller" }, { status: 413 });
    }

    // New editor clients use the SHA-256 of the exact bytes read. Preserve the
    // existing version protocol for older Reader clients below.
    if (body.base) {
      if (
        getImageMime(filePath) || getAudioMime(filePath) || getVideoMime(filePath)
        || getDocumentMime(filePath) || isBinaryTextFile(filePath)
      ) return NextResponse.json({ error: "Binary files cannot be edited" }, { status: 415 });
      let current: Buffer;
      try { current = fs.readFileSync(filePath); } catch { return NextResponse.json({ error: "File changed on disk. Reload before saving." }, { status: 409 }); }
      if (sha256Hex(current) !== body.base) return NextResponse.json({ error: "File changed on disk. Reload before saving." }, { status: 409 });
      if (!textEditInfo(current).editable) return NextResponse.json({ error: "The file can no longer be edited here" }, { status: 409 });
      try {
        const encoded = encodeEditedText(body.content, current);
        writeTextFileAtomicSync(filePath, encoded.toString("utf8"));
        const nextStat = fs.statSync(filePath);
        return NextResponse.json({ path: filePath, language: getLanguage(filePath), size: nextStat.size, version: fileVersion(nextStat), base: sha256Hex(encoded) });
      } catch (error) {
        const status = typeof error === "object" && error !== null && "status" in error && typeof (error as { status?: unknown }).status === "number"
          ? (error as { status: number }).status : 500;
        return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status });
      }
    }

    try {
      stat = fs.statSync(filePath);
    } catch {
      return NextResponse.json({ error: "File changed on disk. Reload before saving." }, { status: 409 });
    }
    if (!stat.isFile()) {
      return NextResponse.json({ error: "File changed on disk. Reload before saving." }, { status: 409 });
    }
    if (stat.size > TEXT_EDIT_MAX_BYTES) {
      return NextResponse.json({ error: "File is too large to edit (>2MB)" }, { status: 413 });
    }
    if (body.version !== fileVersion(stat)) {
      return NextResponse.json({ error: "File changed on disk. Reload before saving." }, { status: 409 });
    }

    if (
      getImageMime(filePath) || getAudioMime(filePath) || getVideoMime(filePath)
      || getDocumentMime(filePath) || isBinaryTextFile(filePath)
    ) {
      return NextResponse.json({ error: "Binary files cannot be edited" }, { status: 415 });
    }
    try {
      stat = fs.statSync(filePath);
    } catch {
      return NextResponse.json({ error: "File changed on disk. Reload before saving." }, { status: 409 });
    }
    if (body.version !== fileVersion(stat)) {
      return NextResponse.json({ error: "File changed on disk. Reload before saving." }, { status: 409 });
    }

    writeTextFileAtomicSync(filePath, body.content);
    const nextStat = fs.statSync(filePath);
    return NextResponse.json({
      path: filePath,
      language: getLanguage(filePath),
      size: nextStat.size,
      version: fileVersion(nextStat),
    });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}

function createFileBodyStream(filePath: string, range?: { start: number; end: number }): ReadableStream<Uint8Array> {
  const fileStream = fs.createReadStream(filePath, range);
  let closed = false;

  return new ReadableStream<Uint8Array>({
    start(controller) {
      fileStream.on("data", (chunk: Buffer) => {
        if (closed) return;
        try {
          controller.enqueue(new Uint8Array(chunk));
          // Pause disk reads when the client has not consumed the queued bytes.
          if ((controller.desiredSize ?? 1) <= 0) fileStream.pause();
        } catch {
          closed = true;
          fileStream.destroy();
        }
      });
      fileStream.once("end", () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          // The browser may cancel media probes before the file stream ends.
        }
      });
      fileStream.once("error", (error) => {
        if (closed) return;
        closed = true;
        try {
          controller.error(error);
        } catch {
          // The response was already abandoned by the client.
        }
      });
    },
    pull() {
      if (!closed) fileStream.resume();
    },
    cancel() {
      closed = true;
      fileStream.destroy();
    },
  });
}

function encodeHeaderValue(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function getContentDisposition(filePath: string, asDownload = false): string {
  const disposition = asDownload ? "attachment" : "inline";
  const fileName = path.basename(filePath);
  const fallback = fileName.replace(/[^\x20-\x7E]|["\\;\r\n]/g, "_") || "download";
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encodeHeaderValue(fileName)}`;
}

function fileEtag(stat: fs.Stats): string {
  return `"${sha256Hex(Buffer.from(fileVersion(stat), "utf8"))}"`;
}

function ifNoneMatchMatches(value: string | null, etag: string): boolean {
  if (!value) return false;
  return value.split(",").some((candidate) => {
    const token = candidate.trim();
    return token === "*" || token === etag || token === `W/${etag}`;
  });
}

function streamFile(filePath: string, stat: fs.Stats, contentType: string, rangeHeader: string | null, asDownload = false, ifNoneMatch: string | null = null): Response {
  const image = contentType.startsWith("image/");
  const etag = image ? fileEtag(stat) : null;
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    // Next can gzip compressible route responses; file bytes, especially 206 ranges,
    // must be sent exactly as stored.
    "Cache-Control": image ? "private, max-age=0, must-revalidate" : "no-cache, no-transform",
    "Accept-Ranges": "bytes",
    "Content-Disposition": getContentDisposition(filePath, asDownload),
    "X-Content-Type-Options": "nosniff",
    ...(etag ? { ETag: etag } : {}),
  };
  if (etag && ifNoneMatchMatches(ifNoneMatch, etag)) return new Response(null, { status: 304, headers });
  // SVG is the only preview type a browser executes as a document. A
  // Repo-controlled SVG opened directly as a document must not execute script
  // in the Pi Web origin, where it could call any /api route. These headers do
  // not affect ordinary <img> embedding.
  if (contentType === "image/svg+xml") {
    headers["Content-Security-Policy"] =
      `default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; ${frameAncestorsDirective()}`;
    headers["Referrer-Policy"] = "no-referrer";
  }

  if (!rangeHeader) {
    return new Response(createFileBodyStream(filePath), {
      headers: {
        ...headers,
        "Content-Length": String(stat.size),
      },
    });
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
  if (!match || (!match[1] && !match[2])) {
    return new Response(null, {
      status: 416,
      headers: {
        ...headers,
        "Content-Range": `bytes */${stat.size}`,
      },
    });
  }

  let start = match[1] ? Number(match[1]) : 0;
  let end = match[2] ? Number(match[2]) : stat.size - 1;
  if (!match[1] && match[2]) {
    const suffixLength = Number(match[2]);
    start = Math.max(stat.size - suffixLength, 0);
    end = stat.size - 1;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || start >= stat.size) {
    return new Response(null, {
      status: 416,
      headers: {
        ...headers,
        "Content-Range": `bytes */${stat.size}`,
      },
    });
  }

  end = Math.min(end, stat.size - 1);
  const chunkSize = end - start + 1;
  return new Response(createFileBodyStream(filePath, { start, end }), {
    status: 206,
    headers: {
      ...headers,
      "Content-Length": String(chunkSize),
      "Content-Range": `bytes ${start}-${end}/${stat.size}`,
    },
  });
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function wrapDocxPreviewHtml(bodyHtml: string, fileName: string): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  :root { color-scheme: light; }
  html, body { margin: 0; min-height: 100%; background: #eef1f5; color: #171717; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; padding: 28px; }
  main {
    box-sizing: border-box;
    max-width: 840px;
    min-height: calc(100vh - 56px);
    margin: 0 auto;
    padding: 56px 64px;
    background: #fff;
    box-shadow: 0 8px 28px rgba(15, 23, 42, 0.14);
  }
  .file-title {
    margin: 0 0 28px;
    padding-bottom: 10px;
    border-bottom: 1px solid #e5e7eb;
    color: #6b7280;
    font: 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    word-break: break-word;
  }
  h1, h2, h3, h4, h5, h6 { line-height: 1.3; margin: 1.1em 0 0.45em; color: #111827; }
  p { margin: 0.65em 0; line-height: 1.7; }
  table { border-collapse: collapse; max-width: 100%; margin: 1em 0; }
  th, td { border: 1px solid #d1d5db; padding: 6px 9px; vertical-align: top; }
  img { max-width: 100%; height: auto; }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; }
  a { color: #2563eb; }
  @media (max-width: 720px) {
    body { padding: 0; background: #fff; }
    main { min-height: 100vh; padding: 28px 22px; box-shadow: none; }
  }
</style>
</head>
<body>
<main>
<div class="file-title">${escapeHtml(fileName)}</div>
${bodyHtml}
</main>
</body>
</html>`;
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  if (!isApiRequestAllowed(request)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }

  try {
    const { path: segments } = await params;
    const filePath = filePathFromApiSegments(segments);
    if (hasParentDirectorySegment(filePath)) return NextResponse.json({ error: "Invalid path" }, { status: 400 });
    if (hasWindowsStreamSegment(filePath)) return NextResponse.json({ error: "Access denied" }, { status: 403 });

    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(filePath);
    } catch {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    const gitEntry = stat.isDirectory() ? fs.lstatSync(path.join(filePath, ".git"), { throwIfNoEntry: false }) : undefined;
    if (stat.isDirectory() && !gitEntry) {
      const project = await resolveProject(filePath);
      if (project.isGit) {
        const physicalTarget = fs.realpathSync(filePath);
        const nested = (await listWorktrees(project.projectRoot)).find((candidate) => {
          if (candidate.isMain) return false;
          try { return isPathWithinRoots(fs.realpathSync(candidate.path), new Set([physicalTarget])); }
          catch { return true; }
        });
        if (nested) return NextResponse.json({ error: "Worktree parent removal refused: remove each registered worktree after its safety checks" }, { status: 409 });
      }
    }
    const worktree = gitEntry ? await linkedWorktreeForTrash(filePath) : null;
    if (gitEntry && !worktree) return NextResponse.json({ error: "Git checkout removal refused: the linked worktree could not be verified" }, { status: 409 });
    if (worktree) {
      try {
        const identity = await assertWorktreeRemovalSafe(worktree.cwd, worktree.path);
        if (request.signal.aborted) throw new Error("Worktree safety unknown: the request was cancelled");
        assertWorktreeDirectoryIdentity(filePath, identity);
      } catch (error) {
        return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 409 });
      }
    }
    await moveToSystemTrash(filePath);
    if (worktree) {
      try { await unregisterTrashedWorktree(worktree); }
      catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return NextResponse.json({ trashed: true, path: filePath, error: `Moved to trash, but the Git worktree registration was not removed: ${detail}` }, { status: 409 });
      }
    }
    return NextResponse.json({ trashed: true, path: filePath });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  try {
    const { path: segments } = await params;
    const filePath = filePathFromApiSegments(segments);
    if (hasParentDirectorySegment(filePath)) {
      return NextResponse.json({ error: "Invalid path" }, { status: 400 });
    }
    if (hasWindowsStreamSegment(filePath)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }
    const rawType = request.nextUrl.searchParams.get("type") ?? "list";
    const type = parseFileRequestType(rawType);
    if (!type) {
      return NextResponse.json({ error: "Invalid file request type" }, { status: 400 });
    }
    let stat: fs.Stats | undefined;
    try {
      stat = fs.statSync(filePath);
    } catch {
      if (type !== "watch") {
        return NextResponse.json({ error: "Not found" }, { status: 404 });
      }
    }

    if (type === "read") {
      if (!stat?.isFile()) {
        return NextResponse.json({ error: "Not a file" }, { status: 400 });
      }
      const imageMime = getImageMime(filePath);
      if (imageMime) {
        if (stat.size > IMAGE_PREVIEW_MAX_BYTES) {
          return NextResponse.json({ error: "Image too large (>10MB)" }, { status: 413 });
        }
        return streamFile(filePath, stat, imageMime, request.headers.get("range"), false, request.headers.get("if-none-match"));
      }
      const audioMime = getAudioMime(filePath);
      if (audioMime) {
        return streamFile(filePath, stat, audioMime, request.headers.get("range"), false, request.headers.get("if-none-match"));
      }
      const videoMime = getVideoMime(filePath);
      if (videoMime) {
        return streamFile(filePath, stat, videoMime, request.headers.get("range"), false, request.headers.get("if-none-match"));
      }
      const documentMime = getDocumentMime(filePath);
      if (documentMime) {
        return streamFile(filePath, stat, documentMime, request.headers.get("range"), false, request.headers.get("if-none-match"));
      }
      const rawOffset = request.nextUrl.searchParams.get("offset");
      if (rawOffset !== null && !/^\d+$/.test(rawOffset)) {
        return NextResponse.json({ error: "Invalid text preview offset" }, { status: 400 });
      }
      const offset = Number(rawOffset ?? 0);
      if (!Number.isSafeInteger(offset) || offset > stat.size) {
        return NextResponse.json({ error: "Invalid text preview offset" }, { status: 400 });
      }
      const chunk = readTextPreviewChunk(filePath, stat.size, offset);
      const language = getLanguage(filePath);
      return NextResponse.json({
        ...chunk,
        language,
        size: stat.size,
        version: fileVersion(stat),
        sha256: chunk.edit?.editable ? chunk.edit.sha256 : undefined,
        // A binary file or a non-round-trippable encoding must never be sent
        // into the text editor. The legacy fallback remains for later chunks.
        editable: !chunk.binary && (offset === 0 || !isBinaryTextFile(filePath))
          && (chunk.edit?.editable ?? true),
      });
    }

    if (type === "download") {
      if (!stat?.isFile()) {
        return NextResponse.json({ error: "Not a file" }, { status: 400 });
      }
      const mime = getImageMime(filePath) || getAudioMime(filePath) || getVideoMime(filePath) || getDocumentMime(filePath) || "application/octet-stream";
      return streamFile(filePath, stat, mime, request.headers.get("range"), true, request.headers.get("if-none-match"));
    }

    if (type === "meta") {
      if (!stat?.isFile()) {
        return NextResponse.json({ error: "Not a file" }, { status: 400 });
      }
      const imageMime = getImageMime(filePath);
      const audioMime = getAudioMime(filePath);
      const videoMime = getVideoMime(filePath);
      const documentMime = getDocumentMime(filePath);
      return NextResponse.json({
        size: stat.size,
        language: getLanguage(filePath),
        mime: imageMime || audioMime || videoMime || documentMime || "text/plain",
        previewKind: documentPreviewKind(filePath),
      });
    }

    if (type === "preview") {
      if (!stat?.isFile()) {
        return NextResponse.json({ error: "Not a file" }, { status: 400 });
      }
      if (getFileExt(filePath) !== "docx") {
        return NextResponse.json({ error: "Preview not available for this file type" }, { status: 400 });
      }
      if (stat.size > DOCX_PREVIEW_MAX_BYTES) {
        return NextResponse.json({ error: "DOCX too large for preview (>10MB)" }, { status: 413 });
      }

      const mammoth = await import("mammoth");
      const result = await mammoth.convertToHtml(
        { path: filePath },
        {
          externalFileAccess: false,
          convertImage: mammoth.images.dataUri,
        }
      );
      const html = wrapDocxPreviewHtml(result.value, path.basename(filePath));
      return new Response(html, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-cache",
          "Content-Security-Policy": `default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; ${frameAncestorsDirective()}`,
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    if (type === "watch") {
      if (stat && !stat.isFile()) {
        return NextResponse.json({ error: "Not a file" }, { status: 400 });
      }
      const fileWatchHighWaterMarkBytes = 256 * 1024;
      let watcher: fs.FSWatcher | null = null;
      let lastMtimeMs = stat?.mtimeMs ?? 0;
      let lastCtimeMs = stat?.ctimeMs ?? 0;
      let lastIno = stat?.ino ?? 0;
      let lastSize = stat?.size ?? 0;
      let lastExists = stat !== undefined;
      let stopWatch: (closeController: boolean) => void = () => {};
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const diagnostic: ReaderStreamDiagnostic = {
            kind: "file-watch",
            sessionId: null,
            holder: null,
            openedAt: Date.now(),
            connectedAt: null,
            lastWriteAt: null,
            droppedEvents: 0,
            queuedBytes: 0,
          };
          let unregister = () => {};
          let closed = false;
          const writer = createReaderStreamWriter(
            controller,
            diagnostic,
            () => cleanup("error"),
            () => cleanup(true),
          );
          const onAbort = () => cleanup(true);
          const cleanup = (closeController: boolean | "error" = true) => {
            if (closed) return;
            closed = true;
            request.signal.removeEventListener("abort", onAbort);
            const current = watcher;
            watcher = null;
            try { current?.close(); } catch { /* already closed */ }
            try {
              if (closeController === "error") controller.error(new Error("Reader file watch stream shutting down"));
              else if (closeController) controller.close();
            } catch { /* already closed */ }
            finally { unregister(); }
          };
          stopWatch = cleanup;
          unregister = registerReaderStreamCloser(cleanup, diagnostic);
          if (request.signal.aborted) {
            cleanup(true);
            return;
          }
          request.signal.addEventListener("abort", onAbort, { once: true });
          const send = (eventName: string, data: Record<string, unknown>) => {
            if (closed) return;
            const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
            try { writer.write(payload); } catch { cleanup(false); }
          };
          try {
            const watchedDirectory = path.dirname(filePath);
            watcher = fs.watch(watchDirectory(watchedDirectory), (_eventType, changedName) => {
              if (closed) return;
              if (
                changedName != null
                && !samePath(path.join(watchedDirectory, changedName.toString()), filePath)
              ) return;
              try {
                const s = fs.statSync(filePath);
                // Some platforms emit watch events for file reads/attribute
                // access. Ignore those or the client's refresh read loops.
                if (
                  lastExists
                  && s.mtimeMs === lastMtimeMs
                  && s.ctimeMs === lastCtimeMs
                  && s.ino === lastIno
                  && s.size === lastSize
                ) return;
                lastExists = true;
                lastMtimeMs = s.mtimeMs;
                lastCtimeMs = s.ctimeMs;
                lastIno = s.ino;
                lastSize = s.size;
                send("change", { mtime: s.mtime.toISOString(), size: s.size });
              } catch {
                if (!lastExists) return;
                lastExists = false;
                send("change", { mtime: new Date().toISOString(), size: 0 });
              }
            });
            if (closed) {
              try { watcher.close(); } catch { /* already closed */ }
              watcher = null;
              return;
            }
            watcher.on("error", () => cleanup(true));
            // The client snapshots only after this event, so emit it after the
            // watcher exists to avoid dropping changes between those steps.
            send("connected", { filePath });
            if (!writer.flush() || closed) return;
          } catch {
            send("error", { message: "Failed to watch file" });
            if (!closed) writer.flush();
            if (!closed) cleanup(true);
          }
        },
        cancel() {
          stopWatch(false);
        },
      }, {
        highWaterMark: fileWatchHighWaterMarkBytes,
        size: (chunk) => chunk.byteLength,
      });
      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        },
      });
    }

    // type === "list"
    if (!stat?.isDirectory()) {
      return NextResponse.json({ error: "Not a directory" }, { status: 400 });
    }

    // Avoid per-entry stat calls for normal files and directories. Symlinks and
    // filesystems without directory type information use the stat fallback.
    // Only apply optional user filter when the client explicitly sends params
    // (stock FileExplorer does not) — keeps list behavior identical to upstream.
    const sp = request.nextUrl.searchParams;
    const applyUserFilter =
      sp.has("hideGitIgnored") || sp.has("hideDot") || sp.has("hideNames") || sp.has("hideExts") || sp.has("hideFolders");
    const userFilter: ExplorerFilterSettings | null = applyUserFilter
      ? explorerFilterFromSearchParams(sp)
      : null;
    // Sort settings from the client (defaults keep the upstream order).
    const sortBy: ExplorerFilterSettings["sortBy"] =
      sp.get("sortBy") === "modified" ? "modified" : "name";
    const sortOrder: ExplorerFilterSettings["sortOrder"] =
      sp.get("sortOrder") === "desc" ? "desc" : "asc";
    const dirents = fs.readdirSync(filePath, { withFileTypes: true });
    const isVisible = await getFileTreeVisibility(filePath, dirents.map((d) => d.name), userFilter?.hideGitIgnored === true, applyUserFilter);
    const entries = dirents
      .filter((d) => isVisible(d.name))
      .flatMap((d) => {
        const full = path.join(filePath, d.name);
        const isDir = resolveDirentIsDirectory(d, full);
        if (isDir === null) return [];
        if (userFilter && shouldHideEntry(d.name, isDir, userFilter)) return [];
        // Only stat when the user explicitly sorts by modified time (keeps the
        // default path free of per-entry stat calls).
        const modified =
          sortBy === "modified"
            ? (() => { try { return fs.statSync(full).mtime.toISOString(); } catch { return ""; } })()
            : "";
        return [{ name: d.name, isDir, size: 0, modified, ...(d.isSymbolicLink() ? { isSymlink: true } : {}) }];
      })
      .sort((a, b) => compareExplorerEntries(a, b, sortBy, sortOrder));

    return NextResponse.json({
      entries,
      path: filePath,
    });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
