import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

/**
 * The full text of each recently masked tool result, held in memory so the
 * agent can ask for it back with `tool_result_unmask`. It is never written to
 * disk: what the transcript keeps is the masked copy (content and details).
 *
 * Held per chat (session key) AND tool call id, because some providers number
 * tool calls `call_0`, `call_1` in every chat: an id alone would hand one
 * chat's secret to another. Bounded in count and age; a restart forgets it,
 * and the tool then says to run the original tool again. One store per
 * process even when a bundle loads this module twice, as the vault runtime is
 * (`vault/runtime.ts`): the adapter that holds and the tool that reads must
 * see the same map.
 */

export const HOLD_MS = 30 * 60_000;
/** Per chat, so one chat printing a key in a loop cannot push out another's. */
export const MAX_HELD_PER_CHAT = 16;
export const MAX_HELD = 256;

export type HeldToolResult = {
  toolName: string;
  content: AgentToolResult<unknown>["content"];
  names: string[];
  heldAt: number;
};

const held = resolveGlobalSingleton<Map<string, HeldToolResult>>(
  Symbol.for("player-one.tool-result-unmask.held"),
  () => new Map(),
);

function keyOf(sessionKey: string, toolCallId: string): string {
  return `${sessionKey}\u0000${toolCallId}`;
}

function prune(now: number, sessionKey?: string): void {
  for (const [key, entry] of held) {
    if (now - entry.heldAt >= HOLD_MS) {
      held.delete(key);
    }
  }
  // Oldest first: a Map iterates in insertion order.
  if (sessionKey !== undefined) {
    const prefix = keyOf(sessionKey, "");
    const chatKeys = [...held.keys()].filter((key) => key.startsWith(prefix));
    for (const key of chatKeys.slice(0, Math.max(0, chatKeys.length - MAX_HELD_PER_CHAT))) {
      held.delete(key);
    }
  }
  for (const key of held.keys()) {
    if (held.size <= MAX_HELD) {
      break;
    }
    held.delete(key);
  }
}

export function holdUnmaskedResult(params: {
  sessionKey: string;
  toolCallId: string;
  toolName: string;
  content: AgentToolResult<unknown>["content"];
  names: string[];
  now?: number;
}): void {
  const now = params.now ?? Date.now();
  const key = keyOf(params.sessionKey, params.toolCallId);
  held.delete(key);
  held.set(key, { toolName: params.toolName, content: params.content, names: params.names, heldAt: now });
  prune(now, params.sessionKey);
}

/** The held full result for this chat's tool call, while it is still held. */
export function readUnmaskedResult(
  sessionKey: string,
  toolCallId: string,
  now = Date.now(),
): HeldToolResult | undefined {
  prune(now);
  return held.get(keyOf(sessionKey, toolCallId));
}

export function resetUnmaskStoreForTests(): void {
  held.clear();
}
