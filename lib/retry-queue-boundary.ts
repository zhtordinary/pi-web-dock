type RetryMessage = { role: string; stopReason?: string };

type RetryQueueSession = {
  agent: {
    state: { messages: RetryMessage[] };
    continue: () => Promise<void>;
    hasQueuedMessages?: () => boolean;
  };
  _handlePostAgentRun?: () => Promise<boolean>;
  _runBeforeSettleBoundary?: () => Promise<boolean>;
};

function failedTail(session: RetryQueueSession): boolean {
  for (let index = session.agent.state.messages.length - 1; index >= 0; index -= 1) {
    const message = session.agent.state.messages[index];
    if (message.role === "system" || message.role === "custom") continue;
    return message.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted");
  }
  return false;
}

export function installRetryQueueBoundaryGuard(inner: unknown): () => void {
  const session = inner as RetryQueueSession;
  const originalPost = session._handlePostAgentRun;
  if (typeof originalPost !== "function") return () => {};
  const originalBefore = session._runBeforeSettleBoundary;
  const shouldHold = () => Boolean(session.agent.hasQueuedMessages?.()) && failedTail(session);
  const guardedPost = async (): Promise<boolean> => (await originalPost.call(session)) && !shouldHold();
  session._handlePostAgentRun = guardedPost;
  const guardedBefore = originalBefore ? async (): Promise<boolean> => (await originalBefore.call(session)) && !shouldHold() : undefined;
  if (guardedBefore) session._runBeforeSettleBoundary = guardedBefore;
  return () => {
    if (session._handlePostAgentRun === guardedPost) session._handlePostAgentRun = originalPost;
    if (guardedBefore && session._runBeforeSettleBoundary === guardedBefore) session._runBeforeSettleBoundary = originalBefore;
  };
}

export function chainRestorer(current: (() => void) | null, next: () => void): () => void {
  return () => { next(); current?.(); };
}

export async function continueRetryOrQueuedMessages(
  session: RetryQueueSession,
  prepareRetry: (required: boolean) => boolean,
): Promise<boolean> {
  if (prepareRetry(false)) {
    await session.agent.continue();
    return true;
  }
  const last = session.agent.state.messages.at(-1);
  if (session.agent.hasQueuedMessages?.() && last?.role === "assistant"
    && last.stopReason !== "error" && last.stopReason !== "aborted") {
    await session.agent.continue();
    return true;
  }
  return false;
}
