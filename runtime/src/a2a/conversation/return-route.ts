/**
 * Where a conversation's later output goes, frozen when the conversation opened.
 *
 * `docs/architecture.md` states the failure this exists to prevent: proactive
 * replies and transfer notices must use the recorded destination and never an
 * agent's mutable last-used channel, and rebinding a channel must not silently
 * redirect output from work already under way. So the destination is captured
 * once, stored with the conversation row, and read back rather than re-derived.
 *
 * REUSED, NOT INVENTED. The two shapes are the session-input service's own:
 * `SessionInputRunDelivery` is what an idle queued turn delivers to, and
 * `SessionInputOrigin` is what an active-run steer is matched against. A third
 * route type would be a second vocabulary for one fact, and the delivery path
 * would have to translate into these two anyway. The local session key, agent id
 * and project id are columns of `a2a_contexts`, so they are not repeated here.
 *
 * FAIL CLOSED ON AN UNREADABLE ROUTE. `parseA2aReturnRoute` returns null for
 * anything it cannot read, and a conversation with no readable route delivers
 * nothing. A default would send somebody's reply to whichever destination the
 * defaulting happened to pick.
 */

import type { SessionInputOrigin, SessionInputRunDelivery } from "../../agents/session-input/types.js";
import type { GatewayMessageChannel } from "../../utils/message-channel.js";

export type A2aReturnRoute = {
  /** The complete external destination, or `{ deliver: false }` for a chat that has none. */
  delivery: SessionInputRunDelivery;
  /** The channel origin an active-run steer must match exactly, when there is one. */
  origin?: SessionInputOrigin;
};

/** A conversation that lives only in the dashboard: no external destination. */
export const A2A_LOCAL_ONLY_RETURN_ROUTE: A2aReturnRoute = { delivery: { deliver: false } };

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function threadId(value: unknown): string | number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  return text(value);
}

function readDelivery(value: unknown): SessionInputRunDelivery | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const row = value as Record<string, unknown>;
  if (typeof row.deliver !== "boolean") {
    return null;
  }
  return {
    deliver: row.deliver,
    ...(text(row.channel) ? { channel: text(row.channel) as GatewayMessageChannel } : {}),
    ...(text(row.accountId) ? { accountId: text(row.accountId) } : {}),
    ...(text(row.to) ? { to: text(row.to) } : {}),
    ...(threadId(row.threadId) !== undefined ? { threadId: threadId(row.threadId) } : {}),
    ...(text(row.groupId) ? { groupId: text(row.groupId) } : {}),
    ...(text(row.groupChannel) ? { groupChannel: text(row.groupChannel) } : {}),
    ...(text(row.groupSpace) ? { groupSpace: text(row.groupSpace) } : {}),
  };
}

function readOrigin(value: unknown): SessionInputOrigin | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const row = value as Record<string, unknown>;
  const origin: SessionInputOrigin = {
    ...(text(row.provider) ? { provider: text(row.provider) } : {}),
    ...(text(row.accountId) ? { accountId: text(row.accountId) } : {}),
    ...(text(row.to) ? { to: text(row.to) } : {}),
    ...(threadId(row.threadId) !== undefined ? { threadId: threadId(row.threadId) } : {}),
  };
  return Object.keys(origin).length > 0 ? origin : undefined;
}

export function serializeA2aReturnRoute(route: A2aReturnRoute): string {
  return JSON.stringify({ delivery: route.delivery, ...(route.origin ? { origin: route.origin } : {}) });
}

/** The stored route, or null when the column cannot be read as one. */
export function parseA2aReturnRoute(json: string): A2aReturnRoute | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const delivery = readDelivery((parsed as Record<string, unknown>).delivery);
  if (!delivery) {
    return null;
  }
  const origin = readOrigin((parsed as Record<string, unknown>).origin);
  return { delivery, ...(origin ? { origin } : {}) };
}
