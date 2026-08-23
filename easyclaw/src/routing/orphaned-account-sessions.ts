import { DEFAULT_ACCOUNT_ID, normalizeAccountId } from "./account-id.js";

/**
 * Direct sessions whose channel account no longer exists (#566).
 *
 * The account id is a segment of every direct session key
 * (`agent:<agent>:<channel>:<account>:direct:<peer>`, session-key.ts:145), so
 * renaming an account -- or removing it and re-adding it under a different id --
 * gives every conversation on it a new key. The old sessions are not deleted;
 * they are simply no longer what inbound traffic resolves to, and the person
 * messaging sees an agent that has forgotten them (#459).
 *
 * This DETECTS and never remedies. Nothing records that a new account id is "the
 * same bot" as an old one, so the link has to come from a human: the report names
 * `agents pin-delivery` and stops there. Inferring the link would be the
 * last-write-wins guessing #437 removed, with the same failure mode -- a wrong
 * inference hands one person another person's conversation.
 *
 * It also states a fact rather than a fault. An operator may have removed the
 * account deliberately, in which case orphaned keys are exactly what should
 * exist, and a report that calls them a problem would be wrong.
 */

/** A direct session key, taken apart. Group keys carry no account and never match. */
export type DirectAccountSessionKey = {
  agentId: string;
  channel: string;
  accountId: string;
  peerId: string;
};

export type OrphanedAccountSession = DirectAccountSessionKey & { sessionKey: string };

/**
 * The inverse of `buildAgentPeerSessionKey`'s direct branch.
 *
 * Requires the literal `direct` marker rather than counting segments, which is
 * what keeps group and channel keys out: those are built as
 * `agent:<agent>:<channel>:<peerKind>:<peerId>` with NO account segment, so
 * reading their 4th segment as an account would report a peer id as a missing
 * account. The peer id is rejoined rather than taken as one segment because
 * plenty of providers put colons in ids (`@user:server`), and a thread key
 * appends `:thread:<id>` after it.
 */
export function parseDirectAccountSessionKey(
  sessionKey: string | undefined | null,
): DirectAccountSessionKey | undefined {
  const parts = (sessionKey ?? "").split(":");
  if (parts.length < 6 || parts[0] !== "agent" || parts[4] !== "direct") {
    return undefined;
  }
  const [, agentId, channel, accountId] = parts;
  const peerId = parts.slice(5).join(":");
  if (!agentId || !channel || !accountId || !peerId) {
    return undefined;
  }
  return { agentId, channel, accountId, peerId };
}

function configuredAccountIds(channelConfig: unknown): Set<string> | undefined {
  const accounts = (channelConfig as { accounts?: unknown } | undefined)?.accounts;
  if (!accounts || typeof accounts !== "object") {
    return undefined;
  }
  const ids = new Set<string>();
  for (const id of Array.isArray(accounts)
    ? accounts.map((entry) => (entry as { id?: unknown } | undefined)?.id)
    : Object.keys(accounts)) {
    if (typeof id === "string" && id.trim()) {
      ids.add(normalizeAccountId(id));
    }
  }
  return ids.size > 0 ? ids : undefined;
}

/**
 * Whether any channel names accounts at all.
 *
 * A config-only precondition, so the caller can skip reading the session store
 * entirely. Nothing here can be detected without a configured `accounts` map --
 * a single-account instance has none, every key on it carries the synthetic
 * `default`, and every one of them is correctly ignored. Checking first turns
 * the common case from "read every agent's session store and find nothing" into
 * a few property reads.
 */
export function anyChannelNamesAccounts(channels: unknown): boolean {
  if (!channels || typeof channels !== "object") {
    return false;
  }
  return Object.values(channels as Record<string, unknown>).some(
    (channelConfig) => configuredAccountIds(channelConfig) !== undefined,
  );
}

/**
 * Which of these session keys name an account their channel no longer has.
 *
 * Deliberately silent in three cases, each of which would otherwise be noise
 * loud enough to make the whole report worth ignoring:
 *
 *   - The channel has no `accounts` map. A single-account channel has none, and
 *     every key on it carries the synthetic `default` id, so comparing against an
 *     absent map would report every direct session the instance has.
 *   - The key's account IS the synthetic `default`. It is what an unset account
 *     normalises to, so it names no account anyone chose and cannot have been
 *     renamed away from.
 *   - The channel itself is gone from config. Then everything on it is orphaned
 *     and saying so per-account describes the smaller half of a bigger event.
 *     Removing a whole channel is its own case and not this one.
 */
export function findOrphanedAccountSessions(params: {
  channels: unknown;
  sessionKeys: Iterable<string>;
}): OrphanedAccountSession[] {
  const channels = params.channels;
  if (!channels || typeof channels !== "object") {
    return [];
  }
  const byChannel = channels as Record<string, unknown>;
  const configuredByChannel = new Map<string, Set<string> | undefined>();
  const orphaned: OrphanedAccountSession[] = [];

  for (const sessionKey of params.sessionKeys) {
    const parsed = parseDirectAccountSessionKey(sessionKey);
    if (!parsed) {
      continue;
    }
    const accountId = normalizeAccountId(parsed.accountId);
    if (accountId === DEFAULT_ACCOUNT_ID) {
      continue;
    }
    // Own-property, because the channel name comes out of a session key and can
    // therefore be `constructor` or any other inherited name. An absent channel
    // is already silent via the accounts check below; what this stops is reading
    // an `accounts` list off the prototype chain for a channel nobody configured.
    if (!Object.hasOwn(byChannel, parsed.channel)) {
      continue;
    }
    if (!configuredByChannel.has(parsed.channel)) {
      configuredByChannel.set(parsed.channel, configuredAccountIds(byChannel[parsed.channel]));
    }
    const configured = configuredByChannel.get(parsed.channel);
    if (!configured || configured.has(accountId)) {
      continue;
    }
    orphaned.push({ ...parsed, accountId, sessionKey });
  }
  return orphaned;
}

/**
 * What the operator is told. States what is true and what it costs, names the
 * remedy, and says where the remedy stops working -- the timing is the part that
 * matters, because `pin-delivery` needs the old session to still exist and a
 * rebuilt agent has already had its sessions moved to Trash by `agents delete`.
 */
export function formatOrphanedAccountSessionsNote(
  orphaned: readonly OrphanedAccountSession[],
): string | undefined {
  if (orphaned.length === 0) {
    return undefined;
  }
  const byChannelAccount = new Map<string, OrphanedAccountSession[]>();
  for (const entry of orphaned) {
    const key = `${entry.channel}:${entry.accountId}`;
    byChannelAccount.set(key, [...(byChannelAccount.get(key) ?? []), entry]);
  }
  const lines = [...byChannelAccount.entries()].map(([key, entries]) => {
    const [channel, accountId] = key.split(":");
    const count = entries.length;
    const chats = count === 1 ? "1 chat" : `${count} chats`;
    // The verb agrees with the count. Pluralising one and not the other is
    // visible to an operator on the singular case, which is the common one.
    const verb = count === 1 ? "references" : "reference";
    return `  ${channel}: ${chats} still ${verb} account "${accountId}", which is not configured.`;
  });
  return [
    "Some conversations reference a channel account that no longer exists:",
    ...lines,
    "",
    "They are not lost, but nothing will deliver to them: inbound messages now resolve",
    "to a new key, so the sender sees an agent that has forgotten them. If the account",
    "was renamed and continuity matters, relink each one:",
    "",
    "  openclaw agents pin-delivery --session <session key> --channel <channel> --to <peer> --account <new account id>",
    "",
    "This only works while the old session exists. If the agent was deleted and rebuilt,",
    "`agents delete` has already moved its sessions to Trash and they must be recovered",
    "from there first. If you removed the account on purpose, nothing needs doing.",
  ].join("\n");
}
