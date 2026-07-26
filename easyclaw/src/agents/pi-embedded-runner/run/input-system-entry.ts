import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import {
  buildSystemEntryMessage,
  type InputSystemEntry,
  type SystemEntryAgentMessage,
} from "../../../sessions/system-entry.js";

export const SYSTEM_ENTRY_TOOLS_UNAVAILABLE_MODEL_NOTICE =
  "[Tool availability] No tools are available on this turn.";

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

function appendToolsUnavailableNotice(content: unknown): unknown {
  if (typeof content === "string") {
    return content.includes(SYSTEM_ENTRY_TOOLS_UNAVAILABLE_MODEL_NOTICE)
      ? content
      : `${content}\n\n${SYSTEM_ENTRY_TOOLS_UNAVAILABLE_MODEL_NOTICE}`;
  }
  if (!Array.isArray(content)) {
    return content;
  }
  const index = content.findIndex(
    (block) =>
      block &&
      typeof block === "object" &&
      !Array.isArray(block) &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string",
  );
  if (index === -1) {
    return [...content, { type: "text", text: SYSTEM_ENTRY_TOOLS_UNAVAILABLE_MODEL_NOTICE }];
  }
  const block = content[index] as { type: "text"; text: string };
  if (block.text.includes(SYSTEM_ENTRY_TOOLS_UNAVAILABLE_MODEL_NOTICE)) {
    return content;
  }
  const blocks = [...content];
  blocks[index] = {
    ...block,
    text: `${block.text}\n\n${SYSTEM_ENTRY_TOOLS_UNAVAILABLE_MODEL_NOTICE}`,
  };
  return blocks;
}

function withToolsUnavailableModelNotice(entry: AgentMessage): AgentMessage {
  const raw = entry as unknown as Record<string, unknown>;
  const content = appendToolsUnavailableNotice(raw.content);
  return content === raw.content ? entry : ({ ...raw, content } as unknown as AgentMessage);
}

/**
 * Reapply the transient notice when a persisted system-entry turn is retried
 * with another provider. The notice never enters the SessionManager copy.
 */
export function prepareInputSystemEntryRetryForModel(params: {
  messages: AgentMessage[];
  input: InputSystemEntry;
  disableTools?: boolean;
}): AgentMessage[] {
  if (!params.disableTools) {
    return params.messages;
  }
  const index = params.messages.findLastIndex((message) =>
    hasIdempotencyKey(message, params.input.idempotencyKey),
  );
  if (index === -1) {
    return params.messages;
  }
  const entry = params.messages[index]!;
  const modelEntry = withToolsUnavailableModelNotice(entry);
  if (modelEntry === entry) {
    return params.messages;
  }
  const messages = [...params.messages];
  messages[index] = modelEntry;
  return messages;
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
 * the turn input. A duplicate skips the append and provider call but still
 * invokes the canonical-entry observer so a failed catalogue write can repair.
 * When tools are disabled, only the in-memory model copy receives the explicit
 * availability notice; the durable transcript and consumer UI stay unchanged.
 */
export async function runInputSystemEntryTurn(params: {
  session: AgentSession;
  sessionManager: SessionManager;
  input: InputSystemEntry;
  disableTools?: boolean;
  now?: number;
  /** Runs once the canonical entry exists, including duplicate-repair attempts. */
  onCanonicalEntry?: (entry: { timestamp: number }) => void;
}): Promise<InputSystemEntryTurnResult> {
  const existing = findExistingEntry({
    session: params.session,
    sessionManager: params.sessionManager,
    idempotencyKey: params.input.idempotencyKey,
  });
  if (existing) {
    params.onCanonicalEntry?.(existing);
    return { status: "duplicate", entry: existing };
  }

  const entry = buildSystemEntryMessage({
    ...params.input,
    ...(params.now !== undefined ? { now: params.now } : {}),
  });
  params.sessionManager.appendMessage(entry);
  params.onCanonicalEntry?.(entry);
  const modelEntry = params.disableTools ? withToolsUnavailableModelNotice(entry) : entry;
  params.session.agent.state.messages = [...params.session.agent.state.messages, modelEntry];

  await params.session.agent.continue();
  await waitForAutomaticRetry(params.session);
  return { status: "continued", entry };
}
