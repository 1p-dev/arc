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
import { hasEmailRuntime } from "./runtime.js";
import { emailOutbound } from "./outbound-adapter.js";
import { canonicaliseSenders, checkAllowList } from "./security/sender-canonical.js";

type EmailIngressExpectation = { senderIds: string[] };
type EmailAdmissionResult = {
  decision: "allow" | "deny" | "unknown";
  checks: Array<{
    code: string;
    status: "pass" | "block" | "unknown";
    message: string;
    evidence?: Record<string, string | number | boolean | null>;
  }>;
};

async function waitForRuntime(timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!hasEmailRuntime() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
}

export const CHANNEL_ID = "email" as const;

type OpenClawConfigLike = { channels?: { email?: EmailChannelConfig } };

function readEmailConfig(cfg: unknown): EmailChannelConfig {
  const raw = (cfg as OpenClawConfigLike | null)?.channels?.email ?? { accounts: {} };
  // parseEmailChannelConfig normalises defaults via Zod prefault(); safe on
  // both live config and already-parsed objects.
  return parseEmailChannelConfig(raw);
}

// Keep this as a named structural adapter while the standalone package's
// installed SDK version predates assessInbound. The live EasyClaw SDK checks
// the same shape when the channel is registered.
const emailSecurity = {
  collectWarnings: () => [],
  assessInbound(
    { account }: { account: ResolvedEmailAccount },
    expectation: EmailIngressExpectation,
  ): EmailAdmissionResult {
    const allowFrom = account.filters.allowFrom;
    if (expectation.senderIds.includes("*")) {
      // Wildcard contract: the flow defers sender policy to this account's
      // allowlist. Delivery is still gated per message by checkAllowList, so
      // admission is whatever the operator's allowFrom admits.
      return {
        decision: "allow",
        checks: [
          {
            code: "email_sender_policy_deferred",
            status: "pass",
            message:
              allowFrom.length === 0
                ? "Wildcard sender contract: the account has no allowlist, so any sender is admitted."
                : "Wildcard sender contract: senders admitted by the account allowlist (filters.allowFrom) will be delivered; all others are dropped at the adapter.",
            evidence: {
              allowlistEntryCount: allowFrom.length,
              allowlistConfigured: allowFrom.length > 0,
            },
          },
        ],
      };
    }
    const senders = canonicaliseSenders({
      from: expectation.senderIds.map((address) => ({ address, name: null })),
    });
    const accountAddress = account.address.trim().toLowerCase();
    const selfLoopSenderCount = accountAddress
      ? senders.all.filter((address) => address === accountAddress).length
      : 0;
    const evidence = {
      senderCount: senders.all.length,
      allowlistEntryCount: allowFrom.length,
      allowlistConfigured: allowFrom.length > 0,
      selfLoopSenderCount,
    };
    if (selfLoopSenderCount > 0) {
      return {
        decision: "deny",
        checks: [
          {
            code: "email_sender_self_loop",
            status: "block",
            message:
              "At least one expected sender is the email account's own address and would be dropped by loop prevention.",
            evidence,
          },
        ],
      };
    }
    const outcome = checkAllowList(senders, allowFrom);
    if (outcome.outcome === "accept") {
      return {
        decision: "allow",
        checks: [
          {
            code: "email_sender_allowed",
            status: "pass",
            message: "Every expected sender is admitted by the email account allowlist.",
            evidence,
          },
        ],
      };
    }
    return {
      decision: "deny",
      checks: [
        {
          code: "email_sender_disallowed",
          status: "block",
          message: "At least one expected sender is rejected by the email account allowlist.",
          evidence,
        },
      ],
    };
  },
};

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

// Plugin-state singletons live on globalThis so they survive across the
// multiple plugin-default-export evaluations EasyClaw performs per gateway
// start (hooks ctx + gateway ctx + per-agent ctxs). Without this, each
// evaluation re-runs bootstrap and spins up a duplicate IMAP monitor.
// See engram/concepts/problems/openclaw-plugin-double-evaluation.md.
type EmailGlobals = {
  runtimeSingleton: EmailChannelRuntime | null;
  hostBinding: EmailChannelBinding | null;
  bootstrapDone: boolean;
};

const GKEY = "__openclawEmailChannelGlobals__";

function emailGlobals(): EmailGlobals {
  const g = globalThis as unknown as Record<string, EmailGlobals | undefined>;
  if (!g[GKEY]) {
    g[GKEY] = {
      runtimeSingleton: null,
      hostBinding: null,
      bootstrapDone: false,
    };
  }
  return g[GKEY] as EmailGlobals;
}

export function setEmailChannelBinding(binding: EmailChannelBinding): void {
  emailGlobals().hostBinding = binding;
}

export function getEmailChannelRuntime(): EmailChannelRuntime | null {
  return emailGlobals().runtimeSingleton;
}

export async function shutdownEmailChannel(): Promise<void> {
  const g = emailGlobals();
  if (g.runtimeSingleton) {
    await g.runtimeSingleton.stop();
    g.runtimeSingleton = null;
  }
}

/**
 * Lazily construct the EmailChannelRuntime on first lifecycle hook fire,
 * or update its config on subsequent fires. The framework drives lifecycle
 * per account, so the runtime exists from the first account that lands.
 */
function ensureRuntime(parsed: EmailChannelConfig): EmailChannelRuntime {
  const g = emailGlobals();
  if (!g.runtimeSingleton) {
    g.runtimeSingleton = new EmailChannelRuntime({
      channelConfig: parsed,
      agentIdFor: g.hostBinding?.agentIdFor ?? (() => "main"),
      alerts: g.hostBinding?.alerts ?? new InMemoryAlertEmitter(),
      dispatch: g.hostBinding?.dispatch,
      stateDir: g.hostBinding?.stateDir,
      onMonitorError: (err, accountId) => {
        console.warn(`[email-channel] monitor error ${accountId}: ${err.message}`);
      },
    });
  } else {
    g.runtimeSingleton.updateChannelConfig(parsed);
  }
  return g.runtimeSingleton;
}

/**
 * Initial bootstrap from the plugin's `registerFull` callback. The framework
 * doesn't auto-start monitors for external (non-bundled) channel plugins,
 * so we read the current config here and bring up every configured account.
 * Lifecycle hooks handle subsequent reloads.
 */
export async function bootstrapEmailChannelFromApi(api: {
  config: unknown;
  logger?: { info?: (m: string) => void; warn?: (m: string) => void };
}): Promise<void> {
  // The plugin's register/registerFull callbacks fire once per registration
  // mode (snapshot, full, etc.), and the plugin default export is evaluated
  // multiple times per gateway start (hooks ctx + gateway ctx + per-agent
  // ctxs). Bootstrap only once per process — `bootstrapDone` lives on
  // `globalThis` (via `emailGlobals()`) so subsequent evaluations see the
  // existing flag and skip. Without this, we spin up a duplicate IMAP
  // monitor per evaluation.
  //
  // Bootstrap waits until setRuntime has fired so the inbound dispatch path
  // (host-wiring.ts → dispatch.ts → runtime.channel.reply) has a real
  // PluginRuntime to dispatch through. registerFull's `api` arg is NOT a
  // PluginRuntime — only `setRuntime` receives the runtime. Without this
  // wait, the first email accepted after boot logs "runtime dispatch failed"
  // because the runtime container is still null.
  const g = emailGlobals();
  if (g.bootstrapDone) {
    return;
  }
  g.bootstrapDone = true;
  console.log("[email-channel] bootstrap: starting");
  await waitForRuntime(5_000);
  try {
    const parsed = readEmailConfig(api.config);
    const accountIds = Object.keys(parsed.accounts);
    console.log(
      `[email-channel] bootstrap: found ${accountIds.length} account(s): ${accountIds.join(",")}`,
    );
    if (accountIds.length === 0) {
      console.log(
        "[email-channel] bootstrap: no accounts configured at boot; waiting for config reload",
      );
      // Allow retry if someone later patches config in this process.
      g.bootstrapDone = false;
      return;
    }
    const rt = ensureRuntime(parsed);
    for (const accountId of accountIds) {
      try {
        await rt.startAccount(accountId);
        console.log(`[email-channel] account=${accountId} started at boot`);
      } catch (err) {
        console.warn(
          `[email-channel] account=${accountId} boot start failed: ${(err as Error).message}`,
        );
      }
    }
    console.log(`[email-channel] bootstrap complete with ${accountIds.length} account(s)`);
  } catch (err) {
    console.warn(`[email-channel] bootstrap failed: ${(err as Error).message}`);
    g.bootstrapDone = false; // let a retry happen if config gets fixed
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
      "Receive and send email as a first-class Easy channel. IMAP IDLE inbound, SMTP outbound, non-LLM filter pipeline, bounces surfaced to operator inbox.",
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
        preserveSubaddress: account.preserveSubaddress,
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
      // Either direction is sufficient. A relay account may be send-only,
      // while an inbox connected to an agent may deliberately be receive-only.
      const inboundConfigured = account.inbound?.mode === "imap";
      const outboundConfigured = !!(account.outbound?.smtp?.host && account.outbound?.from);
      return inboundConfigured || outboundConfigured;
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
  security: emailSecurity,
  status: {
    buildAccountSnapshot({ account }: { account: ResolvedEmailAccount }) {
      const live = emailGlobals().runtimeSingleton?.getAccountStatus(account.accountId);
      const inboundConfigured = account.inbound?.mode === "imap";
      const outboundConfigured = !!(account.outbound?.smtp?.host && account.outbound?.from);
      return {
        accountId: account.accountId,
        name: account.displayName || account.address,
        enabled: !!account.address,
        configured: inboundConfigured || outboundConfigured,
        running: live?.running ?? false,
        connected: live?.connected ?? false,
        healthState: live?.healthState ?? "stopped",
        lastError: live?.lastError ?? null,
        lastConnectedAt: live?.lastConnectedAt ?? null,
        lastInboundAt: live?.lastInboundAt ?? null,
        lastOutboundAt: live?.lastOutboundAt ?? null,
      };
    },
    collectStatusIssues(accounts) {
      return accounts.flatMap((account) =>
        account.lastError
          ? [
              {
                channel: CHANNEL_ID,
                accountId: account.accountId,
                kind: "runtime" as const,
                message: account.lastError,
              },
            ]
          : [],
      );
    },
  },
  outbound: emailOutbound,
  messaging: {
    targetResolver: {
      // An email address IS a direct recipient -- accept it as-is rather than
      // falling through to the contacts directory (which only knows SAVED
      // contacts, so a raw address errors "Unknown target"). Input WITHOUT an
      // @-address (e.g. "Frank") stays a contact-name lookup against the
      // directory, so `to: "Frank"` still resolves a saved contact's email.
      looksLikeId: (raw: string) => /[^@\s]+@[^@\s]+\.[^@\s]+/.test(raw),
      hint: "an email address (name@example.com; comma-separate several), or a saved contact name",
    },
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
        console.warn(
          `[email-channel] account=${accountId} start failed: ${(err as Error).message}`,
        );
      }
    },
    async onAccountRemoved({
      accountId,
    }: {
      prevCfg: unknown;
      accountId: string;
      runtime?: unknown;
    }) {
      const g = emailGlobals();
      if (!g.runtimeSingleton) return;
      try {
        await g.runtimeSingleton.stopAccount(accountId);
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
