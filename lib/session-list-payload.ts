import { sessionDisplayTitle } from "./session-display.ts";
import { takeGraphemes } from "./text-truncate.ts";
import type { SessionInfo } from "./types.ts";

const SESSION_TITLE_MAX_CHARS = 100;
const RELATION_TEXT_MAX_CHARS = 256;

function compactText(value: unknown, maxChars: number): string {
  if (typeof value !== "string") return "";
  return takeGraphemes(value, maxChars);
}

function compactRelation(relation: NonNullable<SessionInfo["relation"]>): NonNullable<SessionInfo["relation"]> {
  if (relation.kind === "fork") {
    return { kind: "fork", ...(relation.originSessionId ? { originSessionId: relation.originSessionId } : {}) };
  }
  if (relation.kind === "side") {
    return { kind: "side", parentSessionId: relation.parentSessionId };
  }
  return {
    kind: "subagent",
    parentSessionId: relation.parentSessionId,
    profile: compactText(relation.profile, RELATION_TEXT_MAX_CHARS),
    description: compactText(relation.description, RELATION_TEXT_MAX_CHARS),
    ...(typeof relation.model === "string" && relation.model ? { model: compactText(relation.model, RELATION_TEXT_MAX_CHARS) } : {}),
    status: relation.status,
  };
}

/** List endpoints need display metadata, not unbounded transcript text. */
export function compactSessionListInfo(session: SessionInfo): SessionInfo {
  const displaySession = typeof session.firstMessage === "string"
    ? session
    : { ...session, firstMessage: "" };
  return {
    ...session,
    firstMessage: sessionDisplayTitle(displaySession, SESSION_TITLE_MAX_CHARS),
    ...(session.relation ? { relation: compactRelation(session.relation) } : {}),
  };
}
