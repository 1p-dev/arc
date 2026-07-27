import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  isToolsLoadContinuationInputProvenance,
  normalizeInputProvenance,
  type InputProvenance,
} from "./input-provenance.js";

export const TEAM_CHAT_DELIVERY_MODES = ["wake", "next-turn"] as const;
export const TEAM_CHAT_DIRECTIONS = ["incoming", "outgoing", "notice"] as const;
export const TEAM_CHAT_SYNC_WAIT_MAX_SECONDS = 30;
export const TEAM_CHAT_MAX_CAUSAL_HOPS = 14;

export type TeamChatDeliveryMode = (typeof TEAM_CHAT_DELIVERY_MODES)[number];
export type TeamChatDirection = (typeof TEAM_CHAT_DIRECTIONS)[number];

export type TeamChatCausalChain = {
  id: string;
  hop: number;
};

export type TeamChatRecord = {
  threadId: string;
  /** Public correlation for this message. Routing never depends on it. */
  replyId?: string;
  /** Optional correlations to one or more earlier agent messages. */
  replyTo?: string[];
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
  /** Deprecated wire compatibility. Explicit teammate sends own every reply. */
  captureReply?: boolean;
  /** Legacy run correlation retained for old persisted input records. */
  runId?: string;
  sessionKey?: string;
  /** Deprecated wire compatibility. Routing never reads this for new messages. */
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

function readOptionalStrings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const values = [
    ...new Set(
      value
        .map((item) => readOptionalString(item))
        .filter((item): item is string => Boolean(item)),
    ),
  ];
  return values.length > 0 ? values : undefined;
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
    replyId: readOptionalString(record.replyId),
    replyTo: readOptionalStrings(record.replyTo),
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
  if (role === "user" && context.record.direction === "incoming") {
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
  // Assistant history is never transport. Replies are explicit teammate
  // sends, so annotating a final answer would recreate turn-based capture.
  return message;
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
  if (teamChat.direction !== "incoming") {
    return message;
  }
  const metadata = [
    `thread=${teamChat.threadId}`,
    `fromSessionKey=${teamChat.fromSessionKey}`,
    teamChat.replyId ? `replyId=${teamChat.replyId}` : undefined,
    teamChat.replyTo?.length ? `replyTo=${teamChat.replyTo.join(",")}` : undefined,
  ]
    .filter(Boolean)
    .join(" ");
  const prefix = `[Team chat: message from agent "${teamChat.fromAgentId}", not the operator]`;
  return `${prefix}\n[${metadata}]\n\n${message}`;
}

const RESERVED_TEAM_CHAT_HEADER_RE =
  /^(?:\[Team chat notice\]|\[Team chat: (?:you sent this to agent "[^"\r\n]+"|message from agent "[^"\r\n]+", not the operator|message from another agent, not the operator)\])(?:[ \t].*)?$/;
const RESERVED_TEAM_CHAT_METADATA_RE = /^\[thread=[^\]\r\n]+(?: [^\]\r\n]+)*\]$/;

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
