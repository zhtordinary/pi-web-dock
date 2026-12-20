import { SessionManager } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, readFileSync } from "fs";
import { dirname, join } from "path";
import webpush from "web-push";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { enLocale } from "./i18n/messages/en";
import { zhCNLocale } from "./i18n/messages/zh-CN";
import { getAgentDir } from "./session-reader";
import { sessionCompletionTag, type SessionCompletionIdentity } from "./session-completion-notification";

export interface PushSubscriptionRecord {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  locale: string;
}

interface PushStateFile {
  vapidKeys: { publicKey: string; privateKey: string };
  subscriptions: PushSubscriptionRecord[];
}

interface WebPushEnvironment {
  send: (
    subscription: PushSubscriptionRecord,
    payload: string,
    vapidKeys: PushStateFile["vapidKeys"],
  ) => Promise<void>;
  loadState: () => PushStateFile | null;
  saveState: (state: PushStateFile) => void;
  generateVapidKeys: () => PushStateFile["vapidKeys"];
  listSessionNames: () => Promise<Map<string, string>>;
}

export interface AwaitingUserIdentity {
  deviceId: string;
  sessionId: string;
  requestId: string;
}

export interface WebPushNotifier {
  getVapidPublicKey: () => string;
  addSubscription: (subscription: PushSubscriptionRecord) => void;
  removeSubscription: (endpoint: string) => boolean;
  notifySessionComplete: (sessionId: string, identity?: SessionCompletionIdentity) => Promise<void>;
  notifySessionAwaiting: (identity: AwaitingUserIdentity) => Promise<void>;
}

function stateFilePath(): string {
  return join(getAgentDir(), "web-push.json");
}

/**
 * VAPID subject must be a valid `mailto:` or `https:` URL. Apple's push
 * service rejects requests whose subject is not a syntactically valid URL
 * (e.g. the previously used `mailto:pi-web@localhost`, which Apple answers
 * with 403 BadJwtToken), so default to the project homepage and let operators
 * override it via PI_WEB_PUSH_SUBJECT.
 */
export function vapidSubject(): string {
  const configured = process.env.PI_WEB_PUSH_SUBJECT?.trim();
  if (configured) return configured;
  return "https://github.com/agegr/pi-web";
}

// Ask the push service to deliver immediately. Lower urgencies let idle
// devices (especially iOS) defer delivery to an arbitrary later window.
export const PUSH_OPTIONS = { TTL: 2419200, urgency: "high" as const };

function getDefaultEnvironment(): WebPushEnvironment {
  return {
    async send(subscription, payload, vapidKeys) {
      await webpush.sendNotification(
        { endpoint: subscription.endpoint, keys: subscription.keys },
        payload,
        {
          vapidDetails: {
            subject: vapidSubject(),
            publicKey: vapidKeys.publicKey,
            privateKey: vapidKeys.privateKey,
          },
          TTL: PUSH_OPTIONS.TTL,
          urgency: PUSH_OPTIONS.urgency,
        },
      );
    },
    loadState() {
      const path = stateFilePath();
      if (!existsSync(path)) return null;
      try {
        return JSON.parse(readFileSync(path, "utf8")) as PushStateFile;
      } catch {
        return null;
      }
    },
    saveState(state) {
      const path = stateFilePath();
      mkdirSync(dirname(path), { recursive: true });
      writePrivateFileAtomicSync(path, JSON.stringify(state));
    },
    generateVapidKeys: () => webpush.generateVAPIDKeys(),
    async listSessionNames() {
      const names = new Map<string, string>();
      try {
        for (const session of await SessionManager.listAll()) {
          if (session.name) names.set(session.id, session.name);
        }
      } catch {
        // Session list is best-effort; fall back to the generic title.
      }
      return names;
    },
  };
}

function pushStatusCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("statusCode" in error)) return undefined;
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  return typeof statusCode === "number" ? statusCode : undefined;
}

/**
 * Locale lookup for push payloads. The browser reports its UI locale when it
 * subscribes; unknown locales fall back to English.
 */
export function localeText(locale: string, key: "sessionComplete" | "taskFinished"): string {
  if (locale === "zh-CN") {
    const message = zhCNLocale.messages[key === "sessionComplete" ? "i18n.sessionComplete" : "i18n.taskFinished"];
    if (message) return message;
  }
  const message = enLocale.messages[key === "sessionComplete" ? "i18n.sessionComplete" : "i18n.taskFinished"];
  return message ?? (key === "sessionComplete" ? "Session complete" : "Task finished.");
}

export function createWebPushNotifier(environment: WebPushEnvironment): WebPushNotifier {
  const state: PushStateFile = (() => {
    const loaded = environment.loadState();
    if (loaded?.vapidKeys?.publicKey && loaded.vapidKeys.privateKey) return loaded;
    return { vapidKeys: environment.generateVapidKeys(), subscriptions: [] };
  })();
  const saveState = () => {
    environment.saveState(state);
  };

  return {
    getVapidPublicKey() {
      saveState();
      return state.vapidKeys.publicKey;
    },
    addSubscription(subscription) {
      state.subscriptions = [
        ...state.subscriptions.filter((s) => s.endpoint !== subscription.endpoint),
        subscription,
      ];
      saveState();
    },
    removeSubscription(endpoint) {
      const before = state.subscriptions.length;
      state.subscriptions = state.subscriptions.filter((subscription) => subscription.endpoint !== endpoint);
      if (state.subscriptions.length !== before) saveState();
      return state.subscriptions.length !== before;
    },
    async notifySessionAwaiting(identity) {
      if (state.subscriptions.length === 0) return;
      const { deviceId, sessionId, requestId } = identity;
      if (![deviceId, sessionId, requestId].every((value) => typeof value === "string" && value.trim())) return;
      const tag = `pi-session-awaiting:${encodeURIComponent(deviceId)}:${encodeURIComponent(sessionId)}:${encodeURIComponent(requestId)}`;
      const url = `/?session=${encodeURIComponent(sessionId)}&device=${encodeURIComponent(deviceId)}&request=${encodeURIComponent(requestId)}`;
      for (const subscription of [...state.subscriptions]) {
        try {
          await environment.send(subscription, JSON.stringify({
            title: subscription.locale === "zh-CN" ? "等待输入" : "Waiting for input",
            body: subscription.locale === "zh-CN" ? "等待你的回答。" : "Waiting for your answer.",
            url, tag, renotify: false, deviceId, sessionId, requestId,
          }), state.vapidKeys);
        } catch (error) {
          const statusCode = pushStatusCode(error);
          if (statusCode === 404 || statusCode === 410) state.subscriptions = state.subscriptions.filter((s) => s.endpoint !== subscription.endpoint);
        }
      }
      saveState();
    },
    async notifySessionComplete(sessionId, identity) {
      if (state.subscriptions.length === 0) return;
      const sessionName = (await environment.listSessionNames()).get(sessionId);
      const deviceId = identity?.deviceId?.trim() || undefined;
      const runId = identity?.runId?.trim() || undefined;
      const tag = sessionCompletionTag({ deviceId, sessionId, runId });
      const payloadIdentity = tag && deviceId && runId ? { deviceId, sessionId, runId } : undefined;
      const url = new URLSearchParams({ session: sessionId });
      if (deviceId) url.set("device", deviceId);
      const payloadFor = (locale: string) => ({
        title: sessionName ?? localeText(locale, "sessionComplete"),
        body: localeText(locale, "taskFinished"),
        url: `/?${url.toString()}`,
        ...(tag ? { tag } : {}),
        ...(payloadIdentity ?? {}),
      });

      let pruned = false;
      for (const subscription of [...state.subscriptions]) {
        try {
          await environment.send(
            subscription,
            JSON.stringify(payloadFor(subscription.locale)),
            state.vapidKeys,
          );
        } catch (error) {
          const statusCode = pushStatusCode(error);
          if (statusCode === 404 || statusCode === 410) {
            state.subscriptions = state.subscriptions.filter((s) => s.endpoint !== subscription.endpoint);
            pruned = true;
          }
        }
      }
      if (pruned) saveState();
    },
  };
}

declare global {
  var __piWebPushNotifier: Promise<WebPushNotifier> | undefined;
}

function getNotifier(): Promise<WebPushNotifier> {
  if (!globalThis.__piWebPushNotifier) {
    globalThis.__piWebPushNotifier = Promise.resolve().then(() => createWebPushNotifier(getDefaultEnvironment()));
  }
  return globalThis.__piWebPushNotifier;
}

export function getVapidPublicKey(): Promise<string> {
  return getNotifier().then((notifier) => notifier.getVapidPublicKey());
}

export function addSubscription(subscription: PushSubscriptionRecord): Promise<void> {
  return getNotifier().then((notifier) => notifier.addSubscription(subscription));
}

export function removeSubscription(endpoint: string): Promise<boolean> {
  return getNotifier().then((notifier) => notifier.removeSubscription(endpoint));
}

export async function notifySessionComplete(sessionId: string, identity?: SessionCompletionIdentity): Promise<void> {
  const notifier = await getNotifier();
  await notifier.notifySessionComplete(sessionId, identity);
}

export async function notifySessionAwaiting(identity: AwaitingUserIdentity): Promise<void> {
  const notifier = await getNotifier();
  await notifier.notifySessionAwaiting(identity);
}
