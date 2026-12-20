import { Worker } from "node:worker_threads";
import { liveEventLedgerPath, liveEventLedgerRoot, type LiveEventAppend, type readDurableLiveEventRecords } from "./live-event-ledger";

type ReadOptions = Parameters<typeof readDurableLiveEventRecords>[1];
type LedgerSnapshot = ReturnType<typeof readDurableLiveEventRecords>;
export type LedgerCommand = { root: string } & (
  | { kind: "append"; input: LiveEventAppend }
  | { kind: "read"; sessionId: string; options: ReadOptions }
);
export type LedgerResult = number | LedgerSnapshot | undefined;

type Pending = { command: LedgerCommand; resolve: (result: LedgerResult) => void };
const MAX_PENDING_EVENTS_AND_READS = 256;
const MAX_PENDING_READS = 4;
const COMMIT_WINDOW_MS = 32;

class ReplayWorker {
  private worker?: Worker;
  private queue: Pending[] = [];
  private submitted: Pending[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private reads = 0;
  private unavailable = false;

  request(command: LedgerCommand): Promise<LedgerResult> {
    if (this.unavailable || this.queue.length + this.submitted.length >= MAX_PENDING_EVENTS_AND_READS) return Promise.resolve(undefined);
    if (command.kind === "read" && this.reads >= MAX_PENDING_READS) return Promise.resolve(undefined);
    if (command.kind === "read") ++this.reads;
    return new Promise((resolve) => {
      this.queue.push({ command, resolve: (result) => {
        if (command.kind === "read") --this.reads;
        resolve(result);
      } });
      if (command.kind === "read") this.flush();
      else if (!this.timer && !this.submitted.length) {
        this.timer = setTimeout(() => this.flush(), COMMIT_WINDOW_MS);
      }
    });
  }

  drain(bootId: string, root?: string): Promise<void> {
    const outstanding = [...this.submitted, ...this.queue].filter(({ command }) =>
      command.kind === "append" && command.input.bootId === bootId
      && (root === undefined || command.root === root));
    if (!outstanding.length) return Promise.resolve();
    return new Promise(resolve => {
      let remaining = outstanding.length;
      for (const item of outstanding) {
        const finish = item.resolve;
        item.resolve = result => {
          finish(result);
          if (--remaining === 0) resolve();
        };
      }
      this.flush();
    });
  }

  private flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.queue.length || this.submitted.length || this.unavailable) return;
    try {
      if (!this.worker) {
        const worker = new Worker(new URL("./live-event-ledger-worker.ts", import.meta.url));
        worker.on("message", (results: LedgerResult[]) => {
          if (!Array.isArray(results) || results.length !== this.submitted.length) {
            this.fail();
            return;
          }
          const submitted = this.submitted;
          this.submitted = [];
          for (let i = 0; i < submitted.length; ++i) submitted[i].resolve(results[i]);
          if (this.queue.length) this.flush();
          else worker.unref();
        });
        worker.on("error", () => this.fail());
        worker.on("exit", () => this.fail());
        this.worker = worker;
      }
      // A batch can hold at most one potentially large read response.
      const firstRead = this.queue.findIndex(item => item.command.kind === "read");
      this.submitted = this.queue.splice(0, firstRead === -1 ? this.queue.length : firstRead + 1);
      this.worker.ref();
      this.worker.postMessage(this.submitted.map(({ command }) => command));
    } catch {
      this.fail();
    }
  }

  private fail(): void {
    if (this.unavailable) return;
    // Never replay a batch with an unknown commit result, or adopt its readable bytes as confirmed.
    this.unavailable = true;
    if (this.timer) clearTimeout(this.timer);
    for (const item of [...this.submitted, ...this.queue]) item.resolve(undefined);
    this.submitted = [];
    this.queue = [];
    void this.worker?.terminate();
    this.worker = undefined;
    console.error("[pi-web] live event replay worker unavailable; durability cannot be confirmed");
  }
}

const replayKey = Symbol.for("pi-web.live-event-replay-worker");
const globals = globalThis as Record<symbol, ReplayWorker | undefined>;
const replay = globals[replayKey] ??= new ReplayWorker();

export function drainLiveEventReplay(bootId: string, root?: string): Promise<void> {
  return replay.drain(bootId, root);
}

export async function enqueueLiveEvent(input: LiveEventAppend, root = liveEventLedgerRoot()): Promise<number | undefined> {
  const result = await replay.request({ root, kind: "append", input });
  return typeof result === "number" ? result : undefined;
}

export async function readLiveEventReplay(sessionId: string, options?: ReadOptions, root = liveEventLedgerRoot()): Promise<LedgerSnapshot> {
  const result = await replay.request({ root, kind: "read", sessionId, options });
  if (result && typeof result === "object") return result;
  return { records: [], durableAvailable: false, coverageComplete: false, writeFailureObserved: true,
    path: liveEventLedgerPath(sessionId, options?.deviceId, root), lastPersistedCursor: null };
}
