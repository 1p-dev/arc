import type { AgentSession, SessionManager } from "@mariozechner/pi-coding-agent";
import {
  buildSystemEntryMessage,
  normalizeSystemEntryMeta,
  type SystemEntryAgentMessage,
} from "../../../sessions/system-entry.js";
import type { ModelFallbackTransition } from "../../model-fallback.js";

function formatModelRef(provider: string, model: string): string {
  return [provider.trim(), model.trim()].filter(Boolean).join("/");
}

function asMessageRecord(message: unknown): Record<string, unknown> | undefined {
  return message && typeof message === "object" && !Array.isArray(message)
    ? (message as Record<string, unknown>)
    : undefined;
}

function isFailedAssistantMessage(message: Record<string, unknown> | undefined): boolean {
  return (
    message?.role === "assistant" &&
    (message.stopReason === "error" || message.stopReason === "aborted")
  );
}

function matchesFallbackTransition(params: {
  message: unknown;
  transition: ModelFallbackTransition;
  runId: string;
}): boolean {
  const message = asMessageRecord(params.message);
  const meta = normalizeSystemEntryMeta(message?.openclawSystem);
  const data = meta?.data;
  return (
    message?.role === "user" &&
    meta?.type === "model-fallback" &&
    data?.runId === params.runId &&
    data?.attempt === params.transition.attempt &&
    data?.toProvider === params.transition.toProvider &&
    data?.toModel === params.transition.toModel
  );
}

function nextFallbackIdempotencyKey(sessionManager: SessionManager, runId: string): string {
  const base = `${runId}:model-fallback`;
  const keys = new Set(
    sessionManager
      .getEntries()
      .filter((entry) => entry.type === "message")
      .map((entry) => asMessageRecord(entry.message)?.idempotencyKey)
      .filter((key): key is string => typeof key === "string"),
  );
  if (!keys.has(base)) {
    return base;
  }
  let ordinal = 2;
  while (keys.has(`${base}:${ordinal}`)) {
    ordinal += 1;
  }
  return `${base}:${ordinal}`;
}

/**
 * Append a fallback transition through the runner's live SessionManager, then
 * mirror the same message into the Agent's in-memory context. This preserves
 * the transcript parent chain and makes the entry available to the candidate
 * model before it continues the failed turn.
 */
export function appendFallbackTransitionSystemEntry(params: {
  session: AgentSession;
  sessionManager: SessionManager;
  transition: ModelFallbackTransition;
  runId: string;
  resumeFailedTurn?: boolean;
  now?: number;
}): SystemEntryAgentMessage {
  const { transition } = params;
  if (params.resumeFailedTurn) {
    const messages = params.session.agent.state.messages;
    const trailingMessage = asMessageRecord(messages.at(-1));
    if (isFailedAssistantMessage(trailingMessage)) {
      // Match Pi's automatic-retry behaviour: keep the error in the durable
      // transcript, but replace it in model context with the typed explanation.
      params.session.agent.replaceMessages(messages.slice(0, -1));
    }
  }
  const stateMatch = params.session.agent.state.messages.findLast((message) =>
    matchesFallbackTransition({ message, transition, runId: params.runId }),
  ) as SystemEntryAgentMessage | undefined;
  if (stateMatch) {
    return stateMatch;
  }

  const transcriptMatch = params.sessionManager
    .getEntries()
    .filter((entry) => entry.type === "message")
    .map((entry) => entry.message)
    .findLast((message) =>
      matchesFallbackTransition({ message, transition, runId: params.runId }),
    ) as SystemEntryAgentMessage | undefined;
  if (transcriptMatch) {
    // A compaction can omit the existing entry from the reconstructed model
    // context. Re-add it in memory without writing a duplicate transcript card.
    params.session.agent.appendMessage(transcriptMatch);
    return transcriptMatch;
  }

  const from = formatModelRef(transition.fromProvider, transition.fromModel);
  const to = formatModelRef(transition.toProvider, transition.toModel);
  const reason = transition.reason.trim();
  const entry = buildSystemEntryMessage({
    type: "model-fallback",
    severity: "warn",
    text: `Attempting model fallback from ${from} to ${to}${reason ? ` (${reason})` : ""}.`,
    rollupKey: `${transition.fromProvider}:model-fallback`,
    data: {
      fromProvider: transition.fromProvider,
      fromModel: transition.fromModel,
      toProvider: transition.toProvider,
      toModel: transition.toModel,
      reason,
      runId: params.runId,
      attempt: transition.attempt,
    },
    idempotencyKey: nextFallbackIdempotencyKey(params.sessionManager, params.runId),
    ...(params.now !== undefined ? { now: params.now } : {}),
  });

  params.sessionManager.appendMessage(entry);
  params.session.agent.appendMessage(entry);
  return entry;
}

/** Continue from the typed fallback entry without appending another user prompt. */
export async function continueFailedTurn(
  session: AgentSession,
  fallbackEntryIdempotencyKey: string,
): Promise<void> {
  let messages = session.agent.state.messages;
  const trailingMessage = asMessageRecord(messages.at(-1));
  if (isFailedAssistantMessage(trailingMessage)) {
    // Defensive parity with Pi's automatic retry for direct helper callers.
    session.agent.replaceMessages(messages.slice(0, -1));
    messages = session.agent.state.messages;
  }
  // History sanitization removes openclawSystem before the provider seam but
  // preserves the stable entry identity and internal-system provenance.
  const hasFallbackEntry = messages.some((message) => {
    const record = asMessageRecord(message);
    const provenance = asMessageRecord(record?.provenance);
    return (
      record?.idempotencyKey === fallbackEntryIdempotencyKey &&
      record.role === "user" &&
      provenance?.kind === "internal_system"
    );
  });
  if (!hasFallbackEntry || asMessageRecord(messages.at(-1))?.role === "assistant") {
    throw new Error(
      "Fallback continuation requires its typed system entry in the current model context",
    );
  }

  await session.agent.continue();

  // AgentSession.prompt() waits for Pi's automatic retry chain after the core
  // Agent settles. AgentSession does not expose the same continuation wrapper,
  // although its runtime method is present, so mirror prompt() here.
  const waitForRetry = (
    session as unknown as {
      waitForRetry?: () => Promise<void>;
    }
  ).waitForRetry;
  if (typeof waitForRetry === "function") {
    await waitForRetry.call(session);
  }
}
