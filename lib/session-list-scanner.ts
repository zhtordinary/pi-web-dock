// Cache session-list metadata without building the SDK's unused allMessagesText.
// Normal listings rescan only new/changed files; summary listings reuse whatever
// the index already holds and fall back to header/stat metadata for the files
// that changed, which a later normal listing hydrates. A file that only grew
// since its last scan is parsed from where that scan stopped (#1259).
// ponytail: size/mtime fingerprints miss same-size edits with restored mtime,
// and the resume check compares only the inode, the header line and the bytes
// before the resume offset: an in-place edit that keeps all three (same-length,
// same inode), then an append, reads as an append, and the stale row persists
// across later appends until a change that does not grow the file, or replaces
// it, forces a full read. Use content hashes if detecting those edits becomes
// necessary.
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { lstat, open, readdir, stat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { findPiSubagentSessionPaths } from "./session-child-tree";
import { sessionStorageTransitionIdle } from "../bin/session-lifecycle-lease.cjs";
import { readSessionRecap, type SessionRecapSummary } from "./session-recap";
import { isContinuationPrompt, textContent } from "./user-question";

export interface ScannedSessionActivityMetadata {
	modelName?: string;
	lastUserMessage?: string;
	lastAskedAt?: string;
	lastRecap?: SessionRecapSummary;
	hasErrorTail?: boolean;
}

export interface ScannedSessionInfo {
	path: string;
	id: string;
	cwd: string;
	name?: string;
	created: Date;
	modified: Date;
	messageCount: number;
	firstMessage: string;
	parentSessionPath?: string;
	contextSourceSessionId?: string;
	/** True when only header/stat metadata was available for this listing. */
	detailsPending?: boolean;
}

type Fingerprint = Pick<import("node:fs").Stats, "size" | "mtimeMs" | "ctimeMs" | "dev" | "ino">;

function fingerprintOf({ size, mtimeMs, ctimeMs, dev, ino }: Fingerprint): Fingerprint {
	return { size, mtimeMs, ctimeMs, dev, ino };
}

function sameIdentity(a: Fingerprint, b: Fingerprint): boolean {
	return a.dev === b.dev && a.ino === b.ino;
}

function sameFingerprint(a: Fingerprint, b: Fingerprint): boolean {
	return sameIdentity(a, b) && a.ctimeMs === b.ctimeMs && a.mtimeMs === b.mtimeMs && a.size === b.size;
}

function storedFingerprint(value: RawEntry): Fingerprint | undefined {
	const { size, mtimeMs, ctimeMs, dev, ino } = value;
	if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0
		|| typeof mtimeMs !== "number" || !Number.isFinite(mtimeMs)
		|| typeof ctimeMs !== "number" || !Number.isFinite(ctimeMs)
		|| typeof dev !== "number" || !Number.isFinite(dev)
		|| typeof ino !== "number" || !Number.isFinite(ino)) return undefined;
	return { size, mtimeMs, ctimeMs, dev, ino };
}

const SUMMARY_HEADER_MAX_BYTES = 64 * 1024;

/**
 * Where the next scan of a file that only grew picks up. `offset` is just past
 * the last newline-terminated line parsed; the row's own name, count and first
 * message are the running totals (a scan that counted an unterminated last line
 * keeps no resume point). `check` hashes the header line, [0, headerEnd), with
 * the RESUME_SAMPLE_BYTES before `offset`: a rewrite in place fails it. `ino`
 * catches a file replaced by a rename (sed -i, editors, git checkout, a backup
 * restored), whatever its bytes.
 */
interface ResumePoint {
	ino: number;
	offset: number;
	headerEnd: number;
	check: string;
	/** False while no user message had text: the row shows "(no messages)". */
	hasFirstMessage: boolean;
	lastActivityTime?: number;
}

interface IndexEntry {
	fp: Fingerprint;
	info: ScannedSessionInfo;
	resume?: ResumePoint;
}

interface ActivityIndexEntry {
	fp: Fingerprint;
	activity: ScannedSessionActivityMetadata;
}

interface ScannedFileResult {
	info: ScannedSessionInfo;
	resume?: ResumePoint;
	activity?: ScannedSessionActivityMetadata;
}

type RawEntry = Record<string, unknown>;

function isRecord(value: unknown): value is RawEntry {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Keep v2 compatible with sibling channels sharing pi-web-session-index.json;
// activity tail metadata persists separately in pi-web-session-activity-index.json.
const INDEX_FORMAT_VERSION = 2;
const ACTIVITY_INDEX_FORMAT_VERSION = 1;
/** A trailing throttle: a run's rescans rewrite the index once per window. */
const INDEX_PERSIST_DELAY_MS = 5_000;
const RESUME_SAMPLE_BYTES = 512;
const NEWLINE = Buffer.from("\n");

declare global {
	var __piWebScanIndex: Map<string, IndexEntry> | undefined;
	var __piWebScanIndexFormatVersion: number | undefined;
	var __piWebScanIndexLoaded: boolean | undefined;
	var __piWebScanIndexSave: PendingIndexSave | undefined;
	var __piWebActivityIndex: Map<string, ActivityIndexEntry> | undefined;
	var __piWebActivityIndexLoaded: boolean | undefined;
	var __piWebActivityIndexDirtyPath: string | undefined;
}

/** A queued index write: where it goes and what, both fixed by the last scan that changed it. */
interface PendingIndexSave {
	path: string;
	entries: Array<[string, IndexEntry]>;
	timer: NodeJS.Timeout;
}

function parseLine(line: string): RawEntry | null {
	if (!line.trim()) return null;
	try {
		const entry = JSON.parse(line) as RawEntry;
		return entry && typeof entry === "object" ? entry : null;
	} catch {
		return null;
	}
}

function isSessionId(id: unknown): id is string {
	return typeof id === "string" && id.trim() !== "";
}

async function isUnbundledFile(filePath: string, fp: Fingerprint): Promise<boolean> {
	const named = await lstat(filePath);
	if (!named.isFile() || !sameFingerprint(fp, named)) return false;
	return lstat(filePath.slice(0, -".jsonl".length)).then(
		() => false,
		(error: NodeJS.ErrnoException) => error.code === "ENOENT",
	);
}

async function readSessionHeaderSummary(filePath: string, residueFingerprint?: Fingerprint): Promise<{ header?: RawEntry; headerlessMetadata?: true }> {
	let handle: FileHandle | undefined;
	try {
		handle = await open(filePath, "r");
		const buffer = Buffer.allocUnsafe(SUMMARY_HEADER_MAX_BYTES);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		const source = buffer.subarray(0, bytesRead).toString("utf8");
		for (const line of source.split("\n")) {
			const entry = parseLine(line.replace(/\r$/, ""));
			if (!entry) continue;
			if (entry.type === "session") return { header: entry };
			// A late plan-state append can recreate a moved path without any session identity.
			if (residueFingerprint && bytesRead === residueFingerprint.size && source.indexOf("\n") === source.length - 1
				&& entry.type === "custom" && entry.customType === "plan-mode-state" && isSessionId(entry.id)
				&& (entry.parentId === null || typeof entry.parentId === "string")
				&& typeof entry.timestamp === "string" && Number.isFinite(Date.parse(entry.timestamp)) && isRecord(entry.data)
				&& sameFingerprint(residueFingerprint, await handle.stat()) && await isUnbundledFile(filePath, residueFingerprint)) {
				return { headerlessMetadata: true };
			}
			break;
		}
		return {};
	} catch {
		return {};
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

function hasMatchingFingerprint(
	cached: IndexEntry | undefined,
	fingerprint: Fingerprint,
): cached is IndexEntry {
	return cached !== undefined && sameFingerprint(cached.fp, fingerprint);
}

/** Only a file larger than at its last scan may resume where that scan stopped. */
function hasGrown(cached: IndexEntry | undefined, fingerprint: Fingerprint): cached is IndexEntry {
	return Boolean(
		cached?.resume
		&& sameIdentity(cached.fp, fingerprint)
		&& fingerprint.size > cached.fp.size
		&& fingerprint.size >= cached.resume.offset,
	);
}

export type ScannedSessionIdentity = Pick<ScannedSessionInfo, "path" | "id" | "parentSessionPath" | "contextSourceSessionId">
	& Partial<Pick<ScannedSessionInfo, "cwd">>;

function sessionIdentity(path: string, header?: RawEntry): ScannedSessionIdentity | undefined {
	if (!header || !isSessionId(header.id)) return undefined;
	return {
		path, id: header.id,
		cwd: typeof header.cwd === "string" ? header.cwd : undefined,
		parentSessionPath: typeof header.parentSession === "string" ? header.parentSession : undefined,
		contextSourceSessionId: typeof header.contextSourceSessionId === "string" ? header.contextSourceSessionId.trim() || undefined : undefined,
	};
}

/** Build a session row from the header alone, without parsing the transcript. */
function deferredSessionInfo(filePath: string, fingerprint: Fingerprint, header?: RawEntry): ScannedSessionInfo | null {
	if (
		!header
		|| !isSessionId(header.id)
		|| typeof header.cwd !== "string"
		|| typeof header.timestamp !== "string"
	) return null;

	const created = new Date(header.timestamp);
	if (!Number.isFinite(created.getTime())) return null;

	return {
		path: filePath,
		id: header.id,
		cwd: header.cwd,
		created,
		modified: new Date(fingerprint.mtimeMs),
		messageCount: 0,
		firstMessage: "",
		...(typeof header.parentSession === "string" ? { parentSessionPath: header.parentSession } : {}),
		...(typeof header.contextSourceSessionId === "string" && header.contextSourceSessionId.trim()
			? { contextSourceSessionId: header.contextSourceSessionId.trim() }
			: {}),
		detailsPending: true,
	};
}

function extractTextContent(message: RawEntry): string {
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(block): block is { type: string; text: string } =>
				!!block &&
				typeof block === "object" &&
				(block as RawEntry).type === "text" &&
				typeof (block as RawEntry).text === "string",
		)
		.map((block) => block.text)
		.join(" ");
}

function activityTimeOf(entry: RawEntry): number | undefined {
	const message = entry.message as RawEntry | undefined;
	if (
		!message ||
		typeof message.role !== "string" ||
		!("content" in message) ||
		(message.role !== "user" && message.role !== "assistant")
	) {
		return undefined;
	}
	if (typeof message.timestamp === "number") return message.timestamp;
	const t = new Date(entry.timestamp as string).getTime();
	return Number.isNaN(t) ? undefined : t;
}

interface SessionHeader {
	id: string;
	cwd: string;
	created: Date;
	parentSessionPath?: string;
	contextSourceSessionId?: string;
	/** NaN unless the header's timestamp is a string. */
	time: number;
	/** The header line and its newline, kept when a later scan may resume. */
	head?: Buffer;
}

interface ScanTotals {
	name?: string;
	messageCount: number;
	firstMessage: string;
	lastActivityTime?: number;
	modelName?: string;
	lastUserMessage?: string;
	lastAskedAt?: string;
	lastRecap?: SessionRecapSummary;
	hasErrorTail?: boolean;
}

function readHeader(entry: RawEntry, head: Buffer | undefined): SessionHeader | null {
	if (!isSessionId(entry.id)) return null;
	return {
		id: entry.id,
		cwd: typeof entry.cwd === "string" ? entry.cwd : "",
		created: new Date(entry.timestamp as string),
		parentSessionPath: typeof entry.parentSession === "string" ? entry.parentSession : undefined,
		contextSourceSessionId:
			typeof entry.contextSourceSessionId === "string" && entry.contextSourceSessionId.trim()
				? entry.contextSourceSessionId.trim()
				: undefined,
		time: typeof entry.timestamp === "string" ? new Date(entry.timestamp).getTime() : NaN,
		// A resumed scan rebuilds the header from the row.
		head: typeof entry.timestamp === "string" ? head : undefined,
	};
}

// Uses the SDK's buildSessionInfo() semantics for displayed metadata, and folds
// the lightweight activity tail fields in the same pass so cold listings avoid
// re-parsing session JSONL files. Any rule change must bump INDEX_FORMAT_VERSION.
function foldEntry(totals: ScanTotals, entry: RawEntry): void {
	if (entry.type === "session_info") {
		totals.name =
			typeof entry.name === "string" && entry.name.trim()
				? entry.name.trim()
				: undefined;
		return;
	}
	if (entry.type === "model_change" && typeof entry.modelId === "string" && entry.modelId.trim()) {
		const provider = typeof entry.provider === "string" ? entry.provider.trim() : "";
		totals.modelName = provider ? `${provider}/${entry.modelId.trim()}` : entry.modelId.trim();
		return;
	}
	if (entry.type === "custom") {
		if (entry.customType === "pi-web:subagent" && isRecord(entry.data)) {
			const model = entry.data.model;
			if (typeof model === "string" && model.trim()) totals.modelName = model.trim();
		}
		const recap = readSessionRecap(entry);
		if (recap) totals.lastRecap = recap;
		return;
	}
	if (entry.type !== "message") return;
	totals.messageCount++;

	const activityTime = activityTimeOf(entry);
	if (typeof activityTime === "number") {
		totals.lastActivityTime = Math.max(totals.lastActivityTime ?? 0, activityTime);
	}

	const message = isRecord(entry.message) ? entry.message : undefined;
	if (!message) return;

	totals.hasErrorTail = message.role === "assistant" && message.stopReason === "error";
	if (message.role === "assistant") {
		const provider = typeof message.provider === "string" ? message.provider.trim() : "";
		const model = typeof message.model === "string" ? message.model.trim() : "";
		if (model) totals.modelName = provider ? `${provider}/${model}` : model;
		return;
	}
	if (message.role !== "user") return;
	if (!totals.firstMessage && "content" in message) {
		totals.firstMessage = extractTextContent(message);
	}
	const userText = textContent(message.content);
	if (userText && !isContinuationPrompt(userText)) {
		totals.lastUserMessage = userText;
		totals.lastAskedAt = typeof entry.timestamp === "string" ? entry.timestamp : undefined;
	}
}

function sampleCheck(head: Buffer, tail: Buffer): string {
	return createHash("sha1").update(head).update(tail).digest("base64");
}

/** Drop leading parts not needed for the last RESUME_SAMPLE_BYTES of `parts`. */
function keepLastBytes(parts: Buffer[]): Buffer[] {
	let total = 0;
	for (const part of parts) total += part.length;
	let first = 0;
	while (first < parts.length - 1 && total - parts[first].length >= RESUME_SAMPLE_BYTES) {
		total -= parts[first].length;
		first++;
	}
	return first > 0 ? parts.slice(first) : parts;
}

/**
 * One newline-free run of bytes split into lines as the scan's readline read
 * did on Node 22: \r\n and a lone \r end a line. U+2028 and U+2029, which
 * JSON.stringify leaves raw and Node 24's readline splits on, stay inside the
 * line, as pi's own loader keeps them.
 */
function linesOf(bytes: Buffer): string[] {
	const text = bytes.toString("utf8");
	return text.includes("\r") ? text.split("\r") : [text];
}

interface LineScan {
	/** Just past the last newline read. */
	offset: number;
	/** The RESUME_SAMPLE_BYTES before `offset` (fewer near the start). */
	sample: Buffer;
	/** The bytes after the last newline: a line its writer may still be appending. */
	rest: Buffer;
}

/**
 * Hand each newline-terminated line from `start` on to `onLine`, with the
 * offset just past its newline. Returns null when `onLine` returns false.
 */
async function readLines(
	filePath: string,
	start: number,
	sample: Buffer,
	onLine: (bytes: Buffer, end: number) => boolean,
): Promise<LineScan | null> {
	let offset = start;
	let pending: Buffer[] = [];
	// The bytes read up to `offset`, as views, trimmed to what the sample needs
	// once per chunk (not per line: a full scan of short lines stays as fast).
	let read = [sample];
	for await (const chunk of createReadStream(filePath, { start }) as AsyncIterable<Buffer>) {
		let newline = chunk.indexOf(0x0a);
		if (newline === -1) {
			pending.push(chunk);
			continue;
		}
		const carried = pending;
		let lineStart = 0;
		while (newline !== -1) {
			const piece = chunk.subarray(lineStart, newline);
			const bytes = pending.length > 0 ? Buffer.concat([...pending, piece]) : piece;
			pending = [];
			offset += bytes.length + 1;
			if (!onLine(bytes, offset)) return null;
			lineStart = newline + 1;
			newline = chunk.indexOf(0x0a, lineStart);
		}
		read = keepLastBytes([...read, ...carried, chunk.subarray(0, lineStart)]);
		if (lineStart < chunk.length) pending.push(chunk.subarray(lineStart));
	}
	const joined = Buffer.concat(read);
	return {
		offset,
		sample: joined.subarray(Math.max(0, joined.length - RESUME_SAMPLE_BYTES)),
		rest: Buffer.concat(pending),
	};
}

/**
 * The header line and the bytes before the resume offset, when they still hash
 * to the resume point's check; null sends the caller to a full scan.
 */
async function readResumeSample(
	filePath: string,
	resume: ResumePoint,
): Promise<{ head: Buffer; tail: Buffer } | null> {
	const handle = await open(filePath, "r");
	try {
		const tailStart = Math.max(0, resume.offset - RESUME_SAMPLE_BYTES);
		const head = Buffer.alloc(resume.headerEnd);
		const tail = Buffer.alloc(resume.offset - tailStart);
		const headRead = await handle.read(head, 0, head.length, 0);
		const tailRead = await handle.read(tail, 0, tail.length, tailStart);
		if (headRead.bytesRead !== head.length || tailRead.bytesRead !== tail.length) return null;
		return sampleCheck(head, tail) === resume.check ? { head, tail } : null;
	} finally {
		await handle.close();
	}
}

/**
 * Scan a session file for its row, from where `previous` stopped when the
 * file only grew since and its sampled prefix is unchanged, else from byte 0.
 * Either way the row is the one a full read of the file gives.
 */
async function scanSessionFile(
	filePath: string,
	previous?: IndexEntry,
	previousActivity?: ScannedSessionActivityMetadata,
): Promise<ScannedFileResult | null> {
	try {
		const stats = await stat(filePath);
		const resumed = previous?.resume && previous.resume.ino === stats.ino
			? await readResumeSample(filePath, previous.resume)
			: null;
		let header: SessionHeader | null = null;
		let headerEnd = 0;
		let start = 0;
		let sample: Buffer = Buffer.alloc(0);
		const totals: ScanTotals = { messageCount: 0, firstMessage: "" };
		const hasActivityBase = !resumed || previousActivity !== undefined;
		if (previous?.resume && resumed) {
			const { info, resume } = previous;
			start = resume.offset;
			sample = resumed.tail;
			header = {
				id: info.id,
				cwd: info.cwd,
				created: new Date(info.created.getTime()),
				parentSessionPath: info.parentSessionPath,
				contextSourceSessionId: info.contextSourceSessionId,
				time: info.created.getTime(),
				head: resumed.head,
			};
			headerEnd = resume.headerEnd;
			totals.name = info.name;
			totals.messageCount = info.messageCount;
			totals.firstMessage = resume.hasFirstMessage ? info.firstMessage : "";
			totals.lastActivityTime = resume.lastActivityTime;
			if (previousActivity) {
				totals.modelName = previousActivity.modelName;
				totals.lastUserMessage = previousActivity.lastUserMessage;
				totals.lastAskedAt = previousActivity.lastAskedAt;
				totals.lastRecap = previousActivity.lastRecap;
				totals.hasErrorTail = previousActivity.hasErrorTail;
			}
		}

		let restCounted = false;
		const parseLines = (bytes: Buffer, end: number | null): boolean => {
			for (const line of linesOf(bytes)) {
				const entry = parseLine(line);
				if (!entry) continue;
				if (end === null) restCounted = true;
				if (!header) {
					if (entry.type !== "session") return false;
					// Only a header on the file's first line is sampled for resuming.
					const firstLine = end !== null && end === bytes.length + 1;
					header = readHeader(entry, firstLine ? Buffer.concat([bytes, NEWLINE]) : undefined);
					if (!header) return false;
					headerEnd = firstLine ? end : 0;
					continue;
				}
				foldEntry(totals, entry);
			}
			return true;
		};

		const scan = await readLines(filePath, start, sample, parseLines);
		// The unterminated rest counts for this listing, as it did when the scan
		// read lines with readline; a resume point is kept only when it changed nothing.
		if (!scan || (scan.rest.length > 0 && !parseLines(scan.rest, null))) return null;
		if (!header) return null;
		const { id, cwd, created, parentSessionPath, contextSourceSessionId, time, head } = header;

		const modified =
			typeof totals.lastActivityTime === "number" && totals.lastActivityTime > 0
				? new Date(totals.lastActivityTime)
				: !Number.isNaN(time)
					? new Date(time)
					: stats.mtime;

		return {
			info: {
				path: filePath,
				id,
				cwd,
				name: totals.name,
				parentSessionPath,
				...(contextSourceSessionId ? { contextSourceSessionId } : {}),
				created,
				modified,
				messageCount: totals.messageCount,
				firstMessage: totals.firstMessage || "(no messages)",
			},
			...(hasActivityBase ? {
				activity: {
					...(totals.modelName ? { modelName: totals.modelName } : {}),
					...(totals.lastUserMessage ? { lastUserMessage: totals.lastUserMessage } : {}),
					...(totals.lastAskedAt ? { lastAskedAt: totals.lastAskedAt } : {}),
					...(totals.lastRecap ? { lastRecap: totals.lastRecap } : {}),
					hasErrorTail: totals.hasErrorTail === true,
				},
			} : {}),
			// An inode of 0 (no stable one on this filesystem) never resumes.
			resume: head && headerEnd > 0 && !restCounted && stats.ino > 0
				? {
					ino: stats.ino,
					offset: scan.offset,
					headerEnd,
					check: sampleCheck(head, scan.sample),
					hasFirstMessage: totals.firstMessage !== "",
					...(totals.lastActivityTime !== undefined ? { lastActivityTime: totals.lastActivityTime } : {}),
				}
				: undefined,
		};
	} catch {
		return null;
	}
}

export async function scanSessionFileInfo(
	filePath: string,
): Promise<ScannedSessionInfo | null> {
	return (await scanSessionFile(filePath))?.info ?? null;
}

interface SessionFileInventory {
	files: string[];
	complete: boolean;
	isCurrent(): Promise<boolean>;
}

const inventories = new Map<string, SessionFileInventory>();
const inventoryReads = new Map<string, Promise<SessionFileInventory>>();

async function directoryVersion(path: string): Promise<string | null> {
	try {
		const stats = await stat(path, { bigint: true });
		if (!stats.isDirectory()) throw new Error("Session storage member is not a directory");
		return `${stats.dev}:${stats.ino}:${stats.mtimeNs}:${stats.ctimeNs}`;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

async function enumerateSessionFiles(sessionsDir: string): Promise<SessionFileInventory> {
	const directories = new Map<string, string | null>();
	let complete = true;
	const readDirectory = async (path: string): Promise<Dirent[]> => {
		try {
			const before = await directoryVersion(path);
			directories.set(path, before);
			if (before === null && path === sessionsDir) return [];
			return await readdir(path, { withFileTypes: true });
		} catch {
			complete = false;
			return [];
		}
	};
	const files: string[] = [];
	for (const project of await readDirectory(sessionsDir)) {
		if (!project.isDirectory() && !project.isSymbolicLink()) continue;
		const path = join(sessionsDir, project.name);
		for (const entry of await readDirectory(path)) {
			const member = join(path, entry.name);
			if (entry.name.endsWith(".jsonl")) files.push(member);
			else if (entry.isDirectory() && entry.name !== "subagent-artifacts") {
				files.push(...await findPiSubagentSessionPaths(`${member}.jsonl`, readDirectory));
			}
		}
	}
	return {
		files: [...new Set(files)],
		complete,
		async isCurrent() {
			let current = complete;
			await runPool([...directories], async ([path, version]) => {
				if (current && await directoryVersion(path).catch(() => undefined) !== version) current = false;
			});
			return current;
		},
	};
}

function readFileInventory(sessionsDir: string): Promise<SessionFileInventory> {
	const pending = inventoryReads.get(sessionsDir);
	if (pending) return pending;
	const read = (async () => {
		const cached = inventories.get(sessionsDir);
		if (cached && await cached.isCurrent()) return cached;
		const fresh = await enumerateSessionFiles(sessionsDir);
		inventories.delete(sessionsDir);
		if (fresh.complete) inventories.set(sessionsDir, fresh);
		if (inventories.size > 4) {
			const oldest = inventories.keys().next().value;
			if (oldest !== undefined) inventories.delete(oldest);
		}
		return fresh;
	})().finally(() => inventoryReads.delete(sessionsDir));
	inventoryReads.set(sessionsDir, read);
	return read;
}

const MAX_CONCURRENT_SCANS = 10;

async function runPool<T>(items: T[], worker: (item: T) => Promise<void>) {
	let next = 0;
	const inFlight = new Set<Promise<void>>();
	while (next < items.length || inFlight.size > 0) {
		while (next < items.length && inFlight.size < MAX_CONCURRENT_SCANS) {
			const item = items[next++];
			const task = worker(item).finally(() => inFlight.delete(task));
			inFlight.add(task);
		}
		if (inFlight.size > 0) await Promise.race(inFlight);
	}
}

function ensureIndexFormat(): void {
	if (globalThis.__piWebScanIndexFormatVersion === INDEX_FORMAT_VERSION) return;
	globalThis.__piWebScanIndex?.clear();
	globalThis.__piWebScanIndex = new Map();
	globalThis.__piWebScanIndexFormatVersion = INDEX_FORMAT_VERSION;
	globalThis.__piWebScanIndexLoaded = undefined;
	globalThis.__piWebScanIndexSave = undefined;
}

function getIndex(): Map<string, IndexEntry> {
	ensureIndexFormat();
	if (!globalThis.__piWebScanIndex) globalThis.__piWebScanIndex = new Map();
	return globalThis.__piWebScanIndex;
}

function indexFilePath(agentDir = getAgentDir()): string {
	return join(agentDir, "pi-web-session-index.json");
}

/** A persisted resume point, or undefined when it is missing or malformed (the entry stays). */
function readResumePoint(value: unknown): ResumePoint | undefined {
	if (!isRecord(value)) return undefined;
	const { ino, offset, headerEnd, check, hasFirstMessage, lastActivityTime } = value;
	if (
		typeof ino !== "number" || !Number.isFinite(ino) || ino <= 0 ||
		typeof headerEnd !== "number" || !Number.isSafeInteger(headerEnd) || headerEnd <= 0 ||
		typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < headerEnd ||
		typeof check !== "string" ||
		typeof hasFirstMessage !== "boolean" ||
		(lastActivityTime !== undefined && (typeof lastActivityTime !== "number" || !Number.isFinite(lastActivityTime)))
	) return undefined;
	return {
		ino,
		offset,
		headerEnd,
		check,
		hasFirstMessage,
		...(lastActivityTime !== undefined ? { lastActivityTime } : {}),
	};
}

function readPersistedRecap(value: unknown): SessionRecapSummary | undefined | null {
	if (value === undefined) return undefined;
	if (!isRecord(value) || typeof value.recap !== "string" || !value.recap) return null;
	if (value.title !== undefined && typeof value.title !== "string") return null;
	if (value.completedAt !== undefined && (typeof value.completedAt !== "number" || !Number.isFinite(value.completedAt))) return null;
	let tasks: SessionRecapSummary["tasks"];
	if (value.tasks !== undefined) {
		if (!Array.isArray(value.tasks)) return null;
		tasks = [];
		for (const rawTask of value.tasks) {
			if (
				!isRecord(rawTask) ||
				typeof rawTask.title !== "string" ||
				!rawTask.title ||
				(rawTask.status !== "active" && rawTask.status !== "completed" && rawTask.status !== "paused" && rawTask.status !== "blocked")
			) return null;
			tasks.push({ title: rawTask.title, status: rawTask.status });
		}
	}
	return {
		recap: value.recap,
		...(value.title !== undefined ? { title: value.title } : {}),
		...(tasks !== undefined ? { tasks } : {}),
		...(value.completedAt !== undefined ? { completedAt: value.completedAt } : {}),
	};
}

function readPersistedActivity(value: unknown): ScannedSessionActivityMetadata | null {
	if (!isRecord(value)) return null;
	if (
		(value.modelName !== undefined && typeof value.modelName !== "string") ||
		(value.lastUserMessage !== undefined && typeof value.lastUserMessage !== "string") ||
		(value.lastAskedAt !== undefined && typeof value.lastAskedAt !== "string") ||
		(value.hasErrorTail !== undefined && typeof value.hasErrorTail !== "boolean")
	) return null;
	const lastRecap = readPersistedRecap(value.lastRecap);
	if (lastRecap === null) return null;
	return {
		...(value.modelName !== undefined ? { modelName: value.modelName } : {}),
		...(value.lastUserMessage !== undefined ? { lastUserMessage: value.lastUserMessage } : {}),
		...(value.lastAskedAt !== undefined ? { lastAskedAt: value.lastAskedAt } : {}),
		...(lastRecap !== undefined ? { lastRecap } : {}),
		hasErrorTail: value.hasErrorTail === true,
	};
}

function getActivityIndex(): Map<string, ActivityIndexEntry> {
	if (!globalThis.__piWebActivityIndex) globalThis.__piWebActivityIndex = new Map();
	return globalThis.__piWebActivityIndex;
}

function activityIndexFilePath(agentDir = getAgentDir()): string {
	return join(agentDir, "pi-web-session-activity-index.json");
}

function loadPersistedActivityIndex(): void {
	if (globalThis.__piWebActivityIndexLoaded) return;
	globalThis.__piWebActivityIndexLoaded = true;
	const path = activityIndexFilePath();
	if (!existsSync(path)) return;
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!isRecord(parsed) || parsed.version !== ACTIVITY_INDEX_FORMAT_VERSION || !isRecord(parsed.entries)) {
			getActivityIndex().clear();
			return;
		}
		const index = getActivityIndex();
		for (const [pathKey, entry] of Object.entries(parsed.entries)) {
			if (!isRecord(entry) || !isRecord(entry.fp)) continue;
			const fp = storedFingerprint(entry.fp);
			const activity = readPersistedActivity(entry.activity);
			if (fp && activity) index.set(pathKey, { fp, activity });
		}
	} catch {
		// corrupt activity index => rebuild on demand, never surface an error
	}
}

function persistActivityIndex(path: string): void {
	try {
		writePrivateFileAtomicSync(
			path,
			JSON.stringify({ version: ACTIVITY_INDEX_FORMAT_VERSION, entries: Object.fromEntries(getActivityIndex()) }),
		);
	} catch {
		// persistence is best-effort; in-memory cache remains authoritative
	}
}

function loadPersistedIndex(): void {
	ensureIndexFormat();
	if (globalThis.__piWebScanIndexLoaded) return;
	globalThis.__piWebScanIndexLoaded = true;
	const path = indexFilePath();
	if (!existsSync(path)) return;
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!isRecord(parsed) || parsed.version !== INDEX_FORMAT_VERSION || !isRecord(parsed.entries)) {
			getIndex().clear();
			return;
		}
		const index = getIndex();
		for (const [pathKey, entry] of Object.entries(parsed.entries)) {
			if (!isRecord(entry) || !isRecord(entry.fp) || !isRecord(entry.info)) continue;
			const { info } = entry;
			const fp = storedFingerprint(entry.fp);
			if (
				!fp ||
				info.path !== pathKey ||
				!isSessionId(info.id) ||
				typeof info.cwd !== "string" ||
				typeof info.firstMessage !== "string" ||
				(info.name !== undefined && typeof info.name !== "string") ||
				(info.parentSessionPath !== undefined && typeof info.parentSessionPath !== "string") ||
				(info.contextSourceSessionId !== undefined && typeof info.contextSourceSessionId !== "string") ||
				typeof info.messageCount !== "number" || !Number.isSafeInteger(info.messageCount) || info.messageCount < 0 ||
				typeof info.created !== "string" || typeof info.modified !== "string"
			) continue;
			const created = new Date(info.created);
			const modified = new Date(info.modified);
			if (!Number.isFinite(created.getTime()) || !Number.isFinite(modified.getTime())) continue;
			index.set(pathKey, {
				fp,
				info: {
					path: pathKey,
					id: info.id,
					cwd: info.cwd,
					name: info.name,
					parentSessionPath: info.parentSessionPath,
					...(info.contextSourceSessionId ? { contextSourceSessionId: info.contextSourceSessionId } : {}),
					firstMessage: info.firstMessage,
					messageCount: info.messageCount,
					created,
					modified,
				},
				// Entries from before resume points get one full scan when they change.
				resume: readResumePoint(entry.resume),
			});
		}
	} catch {
		// corrupt index => cold rebuild, never an error surfaced to callers
	}
}

export function readScannedSessionActivityMetadata(filePath: string, fingerprint: Fingerprint): ScannedSessionActivityMetadata | undefined {
	loadPersistedActivityIndex();
	const index = getActivityIndex();
	const cached = index.get(filePath) ?? index.get(resolve(filePath));
	return cached && sameFingerprint(cached.fp, fingerprint) ? cached.activity : undefined;
}

export function recordScannedSessionActivityMetadata(filePath: string, fingerprint: Fingerprint, activity: ScannedSessionActivityMetadata): void {
	loadPersistedActivityIndex();
	getActivityIndex().set(filePath, { fp: fingerprintOf(fingerprint), activity });
	const target = activityIndexFilePath();
	if (globalThis.__piWebActivityIndexDirtyPath === target) return;
	globalThis.__piWebActivityIndexDirtyPath = target;
	queueMicrotask(() => {
		if (globalThis.__piWebActivityIndexDirtyPath !== target) return;
		globalThis.__piWebActivityIndexDirtyPath = undefined;
		persistActivityIndex(target);
	});
}

function persistIndex(): void {
	const pending = globalThis.__piWebScanIndexSave;
	if (!pending) return;
	clearTimeout(pending.timer);
	globalThis.__piWebScanIndexSave = undefined;
	try {
		writePrivateFileAtomicSync(
			pending.path,
			JSON.stringify({ version: INDEX_FORMAT_VERSION, entries: Object.fromEntries(pending.entries) }),
		);
	} catch {
		// persistence is best-effort; the in-memory index remains authoritative
	}
}

/**
 * Write the index to `path` once INDEX_PERSIST_DELAY_MS has passed, with what
 * it holds now. Later scans of the same agent dir only replace what is written;
 * a scan of another one sends the pending write to its own dir first.
 */
function queueIndexPersist(path: string): void {
	const entries = [...getIndex()];
	const pending = globalThis.__piWebScanIndexSave;
	if (pending?.path === path) {
		pending.entries = entries;
		return;
	}
	persistIndex();
	try {
		writePrivateFileAtomicSync(
			path,
			JSON.stringify({ version: INDEX_FORMAT_VERSION, entries: Object.fromEntries(entries) }),
		);
	} catch {
		// persistence is best-effort; the in-memory index remains authoritative
	}
}

/**
 * Incremental equivalent of SessionManager.listAll(): rescans only files whose
 * file fingerprint changed since the last pass. Output ordering matches the SDK
 * catalogue (modified descending).
 */
type SessionScanOptions = { deferDetails?: boolean; sessionsDir?: string; readOnly?: boolean; requireComplete?: boolean };

interface SessionScan {
	rows: ScannedSessionInfo[];
	complete: boolean;
	identityComplete: boolean;
	hasHeaderlessMetadata: boolean;
	identities: ReadonlyMap<string, ScannedSessionIdentity>;
	activity: ReadonlyMap<string, ScannedSessionActivityMetadata>;
	isCurrent(): Promise<boolean>;
}

const scanReads = new Map<string, Promise<SessionScan>>();
const observedRows = new Map<string, IndexEntry>();
const observedActivity = new Map<string, ActivityIndexEntry>();

export function readSessionScan(options: SessionScanOptions = {}): Promise<SessionScan> {
	const agentDir = getAgentDir();
	const sessionsDir = resolve(options.sessionsDir ?? join(agentDir, "sessions"));
	const key = JSON.stringify([sessionsDir, Boolean(options.readOnly), Boolean(options.deferDetails)]);
	const pending = scanReads.get(key);
	if (pending) return pending;
	const scan = scanInventory(agentDir, sessionsDir, options).finally(() => scanReads.delete(key));
	scanReads.set(key, scan);
	return scan;
}

export async function listSessionsIncremental(options: SessionScanOptions = {}): Promise<ScannedSessionInfo[]> {
	const scan = await readSessionScan(options);
	if (options.requireComplete && (!scan.complete || !await scan.isCurrent())) throw new Error("Session inventory is incomplete");
	return scan.rows;
}

async function scanInventory(agentDir: string, sessionsDir: string, options: SessionScanOptions): Promise<SessionScan> {
	loadPersistedIndex();
	loadPersistedActivityIndex();
	const inventory = await readFileInventory(sessionsDir);
	const { files } = inventory;
	if (sessionsDir === resolve(agentDir, "sessions") && inventory.complete) globalThis.__piSessionMembership = { files: new Set(files) };

	// Observe-only snapshots do not change an index that a UI request may persist.
	const index = options.readOnly ? observedRows : getIndex();
	const activityIndex = options.readOnly ? observedActivity : getActivityIndex();
	const deferDetails = options.deferDetails ?? false;
	const present = new Set(files);
	const normalizedSessionsDir = resolve(sessionsDir);
	const stale: string[] = [];
	for (const known of index.keys()) {
		const normalizedKnown = resolve(known);
		const belongsToRoot = normalizedKnown === normalizedSessionsDir || normalizedKnown.startsWith(`${normalizedSessionsDir}${sep}`);
		if (belongsToRoot && !present.has(known)) stale.push(known);
	}
	for (const pathKey of stale) index.delete(pathKey);
	let indexMutated = stale.length > 0;
	let activityMutated = false;
	for (const known of [...activityIndex.keys()]) {
		const normalizedKnown = resolve(known);
		const belongsToRoot = normalizedKnown === normalizedSessionsDir || normalizedKnown.startsWith(`${normalizedSessionsDir}${sep}`);
		if (belongsToRoot && !present.has(known)) {
			activityIndex.delete(known);
			activityMutated = true;
		}
	}

	const fingerprints: Array<{ filePath: string; fp: Fingerprint | null }> = [];
	await runPool(files, async (filePath) => {
		const stats = await stat(filePath).catch(() => undefined);
		fingerprints.push({ filePath, fp: stats?.isFile() ? fingerprintOf(stats) : null });
	});

	// Match SDK discovery order before its stable modified-time sort.
	fingerprints.sort((a, b) =>
		(b.fp?.mtimeMs ?? Number.NEGATIVE_INFINITY) - (a.fp?.mtimeMs ?? Number.NEGATIVE_INFINITY)
		|| basename(b.filePath).localeCompare(basename(a.filePath)),
	);

	const deferred: Array<{ filePath: string; fp: Fingerprint; resultIndex: number }> = [];
	const changed: Array<{ filePath: string; fp: Fingerprint; resultIndex: number; previous?: IndexEntry }> = [];
	const results: (ScannedSessionInfo | null)[] = new Array(files.length).fill(null);
	const identities = new Map<string, ScannedSessionIdentity>();
	let headerlessMetadataCount = 0;
	const residueFingerprint = (filePath: string, fp: Fingerprint) =>
		fp.size <= SUMMARY_HEADER_MAX_BYTES && dirname(dirname(filePath)) === sessionsDir ? fp : undefined;
	const mtimes: number[] = new Array(files.length).fill(Number.NEGATIVE_INFINITY);
	for (const [resultIndex, { filePath, fp }] of fingerprints.entries()) {
		if (!fp) {
			if (index.delete(filePath)) indexMutated = true;
			continue;
		}
		mtimes[resultIndex] = fp.mtimeMs;
		const committed = options.readOnly ? getIndex().get(filePath) : undefined;
		const cached = index.get(filePath);
		const matching = hasMatchingFingerprint(cached, fp) ? cached : hasMatchingFingerprint(committed, fp) ? committed : undefined;
		if (matching) {
			// Complete details are already in memory and the index is persisted
			// across restarts, so on the common warm path every unchanged file
			// can paint its real count and first message immediately. Blanking
			// them would cost a request to get back what we are already holding.
			results[resultIndex] = matching.info;
			identities.set(filePath, matching.info);
			continue;
		}
		if (deferDetails) {
			// Header and stat only: a later normal listing fills in the transcript
			// details, so a first paint does not wait on parsing every file.
			deferred.push({ filePath, fp, resultIndex });
			continue;
		}
		// A running session's file grows on every append: parse only the tail.
		const base = cached ?? committed;
		changed.push({ filePath, fp, resultIndex, previous: hasGrown(base, fp) ? base : undefined });
	}

	await runPool(deferred, async ({ filePath, fp, resultIndex }) => {
		const { header, headerlessMetadata } = await readSessionHeaderSummary(filePath, residueFingerprint(filePath, fp));
		if (headerlessMetadata) headerlessMetadataCount++;
		const identity = sessionIdentity(filePath, header);
		if (identity) identities.set(filePath, identity);
		const summary = deferredSessionInfo(filePath, fp, header);
		if (summary) results[resultIndex] = summary;
		else if (index.delete(filePath)) indexMutated = true;
	});

	await runPool(changed, async ({ filePath, fp, resultIndex, previous }) => {
		const previousActivity = previous && [activityIndex.get(filePath), getActivityIndex().get(filePath)]
			.find(entry => entry && sameFingerprint(entry.fp, previous.fp))?.activity;
		const scanned = await scanSessionFile(filePath, previous, previousActivity);
		if (scanned) {
			indexMutated = true;
			index.set(filePath, { fp, info: scanned.info, ...(scanned.resume ? { resume: scanned.resume } : {}) });
			if (scanned.activity) {
				activityIndex.set(filePath, { fp, activity: scanned.activity });
				activityMutated = true;
			} else if (activityIndex.delete(filePath)) {
				activityMutated = true;
			}
			results[resultIndex] = scanned.info;
			identities.set(filePath, scanned.info);
		} else {
			const candidate = residueFingerprint(filePath, fp);
			if (candidate && (await readSessionHeaderSummary(filePath, candidate)).headerlessMetadata) headerlessMetadataCount++;
			if (index.delete(filePath)) indexMutated = true;
			if (activityIndex.delete(filePath)) activityMutated = true;
		}
	});

	if (options.readOnly) {
		while (index.size > 2_000) {
			const oldest = index.keys().next().value;
			if (oldest === undefined) break;
			index.delete(oldest);
			activityIndex.delete(oldest);
		}
	}
	if (!options.readOnly && indexMutated) queueIndexPersist(indexFilePath(agentDir));
	if (!options.readOnly && activityMutated) persistActivityIndex(activityIndexFilePath(agentDir));

	// Preserve catalogue order for timestamp ties, independently of cache hits
	// and the order in which concurrent file reads complete.
	const rows = results
		.flatMap((info, resultIndex) => (info ? [{ info, mtimeMs: mtimes[resultIndex] }] : []))
		.sort((a, b) =>
			b.info.modified.getTime() - a.info.modified.getTime()
			|| b.mtimeMs - a.mtimeMs
			|| basename(b.info.path).localeCompare(basename(a.info.path)),
		)
		.map(({ info }) => info);
	const activity = new Map<string, ScannedSessionActivityMetadata>();
	for (const { filePath, fp } of fingerprints) {
		if (!fp || !identities.has(filePath)) continue;
		const meta = [activityIndex.get(filePath), getActivityIndex().get(filePath)]
			.find(entry => entry && sameFingerprint(entry.fp, fp));
		if (meta) activity.set(filePath, meta.activity);
	}
	return {
		rows,
		complete: inventory.complete && rows.length + headerlessMetadataCount === files.length,
		identityComplete: inventory.complete && identities.size + headerlessMetadataCount === files.length,
		hasHeaderlessMetadata: headerlessMetadataCount > 0,
		identities,
		activity,
		async isCurrent() {
			let current = true;
			await runPool(fingerprints, async ({ filePath, fp }) => {
				if (!current || !fp) return;
				const stats = await stat(filePath).catch(() => undefined);
				if (!stats || !sameIdentity(fp, stats)) current = false;
				else if (!sameFingerprint(fp, stats)) {
					const identity = identities.get(filePath);
					if (!identity || (await readSessionHeaderSummary(filePath)).header?.id !== identity.id) current = false;
				}
			});
			return current && await inventory.isCurrent() && sessionStorageTransitionIdle(agentDir);
		},
	};
}

/** Test seam: write a pending index save now instead of after its delay. */
export function flushSessionScanIndexForTests(): void {
	persistIndex();
}

/** Test seam: drop all in-memory index state and any pending index save. */
export function resetSessionScanIndexForTests(): void {
	inventories.clear();
	observedRows.clear();
	observedActivity.clear();
	clearTimeout(globalThis.__piWebScanIndexSave?.timer);
	globalThis.__piWebScanIndex = undefined;
	globalThis.__piWebScanIndexFormatVersion = undefined;
	globalThis.__piWebScanIndexLoaded = undefined;
	globalThis.__piWebScanIndexSave = undefined;
	globalThis.__piWebActivityIndex = undefined;
	globalThis.__piWebActivityIndexLoaded = undefined;
	globalThis.__piSessionMembership = undefined;
	globalThis.__piSessionMembershipCheck = undefined;
}

// ============================================================================
// Filename membership: sessions another process creates or deletes.
// ============================================================================

declare global {
	/** The session files the last scan listed (or the last change a check reported). */
	var __piSessionMembership: { files: Set<string> } | undefined;
	var __piSessionMembershipCheck: { at: number; busy: boolean } | undefined;
}

export const SESSION_MEMBERSHIP_CHECK_MS = 1_000;

/**
 * Compare the session files on disk with the last scan's and call `onChange`
 * once when they differ. Directory reads only: appends to a transcript never
 * change its name, so a running session costs nothing here. At most one check
 * per SESSION_MEMBERSHIP_CHECK_MS, never two at once, and none before the
 * first scan. Returns the check's promise, or undefined when none started.
 */
export function checkSessionMembership(
	sessionsDir: string,
	onChange: () => void,
	now = Date.now(),
): Promise<void> | undefined {
	const known = globalThis.__piSessionMembership;
	const state = (globalThis.__piSessionMembershipCheck ??= { at: Number.NEGATIVE_INFINITY, busy: false });
	if (!known || state.busy || now - state.at < SESSION_MEMBERSHIP_CHECK_MS) return undefined;
	state.busy = true;
	state.at = now;
	return readFileInventory(resolve(sessionsDir))
		.then(({ files, complete }) => {
			if (!complete) return;
			// A scan recorded while this read ran replaces the baseline: drop this
			// result, the next check compares against the scan's own listing.
			if (globalThis.__piSessionMembership !== known) return;
			if (known.files.size === files.length && files.every((file) => known.files.has(file))) return;
			// Record the change so it bumps once, not on every check until a rescan.
			globalThis.__piSessionMembership = { files: new Set(files) };
			onChange();
		})
		.catch(() => undefined)
		.finally(() => {
			state.busy = false;
		});
}
