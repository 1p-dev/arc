// Email ChannelPlugin definition.
//
// Wires the EmailChannelRuntime (host-wiring.ts) into the openclaw plugin
// SDK surface. Leans on the minimal ChannelPlugin shape — only the four
// mandatory fields (id, meta, capabilities, config) plus the ones we need
// (outbound, lifecycle, reload). Everything else is left undefined so
// openclaw's defaults apply.
//
// The sub-adapter types (ChannelConfigAdapter, ChannelLifecycleAdapter,
// ChannelOutboundAdapter) are not re-exported from the public plugin-sdk
// surface, so we let them be inferred from ChannelPlugin's indexed access
// rather than importing them directly. `satisfies ChannelPlugin<...>` gives
// us full checking at the top level.

import type { ChannelPlugin } from "openclaw/plugin-sdk/core";
import {
  listAccountIds as listEmailAccountIds,
  parseEmailChannelConfig,
  resolveDefaultAccountId,
} from "./accounts.js";
import { EmailChannelRuntime } from "./host-wiring.js";
import { InMemoryAlertEmitter, type OperatorAlertEmitter } from "./operator-alerts.js";
import type { AcceptedEmailDispatcher } from "./host-wiring.js";
import type { EmailChannelConfig, ResolvedEmailAccount } from "./types.js";

export const CHANNEL_ID = "email" as const;

type OpenClawConfigLike = { channels?: { email?: EmailChannelConfig } };

function readEmailConfig(cfg: unknown): EmailChannelConfig {
  const raw = (cfg as OpenClawConfigLike | null)?.channels?.email ?? { accounts: {} };
  // parseEmailChannelConfig normalises defaults via Zod prefault(); safe on
  // both live config and already-parsed objects.
  return parseEmailChannelConfig(raw);
}

/**
 * Host-supplied binding. Production gateways inject the operator-inbox
 * alert emitter, the openclaw inbound-envelope dispatch, and the agentId
 * resolver. Dev/setup modes fall back to no-op defaults.
 */
export type EmailChannelBinding = {
  agentIdFor?: (accountId: string, peer: { kind: string; id: string }) => string;
  alerts?: OperatorAlertEmitter;
  dispatch?: AcceptedEmailDispatcher;
  stateDir?: string;
};

let runtimeSingleton: EmailChannelRuntime | null = null;
let hostBinding: EmailChannelBinding | null = null;

export function setEmailChannelBinding(binding: EmailChannelBinding): void {
  hostBinding = binding;
}

export function getEmailChannelRuntime(): EmailChannelRuntime | null {
  return runtimeSingleton;
}

export async function shutdownEmailChannel(): Promise<void> {
  if (runtimeSingleton) {
    await runtimeSingleton.stop();
    runtimeSingleton = null;
  }
}

/**
 * Lazily construct the EmailChannelRuntime on first lifecycle hook fire,
 * or update its config on subsequent fires. The framework drives lifecycle
 * per account, so the runtime exists from the first account that lands.
 */
function ensureRuntime(parsed: EmailChannelConfig): EmailChannelRuntime {
  if (!runtimeSingleton) {
    runtimeSingleton = new EmailChannelRuntime({
      channelConfig: parsed,
      agentIdFor: hostBinding?.agentIdFor ?? (() => "main"),
      alerts: hostBinding?.alerts ?? new InMemoryAlertEmitter(),
      dispatch: hostBinding?.dispatch,
      stateDir: hostBinding?.stateDir,
      onMonitorError: (err, accountId) => {
        console.warn(`[email-channel] monitor error ${accountId}: ${err.message}`);
      },
    });
  } else {
    runtimeSingleton.updateChannelConfig(parsed);
  }
  return runtimeSingleton;
}

/**
 * Initial bootstrap from the plugin's `registerFull` callback. The framework
 * doesn't auto-start monitors for external (non-bundled) channel plugins,
 * so we read the current config here and bring up every configured account.
 * Lifecycle hooks handle subsequent reloads.
 */
let bootstrapDone = false;

export async function bootstrapEmailChannelFromApi(api: {
  config: unknown;
  logger?: { info?: (m: string) => void; warn?: (m: string) => void };
}): Promise<void> {
  // The plugin's register/registerFull callbacks fire once per registration
  // mode (snapshot, full, etc.). Bootstrap only once per process — subsequent
  // calls would race with already-running monitors and trigger spurious
  // disconnect/reconnect cycles. Lifecycle hooks handle config changes from
  // here on.
  if (bootstrapDone) {
    return;
  }
  bootstrapDone = true;
  console.log("[email-channel] bootstrap: starting");
  try {
    const parsed = readEmailConfig(api.config);
    const accountIds = Object.keys(parsed.accounts);
    console.log(`[email-channel] bootstrap: found ${accountIds.length} account(s): ${accountIds.join(",")}`);
    if (accountIds.length === 0) {
      console.log("[email-channel] bootstrap: no accounts configured at boot; waiting for config reload");
      // Allow retry if someone later patches config in this process.
      bootstrapDone = false;
      return;
    }
    const rt = ensureRuntime(parsed);
    for (const accountId of accountIds) {
      try {
        await rt.startAccount(accountId);
        console.log(`[email-channel] account=${accountId} started at boot`);
      } catch (err) {
        console.warn(`[email-channel] account=${accountId} boot start failed: ${(err as Error).message}`);
      }
    }
    console.log(`[email-channel] bootstrap complete with ${accountIds.length} account(s)`);
  } catch (err) {
    console.warn(`[email-channel] bootstrap failed: ${(err as Error).message}`);
    bootstrapDone = false; // let a retry happen if config gets fixed
  }
}

/** The ChannelPlugin registered with the openclaw host. */
export const emailChannelPlugin = {
  id: CHANNEL_ID,
  meta: {
    id: CHANNEL_ID,
    label: "Email",
    selectionLabel: "Email (IMAP + SMTP)",
    docsPath: "/channels/email",
    docsLabel: "email",
    blurb:
      "Receive and send email as a first-class OpenClaw channel. IMAP IDLE inbound, SMTP outbound, non-LLM filter pipeline, bounces surfaced to operator inbox.",
    order: 95,
    markdownCapable: true,
    forceAccountBinding: true,
  },
  capabilities: {
    chatTypes: ["direct", "thread"],
    media: true,
    threads: true,
    reply: true,
    reactions: false,
    edit: false,
    unsend: false,
    polls: false,
    groupManagement: false,
    nativeCommands: false,
    blockStreaming: false,
  },
  config: {
    listAccountIds(cfg: unknown) {
      return listEmailAccountIds(readEmailConfig(cfg));
    },
    resolveAccount(cfg: unknown, accountId?: string | null): ResolvedEmailAccount {
      const parsed = readEmailConfig(cfg);
      const id = accountId ?? resolveDefaultAccountId(parsed);
      const account = parsed.accounts[id];
      if (!account) throw new Error(`email account not found: ${id}`);
      // Secrets not resolved here — that happens in EmailChannelRuntime on
      // start(), where async resolution is fine. Sync config adapter returns
      // the rich shape without the passwords.
      return {
        accountId: id,
        address: account.address,
        displayName: account.displayName,
        inbound: account.inbound,
        outbound: account.outbound,
        quoteStrip: account.quoteStrip,
        filters: account.filters,
        bounce: account.bounce,
        resolvedSecrets: { inboundPass: "", outboundPass: "" },
      };
    },
    defaultAccountId(cfg: unknown) {
      return resolveDefaultAccountId(readEmailConfig(cfg));
    },
    isEnabled(account: ResolvedEmailAccount) {
      return !!account.address;
    },
    isConfigured(account: ResolvedEmailAccount) {
      return !!(account.outbound?.smtp?.host && account.inbound);
    },
    describeAccount(account: ResolvedEmailAccount) {
      return {
        accountId: account.accountId,
        name: account.displayName || account.address,
        displayName: account.displayName || account.address,
      };
    },
    resolveAllowFrom({ cfg, accountId }: { cfg: unknown; accountId?: string | null }) {
      const parsed = readEmailConfig(cfg);
      const id = accountId ?? resolveDefaultAccountId(parsed);
      return parsed.accounts[id]?.filters.allowFrom;
    },
  },
  outbound: {
    deliveryMode: "direct" as const,
    chunkerMode: "markdown" as const,
    textChunkLimit: 100_000,
  },
  lifecycle: {
    // The framework calls onAccountConfigChanged once per configured
    // account on initial boot (with prevCfg lacking the account) and
    // again whenever the config reloads with a change to that account.
    // We treat it as "(re)start this account's monitor + transport".
    // No more singleton init in a fake startup hook -- the framework
    // drives lifecycle, we react.
    async onAccountConfigChanged({
      nextCfg,
      accountId,
    }: {
      prevCfg: unknown;
      nextCfg: unknown;
      accountId: string;
      runtime?: unknown;
    }) {
      const parsed = readEmailConfig(nextCfg);
      if (!parsed.accounts[accountId]) {
        // Account was dropped in this reload -- defer to onAccountRemoved.
        return;
      }
      const rt = ensureRuntime(parsed);
      try {
        await rt.startAccount(accountId);
        console.log(`[email-channel] account=${accountId} started`);
      } catch (err) {
        console.warn(`[email-channel] account=${accountId} start failed: ${(err as Error).message}`);
      }
    },
    async onAccountRemoved({
      accountId,
    }: {
      prevCfg: unknown;
      accountId: string;
      runtime?: unknown;
    }) {
      if (!runtimeSingleton) return;
      try {
        await runtimeSingleton.stopAccount(accountId);
        console.log(`[email-channel] account=${accountId} stopped (removed)`);
      } catch (err) {
        console.warn(`[email-channel] account=${accountId} stop failed: ${(err as Error).message}`);
      }
    },
  },
  reload: {
    configPrefixes: ["channels.email"],
  },
} satisfies ChannelPlugin<ResolvedEmailAccount>;
