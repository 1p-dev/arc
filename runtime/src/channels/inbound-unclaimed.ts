/**
 * What happens to an inbound message that no flow claimed.
 *
 * Every channel account carries `inbound.unclaimed`:
 *
 *   "agent"  the message becomes an agent turn in the per-sender chat, which
 *            is what every account has always done and is the default.
 *   "none"   no agent turn and no chat. Observers still see the message --
 *            `message_received` fires as usual, so flows with an observing
 *            trigger still run -- but nothing is dispatched to an agent.
 *
 * The setting is read from live config on every inbound rather than cached,
 * because the operator edits `openclaw.json` (or the channels card) between
 * messages and the next message must honour the new value.
 *
 * Resolution order, most specific first:
 *   channels.<channel>.accounts.<accountId>.inbound.unclaimed
 *   channels.<channel>.inbound.unclaimed
 *   "agent"
 *
 * An unrecognised value resolves to "agent". This setting can only ever
 * SILENCE an account, so a typo must fail towards today's behaviour rather
 * than towards a mailbox that quietly stops reaching its agent.
 */

import type { EasyConfig } from "../config/config.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { DEFAULT_ACCOUNT_ID } from "../routing/session-key.js";

const log = createSubsystemLogger("channels").child("inbound");

export type InboundUnclaimedPolicy = "agent" | "none";

export const DEFAULT_INBOUND_UNCLAIMED_POLICY: InboundUnclaimedPolicy = "agent";

export function parseInboundUnclaimedPolicy(value: unknown): InboundUnclaimedPolicy | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalised = value.trim().toLowerCase();
  return normalised === "agent" || normalised === "none" ? normalised : undefined;
}

function readUnclaimed(section: unknown): InboundUnclaimedPolicy | undefined {
  if (!section || typeof section !== "object" || Array.isArray(section)) {
    return undefined;
  }
  const inbound = (section as { inbound?: unknown }).inbound;
  if (!inbound || typeof inbound !== "object" || Array.isArray(inbound)) {
    return undefined;
  }
  return parseInboundUnclaimedPolicy((inbound as { unclaimed?: unknown }).unclaimed);
}

/**
 * The account's unclaimed policy. `channel` is the canonical channel id as the
 * inbound hook context reports it (lower case), which is also the key channel
 * sections use in `openclaw.json`.
 */
export function resolveInboundUnclaimedPolicy(params: {
  cfg: EasyConfig;
  channel: string | undefined;
  accountId?: string;
}): InboundUnclaimedPolicy {
  const channel = params.channel?.trim().toLowerCase();
  if (!channel) {
    return DEFAULT_INBOUND_UNCLAIMED_POLICY;
  }
  const channels = (params.cfg as { channels?: Record<string, unknown> }).channels;
  const section = channels?.[channel];
  if (!section || typeof section !== "object" || Array.isArray(section)) {
    return DEFAULT_INBOUND_UNCLAIMED_POLICY;
  }
  const accountId = params.accountId?.trim() || DEFAULT_ACCOUNT_ID;
  const accounts = (section as { accounts?: Record<string, unknown> }).accounts;
  const accountPolicy = readUnclaimed(accounts?.[accountId]);
  if (accountPolicy) {
    return accountPolicy;
  }
  return readUnclaimed(section) ?? DEFAULT_INBOUND_UNCLAIMED_POLICY;
}

/**
 * The one line an operator greps for when a message reached nothing. Emitted
 * once per dropped message, at info, naming the channel, the account and the
 * setting that decided it.
 */
export function logInboundUnclaimedDrop(params: {
  channel: string | undefined;
  accountId?: string;
  messageId?: string;
}): void {
  log.info(
    `evt=inbound-unclaimed channel=${params.channel || "?"} account=${params.accountId || DEFAULT_ACCOUNT_ID}` +
      `${params.messageId ? ` message=${params.messageId}` : ""} reason="unclaimed, inbound.unclaimed=none"`,
  );
}
