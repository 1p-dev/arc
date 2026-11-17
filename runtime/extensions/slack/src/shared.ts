import { describeAccountSnapshot } from "player-one/plugin-sdk/account-helpers";
import { formatAllowFromLowercase } from "player-one/plugin-sdk/allow-from";
import {
  adaptScopedAccountAccessor,
  createScopedChannelConfigAdapter,
} from "player-one/plugin-sdk/channel-config-helpers";
import { createChannelPluginBase } from "player-one/plugin-sdk/core";
import { hasConfiguredSecretInput, patchChannelConfigForAccount } from "player-one/plugin-sdk/setup";
import { inspectSlackAccount } from "./account-inspect.js";
import {
  listSlackAccountIds,
  resolveDefaultSlackAccountId,
  resolveSlackAccount,
  type ResolvedSlackAccount,
} from "./accounts.js";
import { isSlackInteractiveRepliesEnabled } from "./interactive-replies.js";
import {
  buildChannelConfigSchema,
  getChatChannelMeta,
  SlackConfigSchema,
  type ChannelPlugin,
  type PlayerOneConfig,
} from "./runtime-api.js";

export const SLACK_CHANNEL = "slack" as const;

/**
 * The name a NEW Slack app gets. An app made before the product was renamed is
 * called Player One in its workspace and keeps that name: nothing here pushes a
 * manifest to Slack, and the existing-app line below says to keep the app's own
 * name when its manifest is replaced by hand.
 */
const DEFAULT_SLACK_APP_NAME = "Arc";

function buildSlackManifest(botName: string) {
  const safeName = botName.trim() || DEFAULT_SLACK_APP_NAME;
  const manifest = {
    display_information: {
      name: safeName,
      description: "Slack connector for Arc",
    },
    features: {
      bot_user: {
        display_name: safeName,
        always_online: false,
      },
      app_home: {
        messages_tab_enabled: true,
        messages_tab_read_only_enabled: false,
      },
      slash_commands: [
        {
          command: "/player-one",
          description: "Send a message to Arc",
          should_escape: false,
        },
      ],
    },
    oauth_config: {
      scopes: {
        bot: [
          "chat:write",
          // Posts under the agent's name and avatar rather than the app's.
          "chat:write.customize",
          "channels:history",
          "channels:read",
          "groups:history",
          "groups:read",
          "im:history",
          "im:read",
          "im:write",
          "mpim:history",
          "mpim:read",
          "mpim:write",
          "users:read",
          "app_mentions:read",
          "reactions:read",
          "reactions:write",
          "pins:read",
          "pins:write",
          "emoji:read",
          "commands",
          "files:read",
          "files:write",
        ],
      },
    },
    settings: {
      socket_mode_enabled: true,
      // Button presses (an operator question's choices, an exec approval's
      // Once, Always and No) reach Player One over the socket only when this is on.
      interactivity: {
        is_enabled: true,
      },
      token_rotation_enabled: false,
      event_subscriptions: {
        bot_events: [
          "app_mention",
          "channel_created",
          "channel_id_changed",
          "channel_rename",
          "message.channels",
          "message.groups",
          "message.im",
          "message.mpim",
          "reaction_added",
          "reaction_removed",
          "member_joined_channel",
          "member_left_channel",
          "pin_added",
          "pin_removed",
        ],
      },
    },
  };
  return JSON.stringify(manifest, null, 2);
}

export function buildSlackSetupLines(botName = DEFAULT_SLACK_APP_NAME): string[] {
  return [
    "Slack may offer AI agent, Starter app, From a manifest, or Blank app.",
    "Choose From a manifest. Arc supplies the complete JSON; the templates are not used, and Blank app means configuring the same settings manually.",
    "1) Select your workspace, choose JSON, paste the generated manifest, select Next, review it, then select Create.",
    "2) In Basic Information -> App-Level Tokens, select Generate Token and Scopes. Name it Arc Socket Mode, add connections:write, select Generate, then copy the xapp- token.",
    "3) In OAuth & Permissions, select Install to Workspace (or Reinstall to Workspace after a scope change), then select Allow. Copy the xoxb- Bot User OAuth Token.",
    "4) Leave token rotation off. Return to Arc and enter both tokens. Treat them as passwords.",
    "The xapp- and xoxb- tokens must come from the same Slack app and workspace.",
    "Existing app: open App Manifest, replace it with the generated JSON but keep the app's own name and bot display name (an older app is called Player One), save the changes, then reinstall the app so new events and scopes apply.",
    "Slack manifest guide: https://docs.slack.dev/app-manifests/configuring-apps-with-app-manifests/",
    "",
    "Manifest (JSON):",
    buildSlackManifest(botName),
  ];
}

export function setSlackChannelAllowlist(
  cfg: PlayerOneConfig,
  accountId: string,
  channelKeys: string[],
): PlayerOneConfig {
  const channels = Object.fromEntries(channelKeys.map((key) => [key, { allow: true }]));
  return patchChannelConfigForAccount({
    cfg,
    channel: SLACK_CHANNEL,
    accountId,
    patch: { channels },
  });
}

export function isSlackPluginAccountConfigured(account: ResolvedSlackAccount): boolean {
  const mode = account.config.mode ?? "socket";
  const hasBotToken = Boolean(account.botToken?.trim()) || hasConfiguredSecretInput(account.config.botToken);
  if (!hasBotToken) {
    return false;
  }
  if (mode === "http") {
    return hasConfiguredSecretInput(account.config.signingSecret);
  }
  return Boolean(account.appToken?.trim()) || hasConfiguredSecretInput(account.config.appToken);
}

export function isSlackSetupAccountConfigured(account: ResolvedSlackAccount): boolean {
  return isSlackPluginAccountConfigured(account);
}

export const slackConfigAdapter = createScopedChannelConfigAdapter<ResolvedSlackAccount>({
  sectionKey: SLACK_CHANNEL,
  listAccountIds: listSlackAccountIds,
  resolveAccount: adaptScopedAccountAccessor(resolveSlackAccount),
  inspectAccount: adaptScopedAccountAccessor(inspectSlackAccount),
  defaultAccountId: resolveDefaultSlackAccountId,
  clearBaseFields: ["botToken", "appToken", "name"],
  resolveAllowFrom: (account: ResolvedSlackAccount) => account.config.allowFrom ?? account.config.dm?.allowFrom,
  formatAllowFrom: (allowFrom) => formatAllowFromLowercase({ allowFrom }),
  resolveDefaultTo: (account: ResolvedSlackAccount) => account.config.defaultTo,
});

export function createSlackPluginBase(params: {
  setupWizard: NonNullable<ChannelPlugin<ResolvedSlackAccount>["setupWizard"]>;
  setup: NonNullable<ChannelPlugin<ResolvedSlackAccount>["setup"]>;
}): Pick<
  ChannelPlugin<ResolvedSlackAccount>,
  | "id"
  | "meta"
  | "setupWizard"
  | "capabilities"
  | "agentPrompt"
  | "streaming"
  | "reload"
  | "configSchema"
  | "config"
  | "setup"
> {
  return createChannelPluginBase({
    id: SLACK_CHANNEL,
    meta: {
      ...getChatChannelMeta(SLACK_CHANNEL),
      preferSessionLookupForAnnounceTarget: true,
    },
    setupWizard: params.setupWizard,
    capabilities: {
      chatTypes: ["direct", "channel", "thread"],
      // Reply in a message's thread; its thread_ts comes back as ReplyToId.
      reply: true,
      reactions: true,
      threads: true,
      media: true,
      nativeCommands: true,
    },
    agentPrompt: {
      messageToolHints: ({ cfg, accountId }) =>
        isSlackInteractiveRepliesEnabled({ cfg, accountId })
          ? [
              "- Slack interactive replies: use `[[slack_buttons: Label:value, Other:other]]` to add action buttons that route clicks back as Slack interaction system events.",
              "- Slack selects: use `[[slack_select: Placeholder | Label:value, Other:other]]` to add a static select menu that routes the chosen value back as a Slack interaction system event.",
            ]
          : [
              "- Slack interactive replies are disabled. If needed, ask to set `channels.slack.capabilities.interactiveReplies=true` (or the same under `channels.slack.accounts.<account>.capabilities`).",
            ],
    },
    streaming: {
      blockStreamingCoalesceDefaults: { minChars: 1500, idleMs: 1000 },
    },
    reload: { configPrefixes: ["channels.slack"] },
    configSchema: buildChannelConfigSchema(SlackConfigSchema),
    config: {
      ...slackConfigAdapter,
      isConfigured: (account) => isSlackPluginAccountConfigured(account),
      describeAccount: (account) =>
        describeAccountSnapshot({
          account,
          configured: isSlackPluginAccountConfigured(account),
          extra: {
            botTokenSource: account.botTokenSource,
            appTokenSource: account.appTokenSource,
          },
        }),
    },
    setup: params.setup,
  }) as Pick<
    ChannelPlugin<ResolvedSlackAccount>,
    | "id"
    | "meta"
    | "setupWizard"
    | "capabilities"
    | "agentPrompt"
    | "streaming"
    | "reload"
    | "configSchema"
    | "config"
    | "setup"
  >;
}
