/**
 * Reading a subagent's reply out of its session transcript, as returned by the
 * plugin runtime's `subagent.getSessionMessages`. One owner for the shape
 * (`{ role, content }` with content a string or an array of text parts), used
 * by every flow-runtime path that turns a subagent run into a result: agent
 * calls (flowRuntimeGateway) and healing outcomes (flowRuntimeHealing).
 */

/** The text of the most recent assistant message that has any, or "". */
export function extractLastAssistantText(messages: unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as Record<string, unknown> | undefined;
    if (!msg || msg.role !== "assistant") {
      continue;
    }
    const text = extractContentText(msg.content);
    if (text.trim()) {
      return text.trim();
    }
  }
  return "";
}

/** Flatten a message's content (string, or parts carrying `text`) to one string. */
export function extractContentText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      parts.push(part);
      continue;
    }
    if (!part || typeof part !== "object") {
      continue;
    }
    const obj = part as Record<string, unknown>;
    if (typeof obj.text === "string") {
      parts.push(obj.text);
    }
  }
  return parts.join("\n");
}
