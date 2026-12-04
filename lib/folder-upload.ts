import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { finished, pipeline } from "node:stream/promises";
import { RequestBodyTooLargeError } from "./bounded-form-data";

const retryKey = randomBytes(32);
const BODY_IDLE_MS = 30_000;

class FolderUploadInterrupted extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function uploadFolder(
  request: Request,
  target: {
    directory: string;
    requestedDirectory: string;
    identity: { dev: bigint; ino: bigint; birthtimeNs: bigint };
  },
  strategy: string | null,
  maxBytes: number,
  maxRequestBytes: number,
): Promise<{ status: number; data: unknown }> {
  if (strategy !== "error" && strategy !== "skip" && strategy !== null) {
    return { status: 400, data: { error: "Folder uploads cannot replace existing items" } };
  }
  const contentType = request.headers.get("content-type");
  const body = request.body;
  if (!body || !contentType || !/^multipart\/form-data\s*;/i.test(contentType)) {
    return { status: 400, data: { error: "Expected a multipart folder upload" } };
  }
  if (process.platform !== "darwin" && process.platform !== "linux") {
    return { status: 501, data: { error: "Folder upload requires macOS or Linux" } };
  }
  const declared = request.headers.get("content-length");
  const expectedSize = declared && /^\d+$/u.test(declared) ? Number(declared) : null;
  if (expectedSize !== null && expectedSize > maxRequestBytes) throw new RequestBodyTooLargeError();

  const { directory, requestedDirectory, identity } = target;
  const fingerprint = [String(identity.dev), String(identity.ino), String(identity.birthtimeNs)];
  const targetBinding = `"${createHmac("sha256", retryKey).update(JSON.stringify([directory, requestedDirectory, ...fingerprint])).digest("base64url")}"`;
  if (strategy === "skip" && request.headers.get("if-match") !== targetBinding) {
    return { status: 409, data: { error: "Folder upload target changed; select it again" } };
  }

  const worker = spawn(process.execPath, [
    "--experimental-ffi", path.resolve("bin/folder-upload.cjs"), directory, requestedDirectory,
    ...fingerprint, contentType, strategy ?? "error", String(maxBytes), tmpdir(), homedir(),
  ], { cwd: directory, env: { NODE_ENV: "production" }, stdio: ["pipe", "pipe", "ignore", "ipc"] });
  const { stdin, stdout } = worker;
  if (!stdin || !stdout) {
    worker.once("error", () => {});
    worker.kill();
    throw new Error("Folder upload worker pipes are unavailable");
  }
  const reader = body.getReader();
  const stopTransfer = new AbortController();
  let complete = false;
  const cancelTransfer = (reason: unknown) => {
    if (complete || stopTransfer.signal.aborted) return;
    stopTransfer.abort(reason);
    void reader.cancel(reason).catch(() => {});
  };
  const onAbort = () => cancelTransfer(new FolderUploadInterrupted(400, "Folder upload was interrupted"));
  async function* boundedBody() {
    let size = 0;
    for (;;) {
      const timeout = setTimeout(() => cancelTransfer(new FolderUploadInterrupted(408, "Folder upload stopped receiving data")), BODY_IDLE_MS);
      const chunk = await reader.read().finally(() => clearTimeout(timeout));
      stopTransfer.signal.throwIfAborted();
      if (chunk.done) {
        if (expectedSize !== null && size !== expectedSize) throw new FolderUploadInterrupted(400, "Incomplete folder upload");
        return;
      }
      size += chunk.value.byteLength;
      if (size > maxRequestBytes) throw new RequestBodyTooLargeError();
      yield chunk.value;
    }
  }
  let output = "";
  stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
  const drained = finished(stdout, { cleanup: true });
  // A cancelled stdin/IPC handoff can exit without a ChildProcess close event.
  const exited = new Promise<number | null>((resolve, reject) => {
    worker.once("error", (error) => { cancelTransfer(error); reject(error); });
    worker.once("exit", (status) => {
      cancelTransfer(new Error("Folder upload worker exited before receiving the request"));
      resolve(status);
    });
  });
  request.signal.addEventListener("abort", onAbort, { once: true });
  try {
    if (request.signal.aborted) onAbort();
    const delivering = pipeline(boundedBody(), stdin, { signal: stopTransfer.signal }).then(() => {
      stopTransfer.signal.throwIfAborted();
      complete = true;
      if (!worker.connected) throw new Error("Folder upload worker disconnected before publication");
      return new Promise<void>((resolve, reject) => worker.send("complete", (error) => error ? reject(error) : resolve()));
    }).catch((error: unknown) => {
      cancelTransfer(error);
      if (worker.connected) worker.disconnect();
      throw stopTransfer.signal.reason ?? error;
    });
    const [exit, transfer, stdoutResult] = await Promise.allSettled([exited, delivering, drained]);
    if (transfer.status === "rejected") {
      if (transfer.reason instanceof RequestBodyTooLargeError) throw transfer.reason;
      if (transfer.reason instanceof FolderUploadInterrupted) {
        return { status: transfer.reason.status, data: { error: transfer.reason.message } };
      }
    }
    if (exit.status === "rejected") throw exit.reason;
    if (exit.value !== 0) throw new Error("Folder upload worker did not complete");
    if (stdoutResult.status === "rejected") throw stdoutResult.reason;
    const result = JSON.parse(output) as { status: number; data: Record<string, unknown> };
    if (![200, 207, 400, 409, 413, 422, 500].includes(result.status)) throw new Error("Invalid folder upload reply");
    if (transfer.status === "rejected" && result.status < 400) throw transfer.reason;
    if (result.status === 409 && Array.isArray(result.data.conflicts)) result.data.targetBinding = targetBinding;
    return result;
  } finally {
    request.signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}
