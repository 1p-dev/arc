import { MCP_CHANNEL_ID } from "../canon/channel-ids.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { isHttpApiSourceChannel } from "../sessions/remote-author.js";
import { pickStoredLastTurnFields } from "./pi-embedded-runner/run/session-last-turn-fields.js";

// Whose chat idle compaction is on for by default: the operator's own
// (private-repo/1p/plans/session-compaction-strategies/sections/06-idle.md#when-idle-is-on).
// The key alone cannot say: an app on the HTTP API or a webhook mints a
// session per call under a key it may choose, another instance opens chats,
// and every contact on a channel has a DM of their own. What can say is the
// session's stored last turn, which the runtime writes from the turn it ran
// (pi-embedded-runner/run/session-last-turn-store.ts) and which is the turn
// idle would repeat.

export type IdleOwnerEntry = Partial<Pick<SessionEntry, "sessionId" | "lastTurn" | "chatType" | "operatorTurnAt">>;

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/**
 * Pure. Whether the session's last turn came from a person or from outside the
 * runtime's own agents: a person on any surface, an app, another instance. Not
 * an agent's message into the chat (`inter_session`) and not a turn the
 * runtime ran itself (a scheduled run, a heartbeat, a hook's), which leave the
 * chat whose it was. With no stored last turn for its transcript, no.
 */
export function isLastTurnFromOutside(entry: IdleOwnerEntry | undefined): boolean {
  const stored = entry?.lastTurn;
  if (!stored || stored.sessionId !== entry?.sessionId || !stored.turn || typeof stored.turn !== "object") {
    return false;
  }
  const turn = pickStoredLastTurnFields(stored.turn);
  if (turn.trigger !== "user") {
    return false;
  }
  const kind = (turn.inputProvenance as { kind?: unknown } | undefined)?.kind;
  return kind !== "inter_session" && kind !== "internal_system";
}

/**
 * Pure. Whether the session's last turn was the operator's own: a person's
 * turn (not a scheduled run, a hook's, which runs as one, or a heartbeat's),
 * by the owner, from outside the runtime (not another agent's session or
 * another instance), not through the HTTP API or a coding harness, and not
 * in a group. That leaves the web chat (including the Admin Help panel) and
 * the owner's own direct chats on a channel. A session with no last turn for
 * its transcript has none to repeat, and answers no.
 */
export function isOperatorsOwnLastTurn(entry: IdleOwnerEntry | undefined): boolean {
  const stored = entry?.lastTurn;
  if (!stored || stored.sessionId !== entry?.sessionId) {
    return false;
  }
  if (!stored.turn || typeof stored.turn !== "object" || Array.isArray(stored.turn)) {
    return false;
  }
  // Read back through its allow list, as every reader of the record is (run/session-last-turn-fields.ts).
  const turn = pickStoredLastTurnFields(stored.turn);
  if (turn.trigger !== "user" || turn.senderIsOwner !== true) {
    return false;
  }
  const provenance = turn.inputProvenance;
  if (provenance !== undefined) {
    if (!provenance || typeof provenance !== "object") {
      return false;
    }
    const { kind, sourceChannel } = provenance as { kind?: unknown; sourceChannel?: unknown };
    if (kind !== "external_user" || isHttpApiSourceChannel(sourceChannel) || sourceChannel === MCP_CHANNEL_ID) {
      return false;
    }
  } else {
    // Channel DMs (such as the owner's direct Telegram chat on agent:main:main),
    // live voice calls and older webchat turns record trigger "user" and
    // senderIsOwner true without an inputProvenance block; HTTP API, MCP, A2A
    // and inter_session paths all stamp one. Still require a known surface or
    // channel and refuse any non-operator channel id.
    const channel = text(turn.messageChannel) ?? text(turn.messageProvider);
    if (!channel || isHttpApiSourceChannel(channel) || channel === MCP_CHANNEL_ID || channel === "a2a") {
      return false;
    }
  }
  const inGroup = Boolean(text(turn.groupId) || text(turn.groupChannel) || text(turn.groupSpace));
  return !inGroup && entry?.chatType !== "group" && entry?.chatType !== "channel";
}
