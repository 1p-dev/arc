/**
 * A chat whose stored settings can't be read. The runtime refuses to run it, since it can't tell which account pool,
 * model or command limits the chat had, and says so in two ways: `settingsDamaged` on the answers that open or
 * describe the chat, and a refusal with `details.reason` on a message sent to it. Both are read here by their typed
 * marks, never by their words.
 */

/** `details.reason` of a refused send (`DAMAGED_SESSION_ROW_CODE` in the runtime's `config/sessions/damaged-row.ts`). */
const DAMAGED_CHAT_REASON = "chat_settings_damaged";

export interface DamagedChat {
  /**
   * Whether a new chat can take this one's place. False for a chat with a fixed address (an agent's main chat, a
   * channel's, a scheduled job's), which can only be reset. The runtime decides it; never work it out from the key.
   */
  replaceable: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The mark on an answer about a chat (`chat.activity`, `sessions.messages.open`, `routing.test`); null for a healthy chat. */
export function readDamagedChat(payload: unknown): DamagedChat | null {
  if (!isRecord(payload) || !isRecord(payload.settingsDamaged)) return null;
  return { replaceable: payload.settingsDamaged.replaceable === true };
}

/** The mark on a refused send, with the runtime's sentence; null for any other refusal. */
export function readDamagedChatRefusal(error: unknown): (DamagedChat & { message: string }) | null {
  if (!isRecord(error) || !isRecord(error.details) || error.details.reason !== DAMAGED_CHAT_REASON) return null;
  return {
    replaceable: error.details.replaceable === true,
    message: typeof error.message === "string" && error.message.trim() ? error.message.trim() : DAMAGED_CHAT_TITLE,
  };
}

export const DAMAGED_CHAT_TITLE = "This chat's settings are damaged";

/** What the card says and offers. The page holds the words, so the card reads the same after a send and after a reload. */
export function damagedChatWords({ replaceable }: DamagedChat): { text: string; button: string } {
  return replaceable
    ? {
        text: "Arc can't read this chat's settings, so it didn't run. Start a new chat to carry on.",
        button: "Start a new chat",
      }
    : {
        text:
          "Arc can't read this chat's settings, so it didn't run. Resetting starts a new conversation here; the old " +
          "messages stay on Arc's disk, but after that no page in Arc opens them. The chat's settings go back to their defaults, " +
          "so another account pool may pay. It may also be allowed to run more commands than before.",
        button: "Reset this chat",
      };
}
