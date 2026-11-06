import type { ConnectionSetupStep } from "./types.js";

/**
 * A messaging app that connects with tokens alone, as data for the Connections page: its form, where
 * each token goes in `channels.<channel>`, and what else that needs. The tokens go through the same
 * Vault capture as a client secret, and config holds only their references. An app needing more than
 * a token (a QR code, an inbox's settings) is not here, and stays with Messaging or the assistant.
 */
export type ChannelConnectPack = {
  channel: string;
  consoleUrl: string;
  notes: string[];
  /** Field id to the key in `channels.<channel>` that holds its Vault reference. */
  secretKeys: Record<string, string>;
  config: Record<string, unknown>;
  step: ConnectionSetupStep;
};

function tokenField(input: {
  channel: string;
  id: string;
  label: string;
  description: string;
  name: string;
}): ConnectionSetupStep["form"]["fields"][number] {
  return {
    type: "secret",
    id: input.id,
    label: input.label,
    description: input.description,
    required: true,
    disablePasswordManager: true,
    persist: {
      name: `player-one-${input.channel}-default-${input.name}`,
      title: `Player One ${input.label}`,
      description: `Used by Player One's default ${input.channel} connection.`,
      kind: "api-key",
      tags: ["player-one", input.channel, "channel"],
    },
  };
}

function step(title: string, fields: ConnectionSetupStep["form"]["fields"]): ConnectionSetupStep {
  return {
    id: "credentials",
    stage: "credentials",
    form: {
      title,
      description: "It goes straight to this instance's encrypted Vault and is not shown to the agent.",
      fields,
      skippable: false,
      submitLabel: "Save and connect",
    },
  };
}

const AFTER =
  "Once it is connected, message it from your own account. The first message gets a pairing code, which the assistant can approve for you.";

export const CHANNEL_CONNECT_PACKS: readonly ChannelConnectPack[] = [
  {
    channel: "telegram",
    consoleUrl: "https://t.me/BotFather",
    notes: [
      "In Telegram, message @BotFather, send /newbot and follow its steps.",
      "Copy the token it gives you.",
      AFTER,
    ],
    secretKeys: { botToken: "botToken" },
    config: { enabled: true },
    step: step("Connect Telegram", [
      tokenField({
        channel: "telegram",
        id: "botToken",
        label: "Telegram bot token",
        description: "From @BotFather.",
        name: "bot-token",
      }),
    ]),
  },
  {
    channel: "discord",
    consoleUrl: "https://discord.com/developers/applications",
    notes: [
      "Create an application, then open its Bot tab.",
      "Turn on Message Content Intent on the same tab.",
      "Reset the token and copy it, then invite the bot to your server from the OAuth2 tab.",
      AFTER,
    ],
    secretKeys: { token: "token" },
    config: { enabled: true },
    step: step("Connect Discord", [
      tokenField({
        channel: "discord",
        id: "token",
        label: "Discord bot token",
        description: "From the Bot tab of your application.",
        name: "bot-token",
      }),
    ]),
  },
  {
    channel: "slack",
    consoleUrl: "https://api.slack.com/apps",
    notes: [
      "Create an app from a manifest and install it to your workspace; the assistant can write the manifest for you.",
      "Copy the bot token from OAuth & Permissions.",
      "Under Basic Information, create an app-level token with connections:write.",
      AFTER,
    ],
    secretKeys: { botToken: "botToken", appToken: "appToken" },
    config: { enabled: true, mode: "socket" },
    step: step("Connect Slack", [
      tokenField({
        channel: "slack",
        id: "botToken",
        label: "Slack bot token",
        description: "It starts with xoxb-.",
        name: "bot-token",
      }),
      tokenField({
        channel: "slack",
        id: "appToken",
        label: "Slack app token",
        description: "It starts with xapp- and has connections:write.",
        name: "app-token",
      }),
    ]),
  },
];
