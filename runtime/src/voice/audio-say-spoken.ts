/**
 * The `audio_say` tool's name, and the words a transcript row says it spoke.
 *
 * A Speak back reply's spoken words live in the tool call's `text` argument,
 * which the web chat shows in the voice quote; the agent's reply text is only
 * what it adds (#78). Readers that quote a reply, such as the chat list's
 * preview, read the spoken words from here. Kept free of imports so those
 * readers do not load the tool and its speech providers.
 */

export const AUDIO_SAY_TOOL_NAME = "audio_say";

const TOOL_CALL_TYPES = new Set(["toolcall", "tool_use", "tool_call"]);

function callArguments(block: Record<string, unknown>): unknown {
  const args = block.arguments ?? block.input;
  if (typeof args !== "string") {
    return args;
  }
  try {
    return JSON.parse(args);
  } catch {
    return undefined;
  }
}

/** The text the row's last `audio_say` call spoke, or null when it made none. */
export function readAudioSaySpokenText(content: unknown): string | null {
  if (!Array.isArray(content)) {
    return null;
  }
  for (let i = content.length - 1; i >= 0; i--) {
    const block: unknown = content[i];
    if (!block || typeof block !== "object") {
      continue;
    }
    const record = block as Record<string, unknown>;
    if (typeof record.type !== "string" || !TOOL_CALL_TYPES.has(record.type.toLowerCase())) {
      continue;
    }
    if (record.name !== AUDIO_SAY_TOOL_NAME) {
      continue;
    }
    const args = callArguments(record);
    const text = args && typeof args === "object" ? (args as Record<string, unknown>).text : undefined;
    if (typeof text === "string" && text.trim()) {
      return text.trim();
    }
  }
  return null;
}
