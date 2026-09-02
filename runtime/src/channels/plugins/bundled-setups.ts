import { discordSetupPlugin } from "../../../extensions/discord/setup-entry.js";
import { ircPlugin } from "../../../extensions/irc/index.js";
import { lineSetupPlugin } from "../../../extensions/line/setup-entry.js";
import { signalSetupPlugin } from "../../../extensions/signal/setup-entry.js";
import { slackSetupPlugin } from "../../../extensions/slack/setup-entry.js";
import { telegramSetupPlugin } from "../../../extensions/telegram/setup-entry.js";
import type { ChannelPlugin } from "./types.js";

export const bundledChannelSetupPlugins = [
  telegramSetupPlugin,
  discordSetupPlugin,
  ircPlugin,
  slackSetupPlugin,
  signalSetupPlugin,
  lineSetupPlugin,
] as ChannelPlugin[];
