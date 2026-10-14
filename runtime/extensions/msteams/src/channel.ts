import { Type } from "@sinclair/typebox";
import { describeAccountSnapshot } from "player-one/plugin-sdk/account-helpers";
import { formatAllowFromLowercase } from "player-one/plugin-sdk/allow-from";
import { createMessageToolCardSchema } from "player-one/plugin-sdk/channel-actions";
import { createTopLevelChannelConfigAdapter } from "player-one/plugin-sdk/channel-config-helpers";
import type { ChannelMessageActionAdapter, ChannelMessageToolDiscovery } from "player-one/plugin-sdk/channel-contract";
import { createPairingPrefixStripper } from "player-one/plugin-sdk/channel-pairing";
import {
  createAllowlistProviderGroupPolicyWarningCollector,
  projectConfigWarningCollector,
} from "player-one/plugin-sdk/channel-policy";
import { createChatChannelPlugin } from "player-one/plugin-sdk/core";
import {
  createChannelDirectoryAdapter,
  createRuntimeDirectoryLiveAdapter,
  listDirectoryEntriesFromSources,
} from "player-one/plugin-sdk/directory-runtime";
import { createLazyRuntimeNamedExport } from "player-one/plugin-sdk/lazy-runtime";
import { createRuntimeOutboundDelegates } from "player-one/plugin-sdk/outbound-runtime";
import { createComputedAccountStatusAdapter } from "player-one/plugin-sdk/status-helpers";
import type { ChannelMessageActionName, ChannelPlugin, PlayerOneConfig } from "../runtime-api.js";
import {
  buildProbeChannelStatusSummary,
  buildChannelConfigSchema,
  createDefaultChannelRuntimeState,
  DEFAULT_ACCOUNT_ID,
  MSTeamsConfigSchema,
  PAIRING_APPROVED_MESSAGE,
} from "../runtime-api.js";
import { resolveMSTeamsGroupToolPolicy } from "./policy.js";
import type { ProbeMSTeamsResult } from "./probe.js";
import {
  normalizeMSTeamsMessagingTarget,
  normalizeMSTeamsUserInput,
  parseMSTeamsConversationId,
  parseMSTeamsTeamChannelInput,
  resolveMSTeamsChannelAllowlist,
  resolveMSTeamsUserAllowlist,
} from "./resolve-allowlist.js";
import { getMSTeamsRuntime } from "./runtime.js";
import { resolveMSTeamsOutboundSessionRoute } from "./session-route.js";
import { msteamsSetupAdapter } from "./setup-core.js";
import { msteamsSetupWizard } from "./setup-surface.js";
import { resolveMSTeamsAutoThreadId } from "./threading.js";
import { hasConfiguredMSTeamsCredentials, resolveMSTeamsCredentials } from "./token.js";

type ResolvedMSTeamsAccount = {
  accountId: string;
  enabled: boolean;
  configured: boolean;
};

const meta = {
  id: "msteams",
  label: "Microsoft Teams",
  selectionLabel: "Microsoft Teams (Bot Framework)",
  docsPath: "/channels/msteams",
  docsLabel: "msteams",
  blurb: "Bot Framework; enterprise support.",
  aliases: ["teams"],
  order: 60,
} as const;

const TEAMS_GRAPH_PERMISSION_HINTS: Record<string, string> = {
  "ChannelMessage.Read.All": "channel history",
  "Chat.Read.All": "chat history",
  "Channel.ReadBasic.All": "channel list",
  "Team.ReadBasic.All": "team list",
  "TeamsActivity.Read.All": "teams activity",
  "Sites.Read.All": "files (SharePoint)",
  "Files.Read.All": "files (OneDrive)",
};

const collectMSTeamsSecurityWarnings = createAllowlistProviderGroupPolicyWarningCollector<{
  cfg: PlayerOneConfig;
}>({
  providerConfigPresent: (cfg) => cfg.channels?.msteams !== undefined,
  resolveGroupPolicy: ({ cfg }) => cfg.channels?.msteams?.groupPolicy,
  collect: ({ groupPolicy }) =>
    groupPolicy === "open"
      ? [
          '- MS Teams groups: groupPolicy="open" allows any member to trigger (mention-gated). Set channels.msteams.groupPolicy="allowlist" + channels.msteams.groupAllowFrom to restrict senders.',
        ]
      : [],
});

const loadMSTeamsChannelRuntime = createLazyRuntimeNamedExport(
  () => import("./channel.runtime.js"),
  "msTeamsChannelRuntime",
);

const resolveMSTeamsChannelConfig = (cfg: PlayerOneConfig) => ({
  allowFrom: cfg.channels?.msteams?.allowFrom,
  defaultTo: cfg.channels?.msteams?.defaultTo,
});

const msteamsConfigAdapter = createTopLevelChannelConfigAdapter<
  ResolvedMSTeamsAccount,
  {
    allowFrom?: Array<string | number>;
    defaultTo?: string;
  }
>({
  sectionKey: "msteams",
  resolveAccount: (cfg) => {
    const channelConfig = cfg.channels?.msteams;
    const enabled = channelConfig?.enabled !== false;
    return {
      accountId: DEFAULT_ACCOUNT_ID,
      enabled,
      configured: enabled
        ? Boolean(resolveMSTeamsCredentials(channelConfig))
        : hasConfiguredMSTeamsCredentials(channelConfig),
    };
  },
  resolveAccessorAccount: ({ cfg }) => resolveMSTeamsChannelConfig(cfg),
  resolveAllowFrom: (account) => account.allowFrom,
  formatAllowFrom: (allowFrom) => formatAllowFromLowercase({ allowFrom }),
  resolveDefaultTo: (account) => account.defaultTo,
});

function describeMSTeamsMessageTool({
  cfg,
}: Parameters<NonNullable<ChannelMessageActionAdapter["describeMessageTool"]>>[0]): ChannelMessageToolDiscovery {
  const enabled = cfg.channels?.msteams?.enabled !== false && Boolean(resolveMSTeamsCredentials(cfg.channels?.msteams));
  return {
    // `edit` replaces one of the bot's own messages; it is also how an
    // answered question or approval settles its buttons.
    actions: enabled ? (["poll", "edit"] satisfies ChannelMessageActionName[]) : [],
    // Buttons go out as an Adaptive Card (`sendPayload`, `buttons.ts`), and a
    // press comes back as an inbound of the button's value. `interactive`
    // offers the message tool's shared buttons payload.
    capabilities: enabled ? ["cards", "interactive", "buttons"] : [],
    schema: enabled
      ? {
          properties: {
            card: Type.Optional(createMessageToolCardSchema()),
          },
        }
      : null,
  };
}

export const msteamsPlugin: ChannelPlugin<ResolvedMSTeamsAccount, ProbeMSTeamsResult> = createChatChannelPlugin({
  base: {
    id: "msteams",
    meta: {
      ...meta,
      aliases: [...meta.aliases],
    },
    setupWizard: msteamsSetupWizard,
    capabilities: {
      chatTypes: ["direct", "channel", "thread"],
      polls: true,
      threads: true,
      media: true,
    },
    agentPrompt: {
      messageToolHints: () => [
        "- Buttons: send `interactive` with a `buttons` block; Teams shows them on an Adaptive Card and a press reaches this chat as a message whose text is the button's value. Full Adaptive Cards: `action=send` with `card={type,version,body,actions}`; a press on its `Action.Submit` arrives as a message holding the action's `data` as JSON.",
        "- MSTeams targeting: omit `target` to reply to the current conversation (auto-inferred). Explicit targets: `user:ID` or `user:Display Name` (requires Graph API) for DMs, `conversation:19:...@thread.tacv2` for groups/channels. Prefer IDs over display names for speed.",
      ],
    },
    groups: {
      resolveToolPolicy: resolveMSTeamsGroupToolPolicy,
    },
    reload: { configPrefixes: ["channels.msteams"] },
    configSchema: buildChannelConfigSchema(MSTeamsConfigSchema),
    config: {
      ...msteamsConfigAdapter,
      isConfigured: (account, cfg) =>
        account.enabled
          ? Boolean(resolveMSTeamsCredentials(cfg.channels?.msteams))
          : hasConfiguredMSTeamsCredentials(cfg.channels?.msteams),
      describeAccount: (account) =>
        describeAccountSnapshot({
          account,
          configured: account.configured,
        }),
    },
    setup: msteamsSetupAdapter,
    messaging: {
      normalizeTarget: normalizeMSTeamsMessagingTarget,
      resolveOutboundSessionRoute: (params) => resolveMSTeamsOutboundSessionRoute(params),
      targetResolver: {
        looksLikeId: (raw) => {
          const trimmed = raw.trim();
          if (!trimmed) {
            return false;
          }
          if (/^conversation:/i.test(trimmed)) {
            return true;
          }
          if (/^user:/i.test(trimmed)) {
            // Only treat as ID if the value after user: looks like a UUID
            const id = trimmed.slice("user:".length).trim();
            return /^[0-9a-fA-F-]{16,}$/.test(id);
          }
          return trimmed.includes("@thread");
        },
        hint: "<conversationId|user:ID|conversation:ID>",
      },
    },
    directory: createChannelDirectoryAdapter({
      self: async ({ cfg }) => {
        const creds = resolveMSTeamsCredentials(cfg.channels?.msteams);
        if (!creds) {
          return null;
        }
        return { kind: "user" as const, id: creds.appId, name: creds.appId };
      },
      listPeers: async ({ cfg, query, limit }) =>
        listDirectoryEntriesFromSources({
          kind: "user",
          sources: [cfg.channels?.msteams?.allowFrom ?? [], Object.keys(cfg.channels?.msteams?.dms ?? {})],
          query,
          limit,
          normalizeId: (raw) => {
            const normalized = normalizeMSTeamsMessagingTarget(raw) ?? raw;
            const lowered = normalized.toLowerCase();
            if (lowered.startsWith("user:") || lowered.startsWith("conversation:")) {
              return normalized;
            }
            return `user:${normalized}`;
          },
        }),
      listGroups: async ({ cfg, query, limit }) =>
        listDirectoryEntriesFromSources({
          kind: "group",
          sources: [
            Object.values(cfg.channels?.msteams?.teams ?? {}).flatMap((team) => Object.keys(team.channels ?? {})),
          ],
          query,
          limit,
          normalizeId: (raw) => `conversation:${raw.replace(/^conversation:/i, "").trim()}`,
        }),
      ...createRuntimeDirectoryLiveAdapter({
        getRuntime: loadMSTeamsChannelRuntime,
        listPeersLive: (runtime) => runtime.listMSTeamsDirectoryPeersLive,
        listGroupsLive: (runtime) => runtime.listMSTeamsDirectoryGroupsLive,
      }),
    }),
    resolver: {
      resolveTargets: async ({ cfg, inputs, kind, runtime }) => {
        const results = inputs.map((input) => ({
          input,
          resolved: false,
          id: undefined as string | undefined,
          name: undefined as string | undefined,
          note: undefined as string | undefined,
        }));
        type ResolveTargetResultEntry = (typeof results)[number];
        type PendingTargetEntry = { input: string; query: string; index: number };

        const stripPrefix = (value: string) => normalizeMSTeamsUserInput(value);
        const markPendingLookupFailed = (pending: PendingTargetEntry[]) => {
          pending.forEach(({ index }) => {
            const entry = results[index];
            if (entry) {
              entry.note = "lookup failed";
            }
          });
        };
        const resolvePending = async <T>(
          pending: PendingTargetEntry[],
          resolveEntries: (entries: string[]) => Promise<T[]>,
          applyResolvedEntry: (target: ResolveTargetResultEntry, entry: T) => void,
        ) => {
          if (pending.length === 0) {
            return;
          }
          try {
            const resolved = await resolveEntries(pending.map((entry) => entry.query));
            resolved.forEach((entry, idx) => {
              const target = results[pending[idx]?.index ?? -1];
              if (!target) {
                return;
              }
              applyResolvedEntry(target, entry);
            });
          } catch (err) {
            runtime.error?.(`msteams resolve failed: ${String(err)}`);
            markPendingLookupFailed(pending);
          }
        };

        if (kind === "user") {
          const pending: PendingTargetEntry[] = [];
          results.forEach((entry, index) => {
            const trimmed = entry.input.trim();
            if (!trimmed) {
              entry.note = "empty input";
              return;
            }
            const cleaned = stripPrefix(trimmed);
            if (/^[0-9a-fA-F-]{16,}$/.test(cleaned) || cleaned.includes("@")) {
              entry.resolved = true;
              entry.id = cleaned;
              return;
            }
            pending.push({ input: entry.input, query: cleaned, index });
          });

          await resolvePending(
            pending,
            (entries) => resolveMSTeamsUserAllowlist({ cfg, entries }),
            (target, entry) => {
              target.resolved = entry.resolved;
              target.id = entry.id;
              target.name = entry.name;
              target.note = entry.note;
            },
          );

          return results;
        }

        const pending: PendingTargetEntry[] = [];
        results.forEach((entry, index) => {
          const trimmed = entry.input.trim();
          if (!trimmed) {
            entry.note = "empty input";
            return;
          }
          const conversationId = parseMSTeamsConversationId(trimmed);
          if (conversationId !== null) {
            entry.resolved = Boolean(conversationId);
            entry.id = conversationId || undefined;
            entry.note = conversationId ? "conversation id" : "empty conversation id";
            return;
          }
          const parsed = parseMSTeamsTeamChannelInput(trimmed);
          if (!parsed.team) {
            entry.note = "missing team";
            return;
          }
          const query = parsed.channel ? `${parsed.team}/${parsed.channel}` : parsed.team;
          pending.push({ input: entry.input, query, index });
        });

        await resolvePending(
          pending,
          (entries) => resolveMSTeamsChannelAllowlist({ cfg, entries }),
          (target, entry) => {
            if (!entry.resolved || !entry.teamId) {
              target.resolved = false;
              target.note = entry.note;
              return;
            }
            target.resolved = true;
            if (entry.channelId) {
              target.id = `${entry.teamId}/${entry.channelId}`;
              target.name =
                entry.channelName && entry.teamName
                  ? `${entry.teamName}/${entry.channelName}`
                  : (entry.channelName ?? entry.teamName);
            } else {
              target.id = entry.teamId;
              target.name = entry.teamName;
              target.note = "team id";
            }
            if (entry.note) {
              target.note = entry.note;
            }
          },
        );

        return results;
      },
    },
    actions: {
      describeMessageTool: describeMSTeamsMessageTool,
      handleAction: async (ctx) => {
        // Handle send action with card parameter
        if (ctx.action === "send" && ctx.params.card) {
          const card = ctx.params.card as Record<string, unknown>;
          const to =
            typeof ctx.params.to === "string"
              ? ctx.params.to.trim()
              : typeof ctx.params.target === "string"
                ? ctx.params.target.trim()
                : "";
          if (!to) {
            return {
              isError: true,
              content: [{ type: "text" as const, text: "Card send requires a target (to)." }],
              details: { error: "Card send requires a target (to)." },
            };
          }
          const { sendAdaptiveCardMSTeams } = await loadMSTeamsChannelRuntime();
          const result = await sendAdaptiveCardMSTeams({
            cfg: ctx.cfg,
            to,
            card,
          });
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({
                  ok: true,
                  channel: "msteams",
                  messageId: result.messageId,
                  conversationId: result.conversationId,
                }),
              },
            ],
            details: { ok: true, channel: "msteams", messageId: result.messageId },
          };
        }
        if (ctx.action === "edit") {
          const readParam = (...keys: string[]) => {
            for (const key of keys) {
              const value = ctx.params[key];
              if (typeof value === "string" && value.trim()) {
                return value;
              }
            }
            return undefined;
          };
          const to = readParam("to", "target")?.trim();
          const messageId = readParam("messageId", "message_id")?.trim();
          const text = readParam("message", "text", "content");
          if (!to || !messageId || text === undefined) {
            const error =
              "Editing a Teams message needs the conversation (to), the message's id (messageId) and the new text (message).";
            return {
              isError: true,
              content: [{ type: "text" as const, text: error }],
              details: { error },
            };
          }
          const { editMessageMSTeams } = await loadMSTeamsChannelRuntime();
          const result = await editMessageMSTeams({ cfg: ctx.cfg, to, messageId, text });
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({ ok: true, channel: "msteams", messageId: result.messageId }),
              },
            ],
            details: { ok: true, channel: "msteams", messageId: result.messageId },
          };
        }
        // Return null to fall through to default handler
        return null as never;
      },
    },
    status: createComputedAccountStatusAdapter<ResolvedMSTeamsAccount, ProbeMSTeamsResult>({
      defaultRuntime: createDefaultChannelRuntimeState(DEFAULT_ACCOUNT_ID, { port: null }),
      buildChannelSummary: ({ snapshot }) =>
        buildProbeChannelStatusSummary(snapshot, {
          port: snapshot.port ?? null,
        }),
      probeAccount: async ({ cfg }) => await (await loadMSTeamsChannelRuntime()).probeMSTeams(cfg.channels?.msteams),
      formatCapabilitiesProbe: ({ probe }) => {
        const teamsProbe = probe as ProbeMSTeamsResult | undefined;
        const lines: Array<{ text: string; tone?: "error" }> = [];
        const appId = typeof teamsProbe?.appId === "string" ? teamsProbe.appId.trim() : "";
        if (appId) {
          lines.push({ text: `App: ${appId}` });
        }
        const graph = teamsProbe?.graph;
        if (graph) {
          const roles = Array.isArray(graph.roles)
            ? graph.roles.map((role) => String(role).trim()).filter(Boolean)
            : [];
          const scopes = Array.isArray(graph.scopes)
            ? graph.scopes.map((scope) => String(scope).trim()).filter(Boolean)
            : [];
          const formatPermission = (permission: string) => {
            const hint = TEAMS_GRAPH_PERMISSION_HINTS[permission];
            return hint ? `${permission} (${hint})` : permission;
          };
          if (graph.ok === false) {
            lines.push({ text: `Graph: ${graph.error ?? "failed"}`, tone: "error" });
          } else if (roles.length > 0 || scopes.length > 0) {
            if (roles.length > 0) {
              lines.push({ text: `Graph roles: ${roles.map(formatPermission).join(", ")}` });
            }
            if (scopes.length > 0) {
              lines.push({ text: `Graph scopes: ${scopes.map(formatPermission).join(", ")}` });
            }
          } else if (graph.ok === true) {
            lines.push({ text: "Graph: ok" });
          }
        }
        return lines;
      },
      resolveAccountSnapshot: ({ account, runtime }) => ({
        accountId: account.accountId,
        enabled: account.enabled,
        configured: account.configured,
        extra: {
          port: runtime?.port ?? null,
        },
      }),
    }),
    gateway: {
      startAccount: async (ctx) => {
        const { monitorMSTeamsProvider } = await import("./index.js");
        const port = ctx.cfg.channels?.msteams?.webhook?.port ?? 3978;
        ctx.setStatus({ accountId: ctx.accountId, port });
        ctx.log?.info(`starting provider (port ${port})`);
        return monitorMSTeamsProvider({
          cfg: ctx.cfg,
          runtime: ctx.runtime,
          abortSignal: ctx.abortSignal,
        });
      },
    },
  },
  security: {
    collectWarnings: projectConfigWarningCollector<{ cfg: PlayerOneConfig }>(collectMSTeamsSecurityWarnings),
  },
  pairing: {
    text: {
      idLabel: "msteamsUserId",
      message: PAIRING_APPROVED_MESSAGE,
      normalizeAllowEntry: createPairingPrefixStripper(/^(msteams|user):/i),
      notify: async ({ cfg, id, message }) => {
        const { sendMessageMSTeams } = await loadMSTeamsChannelRuntime();
        await sendMessageMSTeams({
          cfg,
          to: id,
          text: message,
        });
      },
    },
  },
  threading: {
    // The thread a channel message belongs to: the root it was posted under
    // (`ReplyToId`), or the post itself when it is top-level, so a message the
    // agent sends to the same channel stays with the conversation.
    buildToolContext: ({ context, hasRepliedRef }) => ({
      currentChannelId: context.To?.trim() || undefined,
      currentThreadTs:
        context.ReplyToId ??
        (context.ChatType === "channel" && context.CurrentMessageId != null
          ? String(context.CurrentMessageId)
          : undefined),
      hasRepliedRef,
    }),
    resolveAutoThreadId: ({ to, toolContext, replyToId }) =>
      replyToId ? undefined : resolveMSTeamsAutoThreadId({ to, toolContext }),
  },
  outbound: {
    deliveryMode: "direct",
    chunker: (text, limit) => getMSTeamsRuntime().channel.text.chunkMarkdownText(text, limit),
    chunkerMode: "markdown",
    textChunkLimit: 4000,
    pollMaxOptions: 12,
    ...createRuntimeOutboundDelegates({
      getRuntime: loadMSTeamsChannelRuntime,
      sendText: { resolve: (runtime) => runtime.msteamsOutbound.sendText },
      sendMedia: { resolve: (runtime) => runtime.msteamsOutbound.sendMedia },
      sendPoll: { resolve: (runtime) => runtime.msteamsOutbound.sendPoll },
    }),
    sendPayload: async (ctx) => {
      const { msteamsOutbound } = await loadMSTeamsChannelRuntime();
      return await msteamsOutbound.sendPayload!(ctx);
    },
  },
});
