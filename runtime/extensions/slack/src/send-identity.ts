import type { OutboundIdentity } from "player-one/plugin-sdk/outbound-runtime";
import type { SlackSendIdentity } from "./send.js";

/**
 * Who a Slack message is posted as, and whether Slack lets Player One say so.
 *
 * Player One posts as the agent (its name and avatar) where it knows the agent, which
 * needs the app's `chat:write.customize` scope. Without the scope Slack refuses
 * the custom name and the message goes out as the app ("Player One"), which until now
 * only a verbose log said. The refusal is recorded per account here, and the
 * channel's status carries `SLACK_AGENT_NAMES_NOTICE` until a later message is
 * posted under the agent's name (the scope was added and the app reinstalled).
 * Kept on `globalThis`: the send path and the status path can be compiled as
 * separate module graphs by the plugin loader.
 */

export const SLACK_AGENT_NAMES_NOTICE =
  "Slack shows every message as the app, not the agent that wrote it: add the chat:write.customize permission to the Slack app, then reinstall the app.";

const UNAVAILABLE_KEY = Symbol.for("player-one.slack.agentNamesUnavailable");

function unavailableAccounts(): Set<string> {
  const holder = globalThis as unknown as Record<symbol, Set<string> | undefined>;
  holder[UNAVAILABLE_KEY] ??= new Set<string>();
  return holder[UNAVAILABLE_KEY];
}

function accountKey(accountId?: string | null): string {
  return accountId?.trim() || "default";
}

/** Slack refused to post under the agent's name for this account. */
export function noteSlackAgentNamesUnavailable(accountId?: string | null): void {
  unavailableAccounts().add(accountKey(accountId));
}

/** Slack posted under the agent's name for this account. */
export function noteSlackAgentNamesAvailable(accountId?: string | null): void {
  unavailableAccounts().delete(accountKey(accountId));
}

export function slackAgentNamesUnavailable(accountId?: string | null): boolean {
  return unavailableAccounts().has(accountKey(accountId));
}

/** The agent's name and avatar as Slack takes them, or undefined when there is none to show. */
export function resolveSlackSendIdentity(identity?: OutboundIdentity): SlackSendIdentity | undefined {
  if (!identity) {
    return undefined;
  }
  const username = identity.name?.trim() || undefined;
  const iconUrl = identity.avatarUrl?.trim() || undefined;
  const rawEmoji = identity.emoji?.trim();
  const iconEmoji = !iconUrl && rawEmoji && /^:[^:\s]+:$/.test(rawEmoji) ? rawEmoji : undefined;
  if (!username && !iconUrl && !iconEmoji) {
    return undefined;
  }
  return { username, iconUrl, iconEmoji };
}
