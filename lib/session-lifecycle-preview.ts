import { apiPathForPeer } from "./file-api";
import type { TranslationParams } from "./i18n/types";

export async function confirmSessionLifecycleScope(
  sessionId: string,
  archived: boolean,
  peer: string | undefined,
  t: (key: string, params?: TranslationParams) => string,
  prefix?: string,
): Promise<boolean> {
  const url = apiPathForPeer(peer, `sessions/${encodeURIComponent(sessionId)}/lifecycle-preview?archived=${archived ? "1" : "0"}`);
  const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(12_000) });
  if (!response.ok) throw new Error(t("sessionActivity.lifecyclePreviewFailed"));
  const body = await response.json().catch(() => null) as { members?: unknown } | null;
  const members = body?.members;
  if (!Array.isArray(members) || !members.length || members.some((id) => typeof id !== "string" || !id)
    || !members.includes(sessionId) || new Set(members).size !== members.length) {
    throw new Error(t("sessionActivity.lifecyclePreviewFailed"));
  }
  const visible = members.slice(0, 20);
  if (members.length > visible.length) visible.push(t("sessionActivity.lifecyclePreviewMore", { count: members.length - visible.length }));
  const message = t("sessionActivity.lifecycleScopeConfirm", { count: members.length, members: visible.join("\n") });
  return window.confirm(prefix ? `${prefix}\n\n${message}` : message);
}
