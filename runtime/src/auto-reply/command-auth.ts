import { resolveSessionOwnerAuthority, type SessionOwnerAuthoritySource } from "../agents/session-owner-authority.js";
import { arrivedWithoutOperatorAuthority } from "../channels/operator/inbound-authority.js";
import { getChannelPlugin, listChannelPlugins } from "../channels/plugins/index.js";
import type { ChannelId, ChannelPlugin } from "../channels/plugins/types.js";
import { normalizeAnyChannelId } from "../channels/registry.js";
import type { PlayerOneConfig } from "../config/config.js";
import { inputProvenanceAllowsCommands } from "../sessions/input-provenance.js";
import { normalizeStringEntries } from "../shared/string-normalization.js";
import {
  INTERNAL_MESSAGE_CHANNEL,
  isInternalMessageChannel,
  normalizeMessageChannel,
} from "../utils/message-channel.js";
import { configuredMessagingChannels, ownerAllowFromConfigured, ownerEntriesForChannel } from "./owner-allow-from.js";
import type { MsgContext } from "./templating.js";

const NON_USER_REPLY_PROVIDERS = new Set(["cron-event", "exec-event", "heartbeat"]);

export function isNonUserReplyProvider(provider?: string): boolean {
  const normalized = provider?.trim().toLowerCase();
  return Boolean(normalized && NON_USER_REPLY_PROVIDERS.has(normalized));
}

export function isNonUserReplyTurn(
  ctx: Pick<MsgContext, "InputProvenance" | "Provider" | "Surface" | "SenderIsApp" | "SenderIsSoftware">,
  opts?: { isSentry?: boolean },
): boolean {
  return (
    opts?.isSentry === true ||
    ctx.SenderIsApp === true ||
    ctx.SenderIsSoftware === true ||
    !inputProvenanceAllowsCommands(ctx.InputProvenance) ||
    isNonUserReplyProvider(ctx.Provider) ||
    isNonUserReplyProvider(ctx.Surface)
  );
}

export type CommandAuthorization = {
  providerId?: ChannelId;
  ownerList: string[];
  senderId?: string;
  senderIsOwner: boolean;
  /** Which arm of the owner-authority resolver made this an owner turn. */
  ownerAuthoritySource: SessionOwnerAuthoritySource;
  isAuthorizedSender: boolean;
  from?: string;
  to?: string;
};

function resolveProviderFromContext(
  ctx: MsgContext,
  cfg: PlayerOneConfig,
): { providerId: ChannelId | undefined; hadResolutionError: boolean } {
  const explicitMessageChannel =
    normalizeMessageChannel(ctx.Provider) ??
    normalizeMessageChannel(ctx.Surface) ??
    normalizeMessageChannel(ctx.OriginatingChannel);
  if (explicitMessageChannel === INTERNAL_MESSAGE_CHANNEL) {
    return { providerId: undefined, hadResolutionError: false };
  }
  const direct =
    normalizeAnyChannelId(explicitMessageChannel ?? undefined) ??
    (explicitMessageChannel as ChannelId | undefined) ??
    normalizeAnyChannelId(ctx.Provider) ??
    normalizeAnyChannelId(ctx.Surface) ??
    normalizeAnyChannelId(ctx.OriginatingChannel);
  if (direct) {
    return { providerId: direct, hadResolutionError: false };
  }
  const candidates = [ctx.From, ctx.To]
    .filter((value): value is string => Boolean(value?.trim()))
    .flatMap((value) => value.split(":").map((part) => part.trim()));
  for (const candidate of candidates) {
    const normalizedCandidateChannel = normalizeMessageChannel(candidate);
    if (normalizedCandidateChannel === INTERNAL_MESSAGE_CHANNEL) {
      return { providerId: undefined, hadResolutionError: false };
    }
    const normalized =
      normalizeAnyChannelId(normalizedCandidateChannel ?? undefined) ??
      (normalizedCandidateChannel as ChannelId | undefined) ??
      normalizeAnyChannelId(candidate);
    if (normalized) {
      return { providerId: normalized, hadResolutionError: false };
    }
  }
  const configured = listChannelPlugins()
    .map((plugin) => {
      const resolvedAllowFrom = resolveProviderAllowFrom({
        plugin,
        cfg,
        accountId: ctx.AccountId,
      });
      const allowFrom = formatAllowFromList({
        plugin,
        cfg,
        accountId: ctx.AccountId,
        allowFrom: resolvedAllowFrom.allowFrom,
      });
      if (allowFrom.length === 0) {
        return null;
      }
      return {
        providerId: plugin.id,
        hadResolutionError: resolvedAllowFrom.hadResolutionError,
      };
    })
    .filter(
      (
        value,
      ): value is {
        providerId: ChannelId;
        hadResolutionError: boolean;
      } => Boolean(value),
    );
  if (configured.length === 1) {
    return configured[0];
  }
  return {
    providerId: undefined,
    hadResolutionError: configured.some((entry) => entry.hadResolutionError),
  };
}

function formatAllowFromList(params: {
  plugin?: ChannelPlugin;
  cfg: PlayerOneConfig;
  accountId?: string | null;
  allowFrom: Array<string | number>;
}): string[] {
  const { plugin, cfg, accountId, allowFrom } = params;
  if (!allowFrom || allowFrom.length === 0) {
    return [];
  }
  if (plugin?.config?.formatAllowFrom) {
    return plugin.config.formatAllowFrom({ cfg, accountId, allowFrom });
  }
  return normalizeStringEntries(allowFrom);
}

function normalizeAllowFromEntry(params: {
  plugin?: ChannelPlugin;
  cfg: PlayerOneConfig;
  accountId?: string | null;
  value: string;
}): string[] {
  const normalized = formatAllowFromList({
    plugin: params.plugin,
    cfg: params.cfg,
    accountId: params.accountId,
    allowFrom: [params.value],
  });
  return normalized.filter((entry) => entry.trim().length > 0);
}

function resolveProviderAllowFrom(params: {
  plugin?: ChannelPlugin;
  cfg: PlayerOneConfig;
  accountId?: string | null;
}): {
  allowFrom: Array<string | number>;
  hadResolutionError: boolean;
} {
  const { plugin, cfg, accountId } = params;
  const providerId = plugin?.id;
  if (!plugin?.config?.resolveAllowFrom) {
    return {
      allowFrom: resolveFallbackAllowFrom({ cfg, providerId, accountId }),
      hadResolutionError: false,
    };
  }

  try {
    const allowFrom = plugin.config.resolveAllowFrom({ cfg, accountId });
    if (allowFrom == null) {
      return {
        allowFrom: [],
        hadResolutionError: false,
      };
    }
    if (!Array.isArray(allowFrom)) {
      console.warn(
        `[command-auth] resolveAllowFrom returned an invalid allowFrom for provider "${providerId}", falling back to config allowFrom: invalid_result`,
      );
      return {
        allowFrom: resolveFallbackAllowFrom({ cfg, providerId, accountId }),
        hadResolutionError: true,
      };
    }
    return {
      allowFrom,
      hadResolutionError: false,
    };
  } catch (err) {
    console.warn(
      `[command-auth] resolveAllowFrom threw for provider "${providerId}", falling back to config allowFrom: ${describeAllowFromResolutionError(err)}`,
    );
    return {
      allowFrom: resolveFallbackAllowFrom({ cfg, providerId, accountId }),
      hadResolutionError: true,
    };
  }
}

function describeAllowFromResolutionError(err: unknown): string {
  if (err instanceof Error) {
    const name = err.name.trim();
    return name || "Error";
  }
  return "unknown_error";
}

/**
 * Resolves the commands.allowFrom list for a given provider.
 * Returns the provider-specific list if defined, otherwise the "*" global list.
 * Returns null if commands.allowFrom is not configured at all (fall back to channel allowFrom).
 */
function resolveCommandsAllowFromList(params: {
  plugin?: ChannelPlugin;
  cfg: PlayerOneConfig;
  accountId?: string | null;
  providerId?: ChannelId;
}): string[] | null {
  const { plugin, cfg, accountId, providerId } = params;
  const commandsAllowFrom = cfg.commands?.allowFrom;
  if (!commandsAllowFrom || typeof commandsAllowFrom !== "object") {
    return null; // Not configured, fall back to channel allowFrom
  }

  // Check provider-specific list first, then fall back to global "*"
  const providerKey = providerId ?? "";
  const providerList = commandsAllowFrom[providerKey];
  const globalList = commandsAllowFrom["*"];

  const rawList = Array.isArray(providerList) ? providerList : globalList;
  if (!Array.isArray(rawList)) {
    return null; // No applicable list found
  }

  return formatAllowFromList({
    plugin,
    cfg,
    accountId,
    allowFrom: rawList,
  });
}

function isConversationLikeIdentity(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (!normalized) {
    return false;
  }
  if (normalized.includes("@g.us")) {
    return true;
  }
  if (normalized.startsWith("chat_id:")) {
    return true;
  }
  return /(^|:)(channel|group|thread|topic|room|space|spaces):/.test(normalized);
}

function shouldUseFromAsSenderFallback(params: { from?: string | null; chatType?: string | null }): boolean {
  const from = (params.from ?? "").trim();
  if (!from) {
    return false;
  }
  const chatType = (params.chatType ?? "").trim().toLowerCase();
  if (chatType && chatType !== "direct") {
    return false;
  }
  return !isConversationLikeIdentity(from);
}

function resolveSenderCandidates(params: {
  plugin?: ChannelPlugin;
  providerId?: ChannelId;
  cfg: PlayerOneConfig;
  accountId?: string | null;
  senderId?: string | null;
  senderE164?: string | null;
  from?: string | null;
  chatType?: string | null;
}): string[] {
  const { plugin, cfg, accountId } = params;
  const candidates: string[] = [];
  const pushCandidate = (value?: string | null) => {
    const trimmed = (value ?? "").trim();
    if (!trimmed) {
      return;
    }
    candidates.push(trimmed);
  };
  if (params.providerId === "whatsapp") {
    pushCandidate(params.senderE164);
    pushCandidate(params.senderId);
  } else {
    pushCandidate(params.senderId);
    pushCandidate(params.senderE164);
  }
  if (candidates.length === 0 && shouldUseFromAsSenderFallback({ from: params.from, chatType: params.chatType })) {
    pushCandidate(params.from);
  }

  const normalized: string[] = [];
  for (const sender of candidates) {
    const entries = normalizeAllowFromEntry({ plugin, cfg, accountId, value: sender });
    for (const entry of entries) {
      if (!normalized.includes(entry)) {
        normalized.push(entry);
      }
    }
  }
  return normalized;
}

function resolveFallbackAllowFrom(params: {
  cfg: PlayerOneConfig;
  providerId?: ChannelId;
  accountId?: string | null;
}): Array<string | number> {
  const providerId = params.providerId?.trim();
  if (!providerId) {
    return [];
  }
  const channels = params.cfg.channels as
    | Record<
        string,
        | {
            allowFrom?: Array<string | number>;
            dm?: { allowFrom?: Array<string | number> };
            accounts?: Record<
              string,
              {
                allowFrom?: Array<string | number>;
                dm?: { allowFrom?: Array<string | number> };
              }
            >;
          }
        | undefined
      >
    | undefined;
  const channelCfg = channels?.[providerId];
  const accountCfg =
    resolveFallbackAccountConfig(channelCfg?.accounts, params.accountId) ??
    resolveFallbackDefaultAccountConfig(channelCfg);
  const allowFrom =
    accountCfg?.allowFrom ?? accountCfg?.dm?.allowFrom ?? channelCfg?.allowFrom ?? channelCfg?.dm?.allowFrom;
  return Array.isArray(allowFrom) ? allowFrom : [];
}

function resolveFallbackAccountConfig(
  accounts:
    | Record<
        string,
        | {
            allowFrom?: Array<string | number>;
            dm?: { allowFrom?: Array<string | number> };
          }
        | undefined
      >
    | undefined,
  accountId?: string | null,
) {
  const normalizedAccountId = accountId?.trim().toLowerCase();
  if (!accounts || !normalizedAccountId) {
    return undefined;
  }
  const direct = accounts[normalizedAccountId];
  if (direct) {
    return direct;
  }
  const matchKey = Object.keys(accounts).find((key) => key.trim().toLowerCase() === normalizedAccountId);
  return matchKey ? accounts[matchKey] : undefined;
}

function resolveFallbackDefaultAccountConfig(
  channelCfg:
    | {
        allowFrom?: Array<string | number>;
        dm?: { allowFrom?: Array<string | number> };
        defaultAccount?: string;
        accounts?: Record<
          string,
          | {
              allowFrom?: Array<string | number>;
              dm?: { allowFrom?: Array<string | number> };
            }
          | undefined
        >;
      }
    | undefined,
) {
  const accounts = channelCfg?.accounts;
  if (!accounts) {
    return undefined;
  }
  const preferred =
    resolveFallbackAccountConfig(accounts, channelCfg?.defaultAccount) ??
    resolveFallbackAccountConfig(accounts, "default");
  if (preferred) {
    return preferred;
  }
  const definedAccounts = Object.values(accounts).filter(Boolean);
  return definedAccounts.length === 1 ? definedAccounts[0] : undefined;
}

function resolveFallbackCommandOptions(providerId?: ChannelId): {
  enforceOwnerForCommands: boolean;
} {
  return {
    enforceOwnerForCommands: providerId === "whatsapp",
  };
}

export function resolveCommandAuthorization(params: {
  ctx: MsgContext;
  cfg: PlayerOneConfig;
  commandAuthorized: boolean;
}): CommandAuthorization {
  const { ctx, cfg, commandAuthorized } = params;
  const { providerId, hadResolutionError: providerResolutionError } = resolveProviderFromContext(ctx, cfg);
  const plugin = providerId ? getChannelPlugin(providerId) : undefined;
  const from = (ctx.From ?? "").trim();
  const to = (ctx.To ?? "").trim();

  // Check if commands.allowFrom is configured (separate command authorization)
  const commandsAllowFromList = resolveCommandsAllowFromList({
    plugin,
    cfg,
    accountId: ctx.AccountId,
    providerId,
  });

  const resolvedAllowFrom = providerResolutionError
    ? {
        allowFrom: resolveFallbackAllowFrom({
          cfg,
          providerId,
          accountId: ctx.AccountId,
        }),
        hadResolutionError: true,
      }
    : resolveProviderAllowFrom({
        plugin,
        cfg,
        accountId: ctx.AccountId,
      });
  const allowFromList = formatAllowFromList({
    plugin,
    cfg,
    accountId: ctx.AccountId,
    allowFrom: resolvedAllowFrom.allowFrom,
  });
  // The operator's ids on this channel: explicit `commands.ownerAllowFrom` entries only, for this channel
  // (`owner-allow-from.ts`). No wildcard, and no fallback to who may send here (T-inside-rule, item 21). The channel
  // count reads this process's env, as the channel plugins that loaded did.
  const ownerList = Array.from(
    new Set(
      formatAllowFromList({
        plugin,
        cfg,
        accountId: ctx.AccountId,
        allowFrom: ownerEntriesForChannel({
          raw: cfg.commands?.ownerAllowFrom,
          providerId,
          configuredChannels: configuredMessagingChannels(cfg, process.env),
        }),
      }),
    ),
  );
  const allowAll =
    !resolvedAllowFrom.hadResolutionError &&
    (allowFromList.length === 0 || allowFromList.some((entry) => entry.trim() === "*"));

  const ownerCandidatesForCommands = allowAll ? [] : allowFromList.filter((entry) => entry !== "*");
  if (!allowAll && ownerCandidatesForCommands.length === 0 && to) {
    const normalizedTo = normalizeAllowFromEntry({
      plugin,
      cfg,
      accountId: ctx.AccountId,
      value: to,
    });
    if (normalizedTo.length > 0) {
      ownerCandidatesForCommands.push(...normalizedTo);
    }
  }
  const senderCandidates = resolveSenderCandidates({
    plugin,
    providerId,
    cfg,
    accountId: ctx.AccountId,
    senderId: ctx.SenderId,
    senderE164: ctx.SenderE164,
    from,
    chatType: ctx.ChatType,
  });
  // A sender the ingress could not verify (`SenderIdentityUnverified`) matches
  // nobody: a forged From must not borrow the owner's identity, here or
  // through the session's inherited stamp below. Inbound email never counts as
  // the owner or an authorized command sender at all (D-1211), whatever DMARC
  // or `commands.ownerAllowFrom` / `commands.allowFrom` say. Decide "arrived by
  // email" strictly from the inbound ingress (`Provider`/`Surface`), never from
  // `OriginatingChannel` or the reply-route fallback (`providerId`), so an
  // operator's own cron/webchat turn that only *delivers* to email keeps owner
  // authority.
  const identityUnverified = ctx.SenderIdentityUnverified === true;
  const isEmailIngress =
    normalizeMessageChannel(ctx.Provider) === "email" || normalizeMessageChannel(ctx.Surface) === "email";
  const matchedSender =
    ownerList.length && !identityUnverified && !isEmailIngress
      ? senderCandidates.find((candidate) => ownerList.includes(candidate))
      : undefined;
  const matchedCommandOwner =
    ownerCandidatesForCommands.length && !identityUnverified && !isEmailIngress
      ? senderCandidates.find((candidate) => ownerCandidatesForCommands.includes(candidate))
      : undefined;
  const senderId = matchedSender ?? senderCandidates[0];

  const enforceOwner = Boolean(
    plugin?.commands?.enforceOwnerForCommands ?? resolveFallbackCommandOptions(providerId).enforceOwnerForCommands,
  );
  const nonOperatorIngress = arrivedWithoutOperatorAuthority({ provider: ctx.Provider, surface: ctx.Surface });
  const senderIsOwnerByIdentity = !nonOperatorIngress && Boolean(matchedSender);
  const senderIsOwnerByTrustedRunAuthority =
    !isEmailIngress && ctx.Provider === "cron-event" && ctx.TrustedRunAuthority === "owner";
  // Any owner list at all gates owner-only commands, on a channel it names nobody on too: there the sender is not the
  // owner, and the commands never fall back to the channel's own senders (the #208 second look, item 14).
  const ownerAllowlistConfigured = ownerAllowFromConfigured(cfg.commands?.ownerAllowFrom);
  // The one owner-authority resolver, for the channel path and for chat.send
  // alike (`agents/session-owner-authority.ts`). Its connection arm is this
  // tenant's existing verdict -- the owner allow-list identity match, its
  // wildcard, `operator.admin` on the runtime connection, or a trusted run
  // authority -- and its session arm is the sticky stamp chat.send now supplies.
  // Client scopes count only on the platform's own internal channel: a message
  // that arrived over Telegram is not the owner's because the gateway
  // connection relaying it happens to be admin-scoped.
  const ownerAuthority = resolveSessionOwnerAuthority({
    sessionOwnerAuthority: ctx.SessionOwnerAuthority,
    senderIsExternalUser: identityUnverified || nonOperatorIngress || ctx.SenderIsExternalUser,
    // The provenance the ingress declared, so the resolver's remote-peer rule
    // applies on this path too rather than only on the two gateway methods.
    ...(ctx.InputProvenance ? { senderProvenanceKind: ctx.InputProvenance.kind } : {}),
    connection: {
      scopes: isInternalMessageChannel(ctx.Provider) ? ctx.GatewayClientScopes : undefined,
      senderIsOwner: senderIsOwnerByIdentity,
      trustedRunAuthority: senderIsOwnerByTrustedRunAuthority,
      // An Arc app's or software caller's message is never the owner's, a wildcard owner list included.
      fromApp: ctx.SenderIsApp === true,
      fromSoftware: ctx.SenderIsSoftware === true,
    },
  });
  const senderIsOwner = nonOperatorIngress ? false : ownerAuthority.isOwner;
  const requireOwner = enforceOwner || ownerAllowlistConfigured;
  const isOwnerForCommands =
    isEmailIngress || ctx.SenderIsApp === true || ctx.SenderIsSoftware === true
      ? false
      : !requireOwner
        ? true
        : ownerAllowlistConfigured
          ? senderIsOwner
          : allowAll || ownerCandidatesForCommands.length === 0 || Boolean(matchedCommandOwner);

  // If commands.allowFrom is configured, use it for command authorization
  // Otherwise, fall back to existing behavior (channel allowFrom + owner checks)
  let isAuthorizedSender: boolean;
  if (isEmailIngress) {
    isAuthorizedSender = false;
  } else if (commandsAllowFromList !== null) {
    // commands.allowFrom is configured - use it for authorization
    const commandsAllowAll = commandsAllowFromList.some((entry) => entry.trim() === "*");
    const matchedCommandsAllowFrom =
      commandsAllowFromList.length && !identityUnverified
        ? senderCandidates.find((candidate) => commandsAllowFromList.includes(candidate))
        : undefined;
    isAuthorizedSender = !providerResolutionError && (commandsAllowAll || Boolean(matchedCommandsAllowFrom));
  } else {
    // Fall back to existing behavior
    isAuthorizedSender = commandAuthorized && isOwnerForCommands;
  }
  // An Arc app, a card press (`UiResponse`), or any non-external_user turn
  // (inter_session, internal_system, remote_peer, cron/exec/heartbeat) is never
  // a command's sender, a wildcard `commands.allowFrom` included (T-1205).
  // On the internal webchat channel, an explicit `commandAuthorized: false`
  // from ingress is likewise binding (there is no channel allowFrom to override).
  if (
    isNonUserReplyTurn(ctx) ||
    ctx.UiResponse !== undefined ||
    (!commandAuthorized && isInternalMessageChannel(ctx.Provider))
  ) {
    isAuthorizedSender = false;
  }

  return {
    providerId,
    ownerList,
    senderId: senderId || undefined,
    senderIsOwner,
    ownerAuthoritySource: ownerAuthority.source,
    isAuthorizedSender,
    from: from || undefined,
    to: to || undefined,
  };
}
