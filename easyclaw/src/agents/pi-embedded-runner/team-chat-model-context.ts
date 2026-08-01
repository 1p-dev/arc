import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import { buildTeamChatModelMarker, type TeamChatRecord } from "../../sessions/team-chat.js";

/** Add teammate attribution to the provider copy without changing session state. */
export function annotateLatestIncomingTeamChatMessageForModel(
  messages: AgentMessage[],
  teamChat?: TeamChatRecord,
): AgentMessage[] {
  if (teamChat?.direction !== "incoming") {
    return messages;
  }
  const marker = buildTeamChatModelMarker(teamChat);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as unknown as Record<string, unknown>;
    if (message.role !== "user") {
      continue;
    }
    const provenance = message.provenance as Record<string, unknown> | undefined;
    if (provenance?.kind === "internal_system") {
      continue;
    }
    const content = message.content;
    if (typeof content === "string") {
      if (content.startsWith(marker)) {
        return messages;
      }
      const annotated = messages.slice();
      annotated[index] = { ...message, content: `${marker}\n\n${content}` } as AgentMessage;
      return annotated;
    }
    if (!Array.isArray(content)) {
      continue;
    }
    const textIndex = content.findIndex(
      (block) =>
        block !== null &&
        typeof block === "object" &&
        !Array.isArray(block) &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string",
    );
    if (textIndex === -1) {
      continue;
    }
    const block = content[textIndex] as Record<string, unknown>;
    const text = block.text as string;
    if (text.startsWith(marker)) {
      return messages;
    }
    const annotatedContent = content.slice();
    annotatedContent[textIndex] = { ...block, text: `${marker}\n\n${text}` };
    const annotated = messages.slice();
    annotated[index] = { ...message, content: annotatedContent } as AgentMessage;
    return annotated;
  }
  return messages;
}

/** Apply teammate attribution at the provider boundary, never to session state. */
export function wrapStreamFnAnnotateIncomingTeamChat(
  baseFn: StreamFn,
  teamChat?: TeamChatRecord,
): StreamFn {
  if (teamChat?.direction !== "incoming") {
    return baseFn;
  }
  return (model, context, options) => {
    const messages = (context as unknown as { messages?: unknown })?.messages;
    if (!Array.isArray(messages)) {
      return baseFn(model, context, options);
    }
    const annotated = annotateLatestIncomingTeamChatMessageForModel(
      messages as AgentMessage[],
      teamChat,
    );
    if (annotated === messages) {
      return baseFn(model, context, options);
    }
    const nextContext = {
      ...(context as unknown as Record<string, unknown>),
      messages: annotated,
    } as unknown;
    return baseFn(model, nextContext as typeof context, options);
  };
}
