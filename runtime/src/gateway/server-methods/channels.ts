import {
  DEFAULT_INBOUND_UNCLAIMED_POLICY,
  parseInboundUnclaimedPolicy,
  resolveInboundUnclaimedPolicy,
} from "../../channels/inbound-unclaimed.js";
import { buildChannelUiCatalog } from "../../channels/plugins/catalog.js";
import { resolveChannelDefaultAccountId } from "../../channels/plugins/helpers.js";
import {
  type ChannelId,
  getChannelPlugin,
  listChannelPlugins,
  normalizeChannelId,
} from "../../channels/plugins/index.js";
import { buildChannelAccountSnapshot } from "../../channels/plugins/status.js";
import type {
  ChannelAccountSnapshot,
  ChannelIngressAdmissionResult,
  ChannelIngressExpectation,
  ChannelPlugin,
} from "../../channels/plugins/types.js";
import { listChatChannels } from "../../channels/registry.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { getRuntimeConfigSnapshot, loadConfig, readConfigFileSnapshot } from "../../config/config.js";
import { getChannelActivity } from "../../infra/channel-activity.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { type ChannelPluginGate, resolveChannelPluginGates } from "../../plugins/channel-plugin-ids.js";
import { channelIdLiftingPluginGate, pluginGateCode } from "../../plugins/config-state.js";
import { getActivePluginRegistry } from "../../plugins/runtime.js";
import { DEFAULT_ACCOUNT_ID } from "../../routing/session-key.js";
import { defaultRuntime } from "../../runtime.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateChannelsIngressCheckParams,
  validateChannelsInboundGetParams,
  validateChannelsLogoutParams,
  validateChannelsStatusParams,
} from "../protocol/index.js";
import { formatForLog } from "../ws-log.js";
import type { GatewayRequestContext, GatewayRequestHandlers } from "./types.js";

const log = createSubsystemLogger("channels-status");

type ChannelLogoutPayload = {
  channel: ChannelId;
  accountId: string;
  cleared: boolean;
  [key: string]: unknown;
};

export type ChannelIngressCheckPayload = ChannelIngressAdmissionResult & {
  channel: string;
  accountId: string;
};

function channelAccountCheckError(base: { channel: string; accountId: string }): ChannelIngressCheckPayload {
  return {
    ...base,
    decision: "unknown",
    checks: [
      {
        code: "channel_account_check_error",
        status: "unknown",
        message: "The selected channel account could not be checked.",
      },
    ],
  };
}

export async function checkChannelIngress(params: {
  plugin: ChannelPlugin;
  cfg: PlayerOneConfig;
  accountId: string;
  expectation: ChannelIngressExpectation;
}): Promise<ChannelIngressCheckPayload> {
  const base = { channel: String(params.plugin.id), accountId: params.accountId };
  let accountIds: string[];
  try {
    accountIds = params.plugin.config.listAccountIds(params.cfg);
  } catch {
    return channelAccountCheckError(base);
  }
  if (!accountIds.includes(params.accountId)) {
    return {
      ...base,
      decision: "deny",
      checks: [
        {
          code: "channel_account_missing",
          status: "block",
          message: "The selected channel account does not exist.",
        },
      ],
    };
  }

  let account: unknown;
  try {
    account = params.plugin.config.resolveAccount(params.cfg, params.accountId);
  } catch {
    return {
      ...base,
      decision: "deny",
      checks: [
        {
          code: "channel_account_missing",
          status: "block",
          message: "The selected channel account could not be resolved.",
        },
      ],
    };
  }

  let enabled: boolean;
  try {
    enabled = params.plugin.config.isEnabled
      ? params.plugin.config.isEnabled(account, params.cfg)
      : !account || typeof account !== "object" || (account as { enabled?: boolean }).enabled !== false;
  } catch {
    return channelAccountCheckError(base);
  }
  if (!enabled) {
    return {
      ...base,
      decision: "deny",
      checks: [
        {
          code: "channel_account_disabled",
          status: "block",
          message: "The selected channel account is disabled.",
        },
      ],
    };
  }

  let configured: boolean;
  try {
    configured = params.plugin.config.isConfigured
      ? await params.plugin.config.isConfigured(account, params.cfg)
      : true;
  } catch {
    return channelAccountCheckError(base);
  }
  if (!configured) {
    return {
      ...base,
      decision: "deny",
      checks: [
        {
          code: "channel_account_unconfigured",
          status: "block",
          message: "The selected channel account is not configured for ingress.",
        },
      ],
    };
  }

  if (!params.plugin.security?.assessInbound) {
    return {
      ...base,
      decision: "unknown",
      checks: [
        {
          code: "channel_admission_unsupported",
          status: "unknown",
          message: "This channel adapter does not expose an inbound admission check.",
        },
      ],
    };
  }

  try {
    const result = await params.plugin.security.assessInbound(
      { cfg: params.cfg, accountId: params.accountId, account },
      params.expectation,
    );
    return { ...base, ...result };
  } catch {
    return {
      ...base,
      decision: "unknown",
      checks: [
        {
          code: "channel_admission_error",
          status: "unknown",
          message: "The channel adapter could not assess inbound admission.",
        },
      ],
    };
  }
}

function channelLabelFromId(id: string): string {
  return id
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join(" ");
}

function concisePluginError(error: string | undefined): string {
  const firstLine = error?.split(/\r?\n/, 1)[0]?.trim();
  const detail = firstLine ? firstLine.slice(0, 500) : "Unknown plugin load error";
  return `Channel plugin failed to load: ${detail}`;
}

/**
 * The account a logout acts on. The config on disk holds a Vault reference where a token was saved
 * through Vault, which only the gateway's runtime snapshot has resolved, and a plugin may resolve
 * its token strictly; so the snapshot answers when the file cannot. The logout still writes the file.
 */
function resolveLogoutAccount(plugin: ChannelPlugin, cfg: PlayerOneConfig, accountId: string): unknown {
  try {
    return plugin.config.resolveAccount(cfg, accountId);
  } catch (fromFile) {
    const live = getRuntimeConfigSnapshot();
    if (!live) {
      throw fromFile;
    }
    return plugin.config.resolveAccount(live, accountId);
  }
}

export async function logoutChannelAccount(params: {
  channelId: ChannelId;
  accountId?: string | null;
  cfg: PlayerOneConfig;
  // Narrowed so non-RPC callers (e.g. the in-process logout bridge in
  // server.impl.ts) can pass just the channel-manager surface they have.
  context: Pick<GatewayRequestContext, "stopChannel" | "markChannelLoggedOut">;
  plugin: ChannelPlugin;
}): Promise<ChannelLogoutPayload> {
  const resolvedAccountId =
    params.accountId?.trim() ||
    params.plugin.config.defaultAccountId?.(params.cfg) ||
    params.plugin.config.listAccountIds(params.cfg)[0] ||
    DEFAULT_ACCOUNT_ID;
  const account = resolveLogoutAccount(params.plugin, params.cfg, resolvedAccountId);
  await params.context.stopChannel(params.channelId, resolvedAccountId);
  const result = await params.plugin.gateway?.logoutAccount?.({
    cfg: params.cfg,
    accountId: resolvedAccountId,
    account,
    runtime: defaultRuntime,
  });
  if (!result) {
    throw new Error(`Channel ${params.channelId} does not support logout`);
  }
  const cleared = Boolean(result.cleared);
  const loggedOut = typeof result.loggedOut === "boolean" ? result.loggedOut : cleared;
  if (loggedOut) {
    params.context.markChannelLoggedOut(params.channelId, true, resolvedAccountId);
  }
  return {
    channel: params.channelId,
    accountId: resolvedAccountId,
    ...result,
    cleared,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export const channelsHandlers: GatewayRequestHandlers = {
  "channels.ingress.check": async ({ params, respond }) => {
    if (!validateChannelsIngressCheckParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid channels.ingress.check params: ${formatValidationErrors(validateChannelsIngressCheckParams.errors)}`,
        ),
      );
      return;
    }
    const input = params as {
      channel: string;
      accountId: string;
      senderIds: string[];
      conversationId?: string;
      messageType?: string;
    };
    const channelId = normalizeChannelId(input.channel);
    const plugin = channelId ? getChannelPlugin(channelId) : undefined;
    if (!plugin) {
      respond(
        true,
        {
          channel: input.channel.trim().toLowerCase(),
          accountId: input.accountId,
          decision: "deny",
          checks: [
            {
              code: "channel_plugin_missing",
              status: "block",
              message: "The selected channel plugin is not loaded.",
            },
          ],
        },
        undefined,
      );
      return;
    }
    const result = await checkChannelIngress({
      plugin,
      cfg: loadConfig(),
      accountId: input.accountId,
      expectation: {
        senderIds: input.senderIds,
        conversationId: input.conversationId,
        messageType: input.messageType,
      },
    });
    respond(true, result, undefined);
  },
  "channels.status": async ({ params, respond, context }) => {
    if (!validateChannelsStatusParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid channels.status params: ${formatValidationErrors(validateChannelsStatusParams.errors)}`,
        ),
      );
      return;
    }
    const probe = (params as { probe?: boolean }).probe === true;
    const timeoutMsRaw = (params as { timeoutMs?: unknown }).timeoutMs;
    const timeoutMs = typeof timeoutMsRaw === "number" ? Math.max(1000, timeoutMsRaw) : 10_000;
    const cfg = loadConfig();
    const runtime = context.getRuntimeSnapshot();
    const plugins = listChannelPlugins();
    const pluginMap = new Map<ChannelId, ChannelPlugin>(plugins.map((plugin) => [plugin.id, plugin]));
    const failedChannelPlugins = new Map<
      string,
      NonNullable<ReturnType<typeof getActivePluginRegistry>>["plugins"][number]
    >();
    // A channel whose plugin a setting keeps out, and the config change that
    // lets it in when setting the channel up can make it (#760). Without this
    // the card read as an ordinary "not set up" one whose setup could not work.
    const gatedChannels = new Map<string, ChannelPluginGate>();
    // Every channel some plugin record speaks for, whatever its state: only a
    // channel with none falls back to the manifests below.
    const recordedChannelIds = new Set<string>();
    for (const record of getActivePluginRegistry()?.plugins ?? []) {
      for (const channelId of record.declaredChannelIds ?? []) {
        if (channelId.trim()) {
          recordedChannelIds.add(channelId.trim().toLowerCase());
        }
      }
      if (record.status === "disabled") {
        const code = pluginGateCode(record.error);
        if (!code) {
          continue;
        }
        const liftingChannelId = channelIdLiftingPluginGate({ id: record.id, origin: record.origin, code });
        for (const channelId of record.declaredChannelIds ?? []) {
          if (channelId.trim()) {
            gatedChannels.set(channelId.trim().toLowerCase(), {
              code,
              ...(liftingChannelId ? { enablePatch: { channels: { [liftingChannelId]: { enabled: true } } } } : {}),
            });
          }
        }
        continue;
      }
      if (record.status !== "error") {
        continue;
      }
      for (const channelId of record.declaredChannelIds ?? []) {
        if (channelId.trim()) {
          failedChannelPlugins.set(channelId.trim().toLowerCase(), record);
        }
      }
    }

    const resolveRuntimeSnapshot = (
      channelId: ChannelId,
      accountId: string,
      defaultAccountId: string,
    ): ChannelAccountSnapshot | undefined => {
      const accounts = runtime.channelAccounts[channelId];
      const defaultRuntime = runtime.channels[channelId];
      const raw = accounts?.[accountId] ?? (accountId === defaultAccountId ? defaultRuntime : undefined);
      if (!raw) {
        return undefined;
      }
      return raw;
    };

    const isAccountEnabled = (plugin: ChannelPlugin, account: unknown) =>
      plugin.config.isEnabled
        ? plugin.config.isEnabled(account, cfg)
        : !account || typeof account !== "object" || (account as { enabled?: boolean }).enabled !== false;

    const buildChannelAccounts = async (channelId: ChannelId) => {
      const plugin = pluginMap.get(channelId);
      if (!plugin) {
        return {
          accounts: [] as ChannelAccountSnapshot[],
          defaultAccountId: DEFAULT_ACCOUNT_ID,
          defaultAccount: undefined as ChannelAccountSnapshot | undefined,
          resolvedAccounts: {} as Record<string, unknown>,
        };
      }
      const accountIds = plugin.config.listAccountIds(cfg);
      const defaultAccountId = resolveChannelDefaultAccountId({
        plugin,
        cfg,
        accountIds,
      });
      const accounts: ChannelAccountSnapshot[] = [];
      const resolvedAccounts: Record<string, unknown> = {};
      for (const accountId of accountIds) {
        const account = plugin.config.resolveAccount(cfg, accountId);
        const enabled = isAccountEnabled(plugin, account);
        resolvedAccounts[accountId] = account;
        let probeResult: unknown;
        let lastProbeAt: number | null = null;
        if (probe && enabled && plugin.status?.probeAccount) {
          let configured = true;
          if (plugin.config.isConfigured) {
            configured = await plugin.config.isConfigured(account, cfg);
          }
          if (configured) {
            probeResult = await plugin.status.probeAccount({
              account,
              timeoutMs,
              cfg,
            });
            lastProbeAt = Date.now();
          }
        }
        let auditResult: unknown;
        if (probe && enabled && plugin.status?.auditAccount) {
          let configured = true;
          if (plugin.config.isConfigured) {
            configured = await plugin.config.isConfigured(account, cfg);
          }
          if (configured) {
            auditResult = await plugin.status.auditAccount({
              account,
              timeoutMs,
              cfg,
              probe: probeResult,
            });
          }
        }
        const runtimeSnapshot = resolveRuntimeSnapshot(channelId, accountId, defaultAccountId);
        const snapshot = await buildChannelAccountSnapshot({
          plugin,
          cfg,
          accountId,
          runtime: runtimeSnapshot,
          probe: probeResult,
          audit: auditResult,
        });
        if (lastProbeAt) {
          snapshot.lastProbeAt = lastProbeAt;
        }
        const activity = getChannelActivity({
          channel: channelId as never,
          accountId,
        });
        if (snapshot.lastInboundAt == null) {
          snapshot.lastInboundAt = activity.inboundAt;
        }
        if (snapshot.lastOutboundAt == null) {
          snapshot.lastOutboundAt = activity.outboundAt;
        }
        accounts.push(snapshot);
      }
      const defaultAccount = accounts.find((entry) => entry.accountId === defaultAccountId) ?? accounts[0];
      return { accounts, defaultAccountId, defaultAccount, resolvedAccounts };
    };

    // The UI catalog represents channels an operator can set up, not only
    // plugins that already have runtime state. Registered plugins override the
    // built-in metadata and extension channels append after the built-ins.
    const catalogSources = new Map<string, { id: string; meta: ChannelPlugin["meta"] }>(
      listChatChannels().map((meta) => [meta.id, { id: meta.id, meta }]),
    );
    for (const plugin of plugins) {
      // A channel with nothing to set up is not offered as a card (`setupless`).
      if (plugin.meta.setupless) {
        continue;
      }
      catalogSources.set(plugin.id, plugin);
    }
    for (const [channelId, record] of failedChannelPlugins) {
      if (catalogSources.has(channelId)) {
        continue;
      }
      const label = channelLabelFromId(channelId);
      catalogSources.set(channelId, {
        id: channelId,
        meta: {
          id: channelId,
          label,
          selectionLabel: label,
          detailLabel: label,
          docsPath: `/channels/${channelId}`,
          blurb: record.description ?? "This channel is currently unavailable.",
        },
      });
    }
    const uiCatalog = buildChannelUiCatalog(Array.from(catalogSources.values()));
    const payload: Record<string, unknown> = {
      ts: Date.now(),
      channelOrder: uiCatalog.order,
      channelLabels: uiCatalog.labels,
      channelDetailLabels: uiCatalog.detailLabels,
      channelSystemImages: uiCatalog.systemImages,
      channelMeta: uiCatalog.entries,
      channels: {} as Record<string, unknown>,
      channelAccounts: {} as Record<string, unknown>,
      channelDefaultAccountId: {} as Record<string, unknown>,
      channelCanDisconnect: {} as Record<string, boolean>,
      channelHasPairing: {} as Record<string, boolean>,
    };
    const canDisconnectMap = payload.channelCanDisconnect as Record<string, boolean>;
    const hasPairingMap = payload.channelHasPairing as Record<string, boolean>;
    const channelsMap = payload.channels as Record<string, unknown>;
    const accountsMap = payload.channelAccounts as Record<string, unknown>;
    const defaultAccountIdMap = payload.channelDefaultAccountId as Record<string, unknown>;
    for (const entry of uiCatalog.entries) {
      channelsMap[entry.id] = { configured: false };
      accountsMap[entry.id] = [];
      defaultAccountIdMap[entry.id] = DEFAULT_ACCOUNT_ID;
    }
    const buildChannelStatusBlock = async (plugin: ChannelPlugin): Promise<void> => {
      const { accounts, defaultAccountId, defaultAccount, resolvedAccounts } = await buildChannelAccounts(plugin.id);
      // Lazy + guarded: some plugins (email) THROW from resolveAccount for an
      // unconfigured account id rather than returning undefined, and the
      // fallback id here can be the synthetic "default" on a zero-account
      // channel. That throw escaped this handler and failed the ENTIRE
      // channels.status payload ("email account not found: default" broke
      // /manage/messaging for every channel). Zero accounts must read as
      // "not configured", never as a payload-wide error -- same rationale as
      // resolveChannelDefaultAccountId's guard (channels/plugins/helpers.ts).
      let fallbackAccount = resolvedAccounts[defaultAccountId];
      if (fallbackAccount === undefined && plugin.status?.buildChannelSummary) {
        try {
          fallbackAccount = plugin.config.resolveAccount(cfg, defaultAccountId);
        } catch {
          // Unconfigured -- leave undefined; the summary renders unconfigured.
        }
      }
      const summary = plugin.status?.buildChannelSummary
        ? await plugin.status.buildChannelSummary({
            account: fallbackAccount,
            cfg,
            defaultAccountId,
            snapshot:
              defaultAccount ??
              ({
                accountId: defaultAccountId,
              } as ChannelAccountSnapshot),
          })
        : {
            configured: defaultAccount?.configured ?? false,
          };
      channelsMap[plugin.id] = summary;
      accountsMap[plugin.id] = accounts;
      defaultAccountIdMap[plugin.id] = defaultAccountId;
      // Only a plugin with a logout can honour `channels.logout`; say so, so no page offers what will be refused.
      canDisconnectMap[plugin.id] = Boolean(plugin.gateway?.logoutAccount);
      // Only a channel that pairs has requests to approve and approved senders; say so, so no page asks the rest.
      hasPairingMap[plugin.id] = Boolean(plugin.pairing);
    };

    for (const plugin of plugins) {
      // One channel's block, built inside its own boundary.
      //
      // Everything below -- listAccountIds, resolveAccount, isConfigured, the
      // probe, the summary -- is PLUGIN code reading the operator's config, and
      // a config this runtime did not write can make any of it throw. On mai
      // (task #91) a single wrong-typed field in `channels.nostr` threw
      // `TypeError: a.trim is not a function` out of the nostr resolver, and
      // because this loop had no boundary the whole `channels.status` payload
      // failed -- taking email, WhatsApp and every other channel's block with
      // it, on the Channels page's ONLY status source. So a channel that throws
      // reports its own error in its own block and the rest still answer.
      try {
        await buildChannelStatusBlock(plugin);
      } catch (error) {
        channelsMap[plugin.id] = {
          ...(channelsMap[plugin.id] as Record<string, unknown> | undefined),
          configured: false,
          available: false,
          lastError: formatErrorMessage(error),
        };
        accountsMap[plugin.id] ??= [];
        defaultAccountIdMap[plugin.id] ??= DEFAULT_ACCOUNT_ID;
      }
    }

    for (const [channelId, record] of failedChannelPlugins) {
      channelsMap[channelId] = {
        ...(channelsMap[channelId] as Record<string, unknown> | undefined),
        configured: false,
        available: false,
        lastError: concisePluginError(record.error),
      };
    }

    // The gateway loads only the plugins in its startup scope, so a channel
    // nobody has set up, kept out by a setting, has no record at all: the
    // reported case, Telegram outside the allowlist. Its gate comes from the
    // plugin manifests, decided by the same enable rule as that scope.
    const unrecordedCatalogueIds = Object.keys(channelsMap).filter(
      (channelId) => !recordedChannelIds.has(channelId) && !pluginMap.has(channelId),
    );
    if (unrecordedCatalogueIds.length > 0) {
      try {
        const manifestGates = resolveChannelPluginGates({ config: cfg, env: process.env });
        for (const channelId of unrecordedCatalogueIds) {
          const gate = manifestGates.get(channelId);
          if (gate) {
            gatedChannels.set(channelId, gate);
          }
        }
      } catch (error) {
        // A gate is a hint on the card; a manifest read that fails leaves the
        // card as it was rather than failing the page's only status source.
        log.warn(`channels.status: plugin gates unavailable: ${formatErrorMessage(error)}`);
      }
    }

    // Only a card the catalogue already offers, and only while nothing serves
    // the channel: a loaded or failed plugin for it has the say.
    for (const [channelId, gate] of gatedChannels) {
      if (!(channelId in channelsMap) || pluginMap.has(channelId) || failedChannelPlugins.has(channelId)) {
        continue;
      }
      channelsMap[channelId] = {
        ...(channelsMap[channelId] as Record<string, unknown>),
        available: false,
        disabledReason: gate.code,
        ...(gate.enablePatch ? { enablePatch: gate.enablePatch } : {}),
      };
    }

    respond(true, payload, undefined);
  },
  /**
   * What an inbound message on this account meets: the account's
   * `inbound.unclaimed` policy, where the value came from, and -- for email --
   * the adapter filter block the message passes before any of that.
   *
   * Read-only. The write is an ordinary `config.patch`, so one validated,
   * leased, hash-checked writer owns `1p.json` rather than two.
   */
  "channels.inbound.get": async ({ params, respond }) => {
    if (!validateChannelsInboundGetParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid channels.inbound.get params: ${formatValidationErrors(validateChannelsInboundGetParams.errors)}`,
        ),
      );
      return;
    }
    const input = params as { channel: string; accountId?: string };
    const channelId = normalizeChannelId(input.channel);
    if (!channelId) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "invalid channels.inbound.get channel"));
      return;
    }
    const cfg = loadConfig();
    const plugin = getChannelPlugin(channelId);
    const accountId =
      input.accountId?.trim() ||
      (plugin ? resolveChannelDefaultAccountId({ plugin, cfg }) : undefined) ||
      DEFAULT_ACCOUNT_ID;
    // An account that is not configured has no inbound policy, and answering
    // with the default reads as "it is set to agent" rather than "there is no
    // such account". A probe deleted an account and this method kept
    // describing it, which is the wrong answer to give an operator who has
    // just removed something and is checking the removal took.
    let knownAccountIds: string[] = [];
    try {
      knownAccountIds = plugin?.config.listAccountIds(cfg) ?? [];
    } catch {
      // A channel whose config cannot be listed tells us nothing about which
      // accounts exist, so fall through and answer as before.
      knownAccountIds = [];
    }
    if (knownAccountIds.length > 0 && !knownAccountIds.includes(accountId)) {
      respond(
        true,
        {
          channel: channelId,
          accountId,
          exists: false,
          knownAccountIds,
          message: `channel ${channelId} has no account "${accountId}"`,
        },
        undefined,
      );
      return;
    }
    const channels = (cfg as { channels?: Record<string, unknown> }).channels ?? {};
    const section = channels[channelId];
    const sectionRecord = isRecord(section) ? section : undefined;
    const accountRecord = isRecord(sectionRecord?.accounts) ? sectionRecord.accounts[accountId] : undefined;
    const accountValue =
      isRecord(accountRecord) && isRecord(accountRecord.inbound)
        ? parseInboundUnclaimedPolicy(accountRecord.inbound.unclaimed)
        : undefined;
    const channelValue = isRecord(sectionRecord?.inbound)
      ? parseInboundUnclaimedPolicy(sectionRecord.inbound.unclaimed)
      : undefined;
    const unclaimed = resolveInboundUnclaimedPolicy({ cfg, channel: channelId, accountId });
    const filters =
      channelId === "email" && isRecord(accountRecord) && isRecord(accountRecord.filters)
        ? accountRecord.filters
        : undefined;
    respond(
      true,
      {
        channel: channelId,
        accountId,
        exists: true,
        unclaimed,
        source: accountValue ? "account" : channelValue ? "channel" : "default",
        defaultUnclaimed: DEFAULT_INBOUND_UNCLAIMED_POLICY,
        configPath: `channels.${channelId}.accounts.${accountId}.inbound.unclaimed`,
        ...(filters ? { filters } : {}),
      },
      undefined,
    );
  },
  "channels.logout": async ({ params, respond, context }) => {
    if (!validateChannelsLogoutParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid channels.logout params: ${formatValidationErrors(validateChannelsLogoutParams.errors)}`,
        ),
      );
      return;
    }
    const rawChannel = (params as { channel?: unknown }).channel;
    const channelId = typeof rawChannel === "string" ? normalizeChannelId(rawChannel) : null;
    if (!channelId) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "invalid channels.logout channel"));
      return;
    }
    const plugin = getChannelPlugin(channelId);
    if (!plugin?.gateway?.logoutAccount) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `channel ${channelId} does not support logout`));
      return;
    }
    const accountIdRaw = (params as { accountId?: unknown }).accountId;
    const accountId = typeof accountIdRaw === "string" ? accountIdRaw.trim() : undefined;
    const snapshot = await readConfigFileSnapshot();
    if (!snapshot.valid) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "config invalid; fix it before logging out"));
      return;
    }
    try {
      const payload = await logoutChannelAccount({
        channelId,
        accountId,
        cfg: snapshot.config ?? {},
        context,
        plugin,
      });
      respond(true, payload, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, formatForLog(err)));
    }
  },
};
