import type { AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";
import {
  areAgentTimeContextsInSameMinute,
  buildAgentRequestTimeContext,
} from "../../current-time.js";

export const REPLY_TIME_CONTEXT_CUSTOM_TYPE = "openclaw.reply_time_context";

const TIME_BEARING_CUSTOM_TYPES = new Set([
  "openclaw.inbound_context",
  "openclaw.mid_turn_message",
  REPLY_TIME_CONTEXT_CUSTOM_TYPE,
]);
const AGENT_TIME_CONTEXT_PATTERN = /\[system\] time: [^\r\n]+? \[\/system\]/g;

type ReplyTimeAgent = {
  readonly state: { messages: AgentMessage[] };
  subscribe: (listener: (event: AgentEvent) => void) => () => void;
};

type ReplyTimeAgentRuntime = ReplyTimeAgent & {
  dequeueSteeringMessages: () => AgentMessage[];
  dequeueFollowUpMessages: () => AgentMessage[];
};

function readCustomText(message: AgentMessage): string | undefined {
  const record = message as unknown as {
    role?: unknown;
    customType?: unknown;
    content?: unknown;
  };
  if (
    record.role !== "custom" ||
    typeof record.customType !== "string" ||
    !TIME_BEARING_CUSTOM_TYPES.has(record.customType)
  ) {
    return undefined;
  }
  if (typeof record.content === "string") {
    return record.content;
  }
  if (!Array.isArray(record.content)) {
    return undefined;
  }
  return record.content
    .map((block) => {
      const textBlock = block as { type?: unknown; text?: unknown };
      return textBlock.type === "text" && typeof textBlock.text === "string" ? textBlock.text : "";
    })
    .join("\n");
}

function findLatestTimeContext(messages: AgentMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const text = readCustomText(messages[index]);
    if (!text) {
      continue;
    }
    const matches = text.match(AGENT_TIME_CONTEXT_PATTERN);
    const latest = matches?.at(-1);
    if (latest) {
      return latest;
    }
  }
  return undefined;
}

function buildReplyTimeMessage(timestamp: number, context: string): AgentMessage {
  return {
    role: "custom",
    customType: REPLY_TIME_CONTEXT_CUSTOM_TYPE,
    content: context,
    display: false,
    details: { source: "reply_time" },
    timestamp,
  } as AgentMessage;
}

/**
 * Add hidden reply timestamps through Pi's pending-message seam. Pi naturally
 * places these messages after the current user/tool input and before the next
 * provider call, so the current agent sees them and the transcript persists
 * them in the same order. No changing value enters the base prompt.
 */
export function installAgentReplyTimeContext(params: {
  agent: ReplyTimeAgent;
  now?: () => number;
}): () => void {
  const now = params.now ?? Date.now;
  const agent = params.agent as ReplyTimeAgentRuntime;
  const originalDequeueSteeringMessages = agent.dequeueSteeringMessages;
  const originalDequeueFollowUpMessages = agent.dequeueFollowUpMessages;
  if (
    typeof originalDequeueSteeringMessages !== "function" ||
    typeof originalDequeueFollowUpMessages !== "function"
  ) {
    throw new Error("Pi agent reply-time queue seam is unavailable");
  }

  let forceNextReply = !agent.state.messages.some((message) => message.role === "assistant");
  let steeringPollPrecedesReply = false;

  const addReplyContext = (messages: AgentMessage[], replyWillFollow: boolean): AgentMessage[] => {
    if (!replyWillFollow) {
      return messages;
    }

    const timestamp = now();
    const context = buildAgentRequestTimeContext(timestamp);
    const force = forceNextReply;
    forceNextReply = false;
    const latestContext = findLatestTimeContext([...agent.state.messages, ...messages]);
    if (!force && areAgentTimeContextsInSameMinute(latestContext, context)) {
      return messages;
    }
    return [...messages, buildReplyTimeMessage(timestamp, context)];
  };

  const dequeueSteeringMessages = () => {
    const messages = originalDequeueSteeringMessages.call(agent);
    const replyWillFollow = steeringPollPrecedesReply || messages.length > 0;
    steeringPollPrecedesReply = false;
    return addReplyContext(messages, replyWillFollow);
  };
  const dequeueFollowUpMessages = () => {
    const messages = originalDequeueFollowUpMessages.call(agent);
    return addReplyContext(messages, messages.length > 0);
  };

  agent.dequeueSteeringMessages = dequeueSteeringMessages;
  agent.dequeueFollowUpMessages = dequeueFollowUpMessages;
  const unsubscribe = agent.subscribe((event) => {
    if (event.type === "agent_start") {
      steeringPollPrecedesReply = true;
    } else if (event.type === "turn_end") {
      steeringPollPrecedesReply = event.toolResults.length > 0;
    }
  });

  return () => {
    unsubscribe();
    if (agent.dequeueSteeringMessages === dequeueSteeringMessages) {
      agent.dequeueSteeringMessages = originalDequeueSteeringMessages;
    }
    if (agent.dequeueFollowUpMessages === dequeueFollowUpMessages) {
      agent.dequeueFollowUpMessages = originalDequeueFollowUpMessages;
    }
  };
}
