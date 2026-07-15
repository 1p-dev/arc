import type { AgentSession, SessionManager } from "@mariozechner/pi-coding-agent";
import {
  buildSystemEntryMessage,
  type InputSystemEntry,
  type SystemEntryAgentMessage,
} from "../../../sessions/system-entry.js";

function asMessageRecord(message: unknown): Record<string, unknown> | undefined {
  return message && typeof message === "object" && !Array.isArray(message)
    ? (message as Record<string, unknown>)
    : undefined;
}

function hasIdempotencyKey(message: unknown, idempotencyKey: string): boolean {
  const record = asMessageRecord(message);
  const provenance = asMessageRecord(record?.provenance);
  return (
    record?.role === "user" &&
    record.idempotencyKey === idempotencyKey &&
    provenance?.kind === "internal_system"
  );
}

function findExistingEntry(params: {
  session: AgentSession;
  sessionManager: SessionManager;
  idempotencyKey: string;
}): SystemEntryAgentMessage | undefined {
  const stateMatch = params.session.agent.state.messages.findLast((message) =>
    hasIdempotencyKey(message, params.idempotencyKey),
  );
  if (stateMatch) {
    return stateMatch as SystemEntryAgentMessage;
  }
  return params.sessionManager
    .getEntries()
    .filter((entry) => entry.type === "message")
    .map((entry) => entry.message)
    .findLast((message) => hasIdempotencyKey(message, params.idempotencyKey)) as
    | SystemEntryAgentMessage
    | undefined;
}

async function waitForAutomaticRetry(session: AgentSession): Promise<void> {
  const waitForRetry = (
    session as unknown as {
      waitForRetry?: () => Promise<void>;
    }
  ).waitForRetry;
  if (typeof waitForRetry === "function") {
    await waitForRetry.call(session);
  }
}

export type InputSystemEntryTurnResult =
  | { status: "continued"; entry: SystemEntryAgentMessage }
  | { status: "duplicate"; entry: SystemEntryAgentMessage };

/**
 * Append a canonical typed entry through the live writer and continue it as
 * the turn input. A duplicate is a complete no-op, including no provider call.
 */
export async function runInputSystemEntryTurn(params: {
  session: AgentSession;
  sessionManager: SessionManager;
  input: InputSystemEntry;
  now?: number;
}): Promise<InputSystemEntryTurnResult> {
  const existing = findExistingEntry({
    session: params.session,
    sessionManager: params.sessionManager,
    idempotencyKey: params.input.idempotencyKey,
  });
  if (existing) {
    return { status: "duplicate", entry: existing };
  }

  const entry = buildSystemEntryMessage({
    ...params.input,
    ...(params.now !== undefined ? { now: params.now } : {}),
  });
  params.sessionManager.appendMessage(entry);
  params.session.agent.appendMessage(entry);

  await params.session.agent.continue();
  await waitForAutomaticRetry(params.session);
  return { status: "continued", entry };
}
