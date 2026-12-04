import { channel } from "node:diagnostics_channel";
import type { ServerResponse } from "node:http";
import { performance } from "node:perf_hooks";

const FOREGROUND_WAIT_BUDGET_MS = 1_000;
const FOREGROUND_IDLE_GRACE_MS = 50;

type ForegroundRequest = { startedAt: number; release: () => void };
interface ForegroundHttpState {
  installed: boolean;
  idleGeneration: number;
  idleAt?: number;
  requests: Map<ServerResponse, ForegroundRequest>;
  waiters: Set<() => void>;
}

declare global {
  var __piForegroundHttpState: ForegroundHttpState | undefined;
}

function state(): ForegroundHttpState {
  return globalThis.__piForegroundHttpState ??= { installed: false, idleGeneration: 0, requests: new Map(), waiters: new Set() };
}

/** Observe server requests without inspecting their URLs or bodies. */
export function registerForegroundHttpPriority(): void {
  const current = state();
  if (current.installed) return;
  current.installed = true;
  channel("http.server.request.start").subscribe((message) => {
    const response = (message as { response?: ServerResponse })?.response;
    if (!response || typeof response.once !== "function" || current.requests.has(response)) return;
    const release = () => {
      if (!current.requests.delete(response)) return;
      response.off("finish", release);
      response.off("close", release);
      if (!current.requests.size) { current.idleGeneration += 1; current.idleAt = performance.now(); }
      for (const wake of current.waiters) wake();
    };
    current.requests.set(response, { startedAt: performance.now(), release });
    response.once("finish", release);
    response.once("close", release);
  });
}

/** Yield background I/O to active requests, but never indefinitely to a stream. */
export function createForegroundHttpYield(): () => Promise<void> {
  let deadline = 0;
  let idleGeneration = -1;
  return async () => {
    const current = state();
    const started = performance.now();
    for (;;) {
      const now = performance.now();
      if (!current.requests.size) {
        const remaining = (current.idleAt ?? -Infinity) + FOREGROUND_IDLE_GRACE_MS - now;
        if (remaining <= 0 || now - started >= FOREGROUND_WAIT_BUDGET_MS) return;
        await new Promise<void>((resolve) => {
          const wake = () => { clearTimeout(timer); current.waiters.delete(wake); resolve(); };
          const timer = setTimeout(wake, Math.max(1, Math.ceil(Math.min(remaining, FOREGROUND_WAIT_BUDGET_MS - (now - started)))));
          current.waiters.add(wake);
        });
        continue;
      }
      if (idleGeneration !== current.idleGeneration) {
        deadline = 0;
        idleGeneration = current.idleGeneration;
      }
      let nextExpiry = Infinity;
      for (const request of current.requests.values()) {
        const expiry = request.startedAt + FOREGROUND_WAIT_BUDGET_MS;
        if (expiry <= now) request.release();
        else nextExpiry = Math.min(nextExpiry, expiry);
      }
      if (!current.requests.size) continue;
      if (!deadline) deadline = now + FOREGROUND_WAIT_BUDGET_MS;
      if (now >= deadline) return;
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          current.waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, Math.max(1, Math.ceil(Math.min(deadline, nextExpiry) - now)));
        current.waiters.add(wake);
      });
    }
  };
}
