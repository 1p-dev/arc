/**
 * A channel's typing call for one chat, for core code that shows the bot
 * typing outside an inbound turn: the same call the channel's inbound turns
 * make, reached through the plugin runtime's channel surface. One call shows
 * typing for a few seconds; `createTypingCallbacks` (./typing.ts) keeps it up.
 *
 * - Telegram: the "typing" chat action (`sendChatAction`), in the topic when
 *   there is one.
 * - Discord: the channel's typing endpoint (`POST /channels/{id}/typing`).
 * - Slack and every other channel: none. A Slack bot's "typing" is an
 *   assistant thread's status (`assistant.threads.setStatus`, which needs that
 *   thread) plus a reaction on the incoming message, and a chat reached from
 *   outside a turn has neither.
 */

import type { PlayerOneConfig } from "../config/types.player-one.js";

/** What this needs of `PluginRuntime["channel"]`, which satisfies it. */
export type ChannelTypingRuntime = {
  telegram: {
    typing: {
      pulse: (
        to: string,
        opts: { accountId?: string; cfg?: PlayerOneConfig; messageThreadId?: number },
      ) => Promise<unknown>;
    };
  };
  discord: {
    typing: {
      pulse: (channelId: string, opts: { accountId?: string; cfg?: PlayerOneConfig }) => Promise<unknown>;
    };
  };
};

export type ChannelTypingTarget = {
  channel: string;
  accountId?: string;
  /** The chat: a Telegram chat id, a Discord channel id (bare or `channel:<id>`). */
  to: string;
  threadId?: string | number;
};

const DISCORD_CHANNEL_ID = /^\d+$/u;

function telegramThreadId(threadId: string | number | undefined): number | undefined {
  const value = typeof threadId === "string" ? Number(threadId.trim()) : threadId;
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

/** The chat's typing pulse, or undefined where the channel has no typing call for it. */
export function resolveChannelTypingPulse(
  params: ChannelTypingTarget & { runtime: ChannelTypingRuntime; cfg: PlayerOneConfig },
): (() => Promise<void>) | undefined {
  const { runtime, cfg } = params;
  const to = params.to.trim();
  if (!to) {
    return undefined;
  }
  const account = params.accountId ? { accountId: params.accountId } : {};
  switch (params.channel) {
    case "telegram": {
      const messageThreadId = telegramThreadId(params.threadId);
      return async () => {
        await runtime.telegram.typing.pulse(to, {
          ...account,
          cfg,
          ...(messageThreadId !== undefined ? { messageThreadId } : {}),
        });
      };
    }
    case "discord": {
      // A `user:` target names a person, not a channel to type in.
      const channelId = to.startsWith("channel:") ? to.slice("channel:".length) : to;
      if (!DISCORD_CHANNEL_ID.test(channelId)) {
        return undefined;
      }
      return async () => {
        await runtime.discord.typing.pulse(channelId, { ...account, cfg });
      };
    }
    default:
      return undefined;
  }
}
