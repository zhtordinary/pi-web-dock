import type { ExtensionUiRequest } from "./types";

/**
 * Blocking extension dialogs stay in arrival order. Several extensions can ask
 * at once, so the server holds each request until it is answered or closed.
 * Every helper preserves the input queue when nothing changes.
 */
export function isBlockingExtensionUiRequest(request: ExtensionUiRequest): boolean {
  return request.method === "select"
    || request.method === "confirm"
    || request.method === "input"
    || request.method === "editor";
}

/** Appends a request unless its id is already waiting (SSE reconnects replay pending requests). */
export function enqueueExtensionUiRequest<T extends { id: string }>(queue: T[], request: T): T[] {
  if (queue.some((item) => item.id === request.id)) return queue;
  return [...queue, request];
}

/** Keeps only the requests the server still holds after an event-stream reconnect. */
export function retainExtensionUiRequests<T extends { id: string }>(queue: T[], ids: ReadonlySet<string>): T[] {
  if (queue.every((item) => ids.has(item.id))) return queue;
  return queue.filter((item) => ids.has(item.id));
}

/** Removes exactly one answered, cancelled, expired, or stopped request. */
export function removeExtensionUiRequest<T extends { id: string }>(queue: T[], id: string): T[] {
  if (!queue.some((item) => item.id === id)) return queue;
  return queue.filter((item) => item.id !== id);
}
