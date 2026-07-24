import type { AgentMessage } from "@mariozechner/pi-agent-core";
import {
  isToolsLoadContinuationInputProvenance,
  normalizeInputProvenance,
  type InputProvenance,
} from "./input-provenance.js";

export const TEAM_CHAT_DELIVERY_MODES = ["wake", "next-turn"] as const;
export const TEAM_CHAT_DIRECTIONS = ["incoming", "outgoing", "notice"] as const;
export const TEAM_CHAT_SYNC_WAIT_MAX_SECONDS = 30;
export const TEAM_CHAT_MAX_CAUSAL_HOPS = 14;
const TEAM_CHAT_SILENT_REPLIES = new Set(["NO_REPLY", "REPLY_SKIP", "ANNOUNCE_SKIP"]);

export type TeamChatDeliveryMode = (typeof TEAM_CHAT_DELIVERY_MODES)[number];
export type TeamChatDirection = (typeof TEAM_CHAT_DIRECTIONS)[number];

export type TeamChatCausalChain = {
  id: string;
  hop: number;
};

export function isSilentTeamChatReply(value: string): boolean {
  return TEAM_CHAT_SILENT_REPLIES.has(value.trim());
}

export type TeamChatRecord = {
  threadId: string;
  fromAgentId: string;
  fromSessionKey: string;
  toAgentId: string;
  toSessionKey?: string;
  deliveryMode: TeamChatDeliveryMode;
  direction: TeamChatDirection;
  runId?: string;
  jobId?: string;
  taskId?: string;
  chain?: TeamChatCausalChain;
};

export type TeamChatReplyRoute = {
  deliver: boolean;
  channel?: string;
  accountId?: string;
  to?: string;
  threadId?: string;
  groupId?: string;
  groupChannel?: string;
  groupSpace?: string;
};

export type TeamChatRunContext = {
  record: TeamChatRecord;
  captureReply?: boolean;
  /**
   * With captureReply=true this is the canonical target run. On the receive-only
   * callback it remains that originating message correlation, so it deliberately
   * differs from the callback delivery run registered by the gateway.
   */
  runId?: string;
  sessionKey?: string;
  /** Exact originating route used when the persisted reply queues back. */
  replyRoute?: TeamChatReplyRoute;
};

export type TeamChatMessageDescriptor = {
  message: string;
  teamChat: TeamChatRecord;
  provenance?: InputProvenance;
};

function readOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function readRequiredString(value: unknown): string | undefined {
  return readOptionalString(value);
}

function isDeliveryMode(value: unknown): value is TeamChatDeliveryMode {
  return (
    typeof value === "string" && (TEAM_CHAT_DELIVERY_MODES as readonly string[]).includes(value)
  );
}

function isDirection(value: unknown): value is TeamChatDirection {
  return typeof value === "string" && (TEAM_CHAT_DIRECTIONS as readonly string[]).includes(value);
}

export function normalizeTeamChatCausalChain(value: unknown): TeamChatCausalChain | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const id = readRequiredString(raw.id);
  const hop = raw.hop;
  if (!id || typeof hop !== "number" || !Number.isSafeInteger(hop) || hop < 1) {
    return undefined;
  }
  return { id, hop };
}

export function normalizeTeamChatRecord(value: unknown): TeamChatRecord | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const threadId = readRequiredString(record.threadId);
  const fromAgentId = readRequiredString(record.fromAgentId);
  const fromSessionKey = readRequiredString(record.fromSessionKey);
  const toAgentId = readRequiredString(record.toAgentId);
  if (!threadId || !fromAgentId || !fromSessionKey || !toAgentId) {
    return undefined;
  }
  if (!isDeliveryMode(record.deliveryMode) || !isDirection(record.direction)) {
    return undefined;
  }
  return {
    threadId,
    fromAgentId,
    fromSessionKey,
    toAgentId,
    toSessionKey: readOptionalString(record.toSessionKey),
    deliveryMode: record.deliveryMode,
    direction: record.direction,
    runId: readOptionalString(record.runId),
    jobId: readOptionalString(record.jobId),
    taskId: readOptionalString(record.taskId),
    chain: normalizeTeamChatCausalChain(record.chain),
  };
}

export function normalizeTeamChatRunContext(value: unknown): TeamChatRunContext | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const record = normalizeTeamChatRecord(raw.record);
  if (!record) {
    return undefined;
  }
  return {
    record,
    captureReply: typeof raw.captureReply === "boolean" ? raw.captureReply : undefined,
    runId: readOptionalString(raw.runId),
    sessionKey: readOptionalString(raw.sessionKey),
    replyRoute: normalizeTeamChatReplyRoute(raw.replyRoute),
  };
}

function normalizeTeamChatReplyRoute(value: unknown): TeamChatReplyRoute | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  if (typeof raw.deliver !== "boolean") {
    return undefined;
  }
  return {
    deliver: raw.deliver,
    channel: readOptionalString(raw.channel),
    accountId: readOptionalString(raw.accountId),
    to: readOptionalString(raw.to),
    threadId: readOptionalString(raw.threadId),
    groupId: readOptionalString(raw.groupId),
    groupChannel: readOptionalString(raw.groupChannel),
    groupSpace: readOptionalString(raw.groupSpace),
  };
}

function hasTextContent(message: AgentMessage): boolean {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") {
    return content.trim().length > 0;
  }
  if (!Array.isArray(content)) {
    return false;
  }
  return content.some((block) => {
    if (!block || typeof block !== "object") {
      return false;
    }
    const raw = block as { type?: unknown; text?: unknown };
    return raw.type === "text" && typeof raw.text === "string" && raw.text.trim().length > 0;
  });
}

function hasToolCallContent(message: AgentMessage): boolean {
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return false;
  }
  return content.some((block) => {
    if (!block || typeof block !== "object") {
      return false;
    }
    const type = (block as { type?: unknown }).type;
    return type === "toolCall" || type === "tool_use";
  });
}

function isFinalAssistantReply(message: AgentMessage): boolean {
  if ((message as { role?: unknown }).role !== "assistant") {
    return false;
  }
  const stopReason = (message as { stopReason?: unknown }).stopReason;
  if (stopReason === "error" || stopReason === "aborted" || stopReason === "toolUse") {
    return false;
  }
  return hasTextContent(message) && !hasToolCallContent(message);
}

export function buildTeamChatReplyRecord(
  incoming: TeamChatRecord,
  params: { runId?: string; sessionKey?: string },
): TeamChatRecord {
  return {
    ...incoming,
    fromAgentId: incoming.toAgentId,
    fromSessionKey: params.sessionKey ?? incoming.toSessionKey ?? incoming.fromSessionKey,
    toAgentId: incoming.fromAgentId,
    toSessionKey: incoming.fromSessionKey,
    direction: "outgoing",
    runId: params.runId ?? incoming.runId,
  };
}

export function applyTeamChatToPersistedMessage(
  message: AgentMessage,
  context: TeamChatRunContext | undefined,
): AgentMessage {
  if (!context) {
    return message;
  }
  const raw = message as unknown as Record<string, unknown>;
  if (normalizeTeamChatRecord(raw.teamChat)) {
    return message;
  }
  const role = raw.role;
  if (role === "user") {
    if (isToolsLoadContinuationInputProvenance(raw.provenance)) {
      return message;
    }
    return {
      ...raw,
      teamChat: {
        ...context.record,
        runId: context.runId ?? context.record.runId,
      },
    } as unknown as AgentMessage;
  }
  if (role !== "assistant" || context.captureReply !== true || !isFinalAssistantReply(message)) {
    return message;
  }
  return {
    ...raw,
    teamChat: buildTeamChatReplyRecord(context.record, {
      runId: context.runId,
      sessionKey: context.sessionKey,
    }),
  } as unknown as AgentMessage;
}

export function normalizeTeamChatMessageDescriptor(
  value: unknown,
): TeamChatMessageDescriptor | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const message = readRequiredString(raw.message);
  const teamChat = normalizeTeamChatRecord(raw.teamChat);
  if (!message || !teamChat) {
    return undefined;
  }
  return {
    message,
    teamChat,
    provenance: normalizeInputProvenance(raw.provenance),
  };
}

export function extractTeamChatMessageDescriptors(message: AgentMessage): {
  message: AgentMessage;
  descriptors: TeamChatMessageDescriptor[];
} {
  if ((message as { role?: unknown }).role !== "toolResult") {
    return { message, descriptors: [] };
  }
  const raw = message as unknown as Record<string, unknown>;
  const details = raw.details;
  if (!details || typeof details !== "object" || Array.isArray(details)) {
    return { message, descriptors: [] };
  }
  const detailRecord = details as Record<string, unknown>;
  if (!("teamChatMessages" in detailRecord)) {
    return { message, descriptors: [] };
  }
  const descriptors = Array.isArray(detailRecord.teamChatMessages)
    ? detailRecord.teamChatMessages
        .map((value) => normalizeTeamChatMessageDescriptor(value))
        .filter((value): value is TeamChatMessageDescriptor => Boolean(value))
    : [];
  const nextDetails = { ...detailRecord };
  delete nextDetails.teamChatMessages;
  const next = { ...raw };
  if (Object.keys(nextDetails).length > 0) {
    next.details = nextDetails;
  } else {
    delete next.details;
  }
  return { message: next as unknown as AgentMessage, descriptors };
}

export function buildTeamChatTranscriptMessage(
  descriptor: TeamChatMessageDescriptor,
  timestamp = Date.now(),
): AgentMessage {
  return {
    role: "user",
    content: descriptor.message,
    timestamp,
    teamChat: descriptor.teamChat,
    ...(descriptor.provenance ? { provenance: descriptor.provenance } : {}),
  } as unknown as AgentMessage;
}

export function buildTeamChatModelText(message: string, teamChat: TeamChatRecord): string {
  const metadata = [
    `thread=${teamChat.threadId}`,
    teamChat.runId ? `run=${teamChat.runId}` : undefined,
  ]
    .filter(Boolean)
    .join(" ");
  const prefix =
    teamChat.direction === "outgoing"
      ? `[Team chat: you sent this to agent "${teamChat.toAgentId}"]`
      : teamChat.direction === "notice"
        ? "[Team chat notice]"
        : `[Team chat: message from agent "${teamChat.fromAgentId}", not the operator]`;
  return `${prefix}\n[${metadata}]\n\n${message}`;
}

const RESERVED_TEAM_CHAT_HEADER_RE =
  /^(?:\[Team chat notice\]|\[Team chat: (?:you sent this to agent "[^"\r\n]+"|message from agent "[^"\r\n]+", not the operator|message from another agent, not the operator)\])(?:[ \t].*)?$/;
const RESERVED_TEAM_CHAT_METADATA_RE = /^\[thread=[^\]\r\n]+\]$/;

/** Remove a copied model-only team-chat envelope from the start of assistant prose. */
export function stripTeamChatModelEnvelope(text: string): string {
  const start = text.search(/\S/);
  if (start < 0) return text;
  const firstBreak = text.indexOf("\n", start);
  const firstEnd = firstBreak < 0 ? text.length : firstBreak;
  const firstLine = text.slice(start, firstEnd).replace(/\r$/, "");
  if (!RESERVED_TEAM_CHAT_HEADER_RE.test(firstLine)) return text;

  let cursor = firstBreak < 0 ? text.length : firstBreak + 1;
  const secondBreak = text.indexOf("\n", cursor);
  const secondEnd = secondBreak < 0 ? text.length : secondBreak;
  const secondLine = text.slice(cursor, secondEnd).replace(/\r$/, "").trim();
  if (RESERVED_TEAM_CHAT_METADATA_RE.test(secondLine)) {
    cursor = secondBreak < 0 ? text.length : secondBreak + 1;
  }
  return text.slice(cursor).trimStart();
}

export function stripTeamChatModelEnvelopeFromAssistantMessage(
  message: AgentMessage,
): AgentMessage {
  const raw = message as unknown as Record<string, unknown>;
  if (raw.role !== "assistant") return message;
  if (typeof raw.content === "string") {
    const content = stripTeamChatModelEnvelope(raw.content);
    return content === raw.content ? message : ({ ...raw, content } as unknown as AgentMessage);
  }
  if (!Array.isArray(raw.content)) return message;
  const index = raw.content.findIndex(
    (block) =>
      block &&
      typeof block === "object" &&
      !Array.isArray(block) &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string",
  );
  if (index < 0) return message;
  const block = raw.content[index] as Record<string, unknown>;
  const text = stripTeamChatModelEnvelope(block.text as string);
  if (text === block.text) return message;
  const content = [...raw.content];
  content[index] = { ...block, text };
  return { ...raw, content } as unknown as AgentMessage;
}
