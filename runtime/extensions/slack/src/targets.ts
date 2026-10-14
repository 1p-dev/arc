import {
  buildMessagingTarget,
  ensureTargetId,
  parseMentionPrefixOrAtUserTarget,
  requireTargetKind,
  type MessagingTarget,
  type MessagingTargetKind,
  type MessagingTargetParseOptions,
} from "player-one/plugin-sdk/channel-targets";

export type SlackTargetKind = MessagingTargetKind;

export type SlackTarget = MessagingTarget;

type SlackTargetParseOptions = MessagingTargetParseOptions;

/** A Slack user id: `U…`, or `W…` for an Enterprise Grid user. */
const SLACK_USER_ID_PATTERN = /^[UW][A-Z0-9]{8,}$/i;

export function parseSlackTarget(raw: string, options: SlackTargetParseOptions = {}): SlackTarget | undefined {
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  const userTarget = parseMentionPrefixOrAtUserTarget({
    raw: trimmed,
    mentionPattern: /^<@([A-Z0-9]+)>$/i,
    prefixes: [
      { prefix: "user:", kind: "user" },
      { prefix: "channel:", kind: "channel" },
      { prefix: "slack:", kind: "user" },
    ],
    atUserPattern: /^[A-Z0-9]+$/i,
    atUserErrorMessage: "Slack DMs require a user id (use user:<id> or <@id>)",
  });
  if (userTarget) {
    return userTarget;
  }
  if (trimmed.startsWith("#")) {
    const candidate = trimmed.slice(1).trim();
    const id = ensureTargetId({
      candidate,
      pattern: /^[A-Z0-9]+$/i,
      errorMessage: "Slack channels require a channel id (use channel:<id>)",
    });
    return buildMessagingTarget("channel", id, trimmed);
  }
  // A bare user id names that person's direct message with the app, as
  // `user:<id>` does: a send to one already opens the DM (send.ts). Read as a
  // channel, Player One's copy of what it sent the operator (whose operator alert
  // address is a bare user id) was filed under a channel session apart from
  // the direct one the operator writes in, splitting one DM in two (mai,
  // 2026-10-02). A `D…` DM channel id is still read as a channel.
  if (SLACK_USER_ID_PATTERN.test(trimmed)) {
    return buildMessagingTarget("user", trimmed, trimmed);
  }
  if (options.defaultKind) {
    return buildMessagingTarget(options.defaultKind, trimmed, trimmed);
  }
  return buildMessagingTarget("channel", trimmed, trimmed);
}

export function resolveSlackChannelId(raw: string): string {
  const target = parseSlackTarget(raw, { defaultKind: "channel" });
  return requireTargetKind({ platform: "Slack", target, kind: "channel" });
}

/**
 * The conversation a Slack message action (edit, delete, read, react, pin)
 * acts in: a channel id as Slack takes it, or `user:<id>` for a person's
 * direct message, which the action opens for its channel id
 * (`action-runtime.ts`). An operator question's Slack delivery names the DM by
 * its person, and validating it as a channel here refused the edit that
 * settles the question (mai, 2026-10-02).
 */
export function resolveSlackConversationTarget(raw: string): string {
  const target = parseSlackTarget(raw, { defaultKind: "channel" });
  if (target?.kind === "user") {
    return `user:${target.id}`;
  }
  return resolveSlackChannelId(raw);
}
