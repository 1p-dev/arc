/**
 * The `sessionOverrides` bag `chat.appendMessage` accepts on a start-turn, and
 * its validation.
 *
 * Split out of `chat-append.ts` by plugin-migration chunk 09 series B, bodies
 * verbatim by line range. Every refusal sentence is what a caller renders --
 * none of the UI call sites branches on the error code.
 */
import { readStartSkills } from "../../../sessions/start-skills.js";

export type ChatSessionOverrides = {
  model?: string | null;
  thinkingLevel?: string | null;
  fastMode?: boolean | null;
  verboseLevel?: string | null;
  reasoningLevel?: string | null;
  responseUsage?: "off" | "tokens" | "full" | "on" | null;
  elevatedLevel?: string | null;
  /** Skills the new chat starts with (sessions/start-skills.ts). */
  skills?: string[];
  /**
   * The account pool a new chat starts on (`agent` RPC `SessionOverridesSchema.poolId`). Accepted only where the
   * caller passes `allowPool`: the composer queue, which stamps it for an owner connection alone
   * (`chat-queue.ts`). `chat.appendMessage` still refuses it.
   */
  poolId?: string | null;
  /** Whether helpers started from the chat inherit `poolId`. Accepted with `poolId` only, as above. */
  poolCoversChildren?: boolean;
};

const CHAT_SESSION_OVERRIDE_KEYS = new Set<keyof ChatSessionOverrides>([
  "model",
  "thinkingLevel",
  "fastMode",
  "verboseLevel",
  "reasoningLevel",
  "responseUsage",
  "elevatedLevel",
  "skills",
]);

const CHAT_SESSION_POOL_KEYS = new Set<keyof ChatSessionOverrides>(["poolId", "poolCoversChildren"]);

export function parseChatSessionOverrides(
  raw: unknown,
  options: { allowPool?: boolean } = {},
): { ok: true; value?: ChatSessionOverrides } | { ok: false; message: string } {
  if (raw === undefined) {
    return { ok: true };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, message: "sessionOverrides must be an object" };
  }
  const parsed: ChatSessionOverrides = {};
  for (const [rawKey, value] of Object.entries(raw)) {
    const key = rawKey as keyof ChatSessionOverrides;
    const poolKey = CHAT_SESSION_POOL_KEYS.has(key);
    if (!CHAT_SESSION_OVERRIDE_KEYS.has(key) && !(poolKey && options.allowPool === true)) {
      return { ok: false, message: `sessionOverrides contains an unsupported field: ${rawKey}` };
    }
    if (key === "poolCoversChildren") {
      if (typeof value !== "boolean") {
        return { ok: false, message: "sessionOverrides.poolCoversChildren must be a boolean" };
      }
      parsed.poolCoversChildren = value;
      continue;
    }
    if (key === "skills") {
      const skills = readStartSkills(value);
      if (!skills.ok) {
        return { ok: false, message: skills.message };
      }
      if (skills.value) {
        parsed.skills = skills.value;
      }
      continue;
    }
    if (key === "fastMode") {
      if (value !== null && typeof value !== "boolean") {
        return { ok: false, message: "sessionOverrides.fastMode must be a boolean or null" };
      }
    } else if (key === "responseUsage") {
      if (value !== null && value !== "off" && value !== "tokens" && value !== "full" && value !== "on") {
        return {
          ok: false,
          message: "sessionOverrides.responseUsage must be off, tokens, full, on, or null",
        };
      }
    } else if (value !== null && (typeof value !== "string" || value.length === 0)) {
      return {
        ok: false,
        message: `sessionOverrides.${key} must be a non-empty string or null`,
      };
    }
    (parsed as Record<string, unknown>)[key] = value;
  }
  return { ok: true, value: parsed };
}
