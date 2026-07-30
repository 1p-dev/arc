type TodoRenderMessage = {
  id: string;
  content: readonly unknown[];
};

type TodoToolCall = {
  type: "tool-call";
  toolName: "todo";
  toolCallId?: string;
};

function isTodoToolCall(value: unknown): value is TodoToolCall {
  if (!value || typeof value !== "object") return false;
  const part = value as Record<string, unknown>;
  return part.type === "tool-call" && part.toolName === "todo";
}

export function todoCallRenderKey(
  messageId: string,
  toolCallId: string | undefined,
  todoIndex: number,
): string {
  return JSON.stringify([
    messageId,
    toolCallId ? "id" : "index",
    toolCallId || todoIndex,
  ]);
}

export function findLatestTodoCallRenderKey(
  messages: readonly TodoRenderMessage[],
): string | null {
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
    const message = messages[messageIndex];
    let todoIndex = 0;
    let latestInMessage: string | null = null;

    for (const part of message.content) {
      if (!isTodoToolCall(part)) continue;
      latestInMessage = todoCallRenderKey(message.id, part.toolCallId, todoIndex);
      todoIndex += 1;
    }

    if (latestInMessage) return latestInMessage;
  }

  return null;
}
