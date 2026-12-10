// Email ChannelPlugin definition.
//
// Wires the EmailChannelRuntime (host-wiring.ts) into the 1p plugin
// SDK surface. Leans on the minimal ChannelPlugin shape — only the four
// mandatory fields (id, meta, capabilities, config) plus the ones we need
// (outbound, gateway, reload). Everything else is left undefined so
// Player One's defaults apply.
//
// The sub-adapter types (ChannelConfigAdapter, ChannelGatewayAdapter,
// ChannelOutboundAdapter) are not re-exported from the public plugin-sdk
// surface, so we let them be inferred from ChannelPlugin's indexed access
// rather than importing them directly. `satisfies ChannelPlugin<...>` gives
// us full checking at the top level.

import { join } from "node:path";
import type { ChannelPlugin } from "player-one/plugin-sdk/core";
import {
  listAccountIds as listEmailAccountIds,
  parseEmailChannelConfigLenient,
  resolveDefaultAccountId,
  type LenientEmailChannelConfig,
} from "./accounts.js";
import { EmailChannelRuntime, type EmailAccountRuntimeStatus } from "./host-wiring.js";
import type { AcceptedEmailDispatcher } from "./host-wiring.js";
import { InMemoryAlertEmitter, type OperatorAlertEmitter } from "./operator-alerts.js";
import { emailOutbound } from "./outbound-adapter.js";
import { isGmailApiOutboundAccount } from "./outbound/gmail-api-adapter.js";
import { getEmailRuntime } from "./runtime.js";
import { canonicaliseSenders, checkAllowList } from "./security/sender-canonical.js";
import { senderVerificationUnavailable } from "./security/sender-trust.js";
import type { EmailChannelConfig, ResolvedEmailAccount } from "./types.js";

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

export const CHANNEL_ID = "email" as const;

type PlayerOneConfigLike = { channels?: { email?: EmailChannelConfig } };

function isOutboundConfigured(account: Pick<ResolvedEmailAccount, "auth" | "outbound">): boolean {
  return Boolean(account.outbound?.from && (isGmailApiOutboundAccount(account) || account.outbound?.smtp?.host));
}

const INVALID_ACCOUNT_MESSAGE = "Email account configuration is invalid. Check the account settings, then save again.";

function readEmailConfig(cfg: unknown): LenientEmailChannelConfig {
  const raw = (cfg as PlayerOneConfigLike | null)?.channels?.email ?? { accounts: {} };
  // The lenient parse normalises defaults via Zod prefault() and degrades per
  // account: a bad account lands in invalidAccounts with its id, every valid
  // account keeps working (#501). Only a broken channel-level shape throws.
  try {
    return parseEmailChannelConfigLenient(raw);
  } catch {
    throw new Error("Email channel configuration is invalid. Check the account settings, then save again.");
  }
}

/**
 * Shown beside a webhook account that names no authserv-id: the relay's
 * message may carry no Authentication-Results of its own, so there is nothing
 * the account can check a From against, and mail is trusted as before.
 */
export const SENDER_VERIFICATION_UNAVAILABLE_NOTICE =
  "Sender verification isn't available for mail this account receives by webhook: an allowlisted From is trusted as before. Set filters.authServId to the authserv-id your mail relay writes in Authentication-Results to turn it on.";

/**
 * Placeholder for an account whose raw config failed validation. Keeps the
 * account visible to the gateway so it reports "configuration is invalid" on
 * that account alone instead of the whole channel refusing to start.
 */
function invalidAccountStub(accountId: string, address: string | undefined): ResolvedEmailAccount {
  return {
    accountId,
    address: address ?? "",
    displayName: address ?? accountId,
    configInvalid: true,
    quoteStrip: true,
    filters: {
      requireDmarc: "off",
      rejectAutoSubmitted: true,
      rejectListUnsubscribe: false,
      allowFrom: [],
      blockSubject: [],
      blockBody: [],
      attachment: { maxSizeMb: 25, blockExt: [] },
      rateLimit: {},
    },
    bounce: { surfaceToOperator: true, markTaskFailed: true, retainDays: 30 },
    outbound: {
      smtp: { host: "", port: 465, secure: true, user: "", pass: "" },
      replyToMode: "thread",
      from: "",
    },
    resolvedSecrets: { inboundPass: "", outboundPass: "" },
  };
}

// Keep this as a named structural adapter while the standalone package's
// installed SDK version predates assessInbound. The live Player One SDK checks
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
    const selfLoopSenderCount = accountAddress ? senders.all.filter((address) => address === accountAddress).length : 0;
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
 * alert emitter, the Player One inbound-envelope dispatch, and the agentId
 * resolver. Dev/setup modes fall back to no-op defaults.
 */
export type EmailChannelBinding = {
  agentIdFor?: (accountId: string, peer: { kind: string; id: string }) => string;
  alerts?: OperatorAlertEmitter;
  dispatch?: AcceptedEmailDispatcher;
  stateDir?: string;
};

// Plugin-state singletons live on globalThis so they survive across the
// multiple plugin-default-export evaluations Player One performs per gateway
// start (hooks ctx + gateway ctx + per-agent ctxs). The channel manager may
// see any evaluation, so they must all share the same account runtime.
// See engram/concepts/problems/player-one-plugin-double-evaluation.md.
type EmailGlobals = {
  runtimeSingleton: EmailChannelRuntime | null;
  hostBinding: EmailChannelBinding | null;
  resolveStateDir?: () => string;
};

const GKEY = "__playerOneEmailChannelGlobals__";

function emailGlobals(): EmailGlobals {
  const g = globalThis as unknown as Record<string, EmailGlobals | undefined>;
  if (!g[GKEY]) {
    g[GKEY] = {
      runtimeSingleton: null,
      hostBinding: null,
    };
  }
  return g[GKEY] as EmailGlobals;
}

export function setEmailChannelBinding(binding: EmailChannelBinding): void {
  emailGlobals().hostBinding = binding;
}

/** Capture lazy access to the host state directory without replacing other bindings. */
export function setEmailChannelStateDirResolver(resolveStateDir: () => string): void {
  emailGlobals().resolveStateDir = resolveStateDir;
}

export function getEmailChannelRuntime(): EmailChannelRuntime | null {
  return emailGlobals().runtimeSingleton;
}

export async function shutdownEmailChannel(): Promise<void> {
  const g = emailGlobals();
  try {
    if (g.runtimeSingleton) {
      await g.runtimeSingleton.stop();
    }
  } finally {
    g.runtimeSingleton = null;
  }
}

/**
 * Lazily construct the EmailChannelRuntime on first gateway account start,
 * or update its config on subsequent starts. The gateway channel manager is
 * the sole owner of account lifecycle.
 */
function ensureRuntime(parsed: EmailChannelConfig): EmailChannelRuntime {
  const g = emailGlobals();
  if (!g.runtimeSingleton) {
    g.runtimeSingleton = new EmailChannelRuntime({
      channelConfig: parsed,
      agentIdFor: g.hostBinding?.agentIdFor ?? (() => "main"),
      alerts: g.hostBinding?.alerts ?? new InMemoryAlertEmitter(),
      dispatch: g.hostBinding?.dispatch,
      stateDir: g.hostBinding?.stateDir ?? (g.resolveStateDir ? join(g.resolveStateDir(), "email-channel") : undefined),
    });
  } else {
    g.runtimeSingleton.updateChannelConfig(parsed);
  }
  return g.runtimeSingleton;
}

function publishRuntimeStatus(
  accountId: string,
  status: EmailAccountRuntimeStatus,
  setStatus: (next: { accountId: string } & Partial<EmailAccountRuntimeStatus>) => void,
): void {
  setStatus({ accountId, ...status });
}

/** The ChannelPlugin registered with the Player One host. */
export const emailChannelPlugin = {
  id: CHANNEL_ID,
  meta: {
    id: CHANNEL_ID,
    label: "Email",
    selectionLabel: "Email (IMAP + SMTP)",
    docsPath: "/channels/email",
    docsLabel: "email",
    blurb:
      "Receive and send email as a first-class Player One channel. IMAP IDLE inbound, SMTP outbound, non-LLM filter pipeline, bounces surfaced to operator inbox.",
    order: 95,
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
      const parsed = readEmailConfig(cfg);
      // Invalid accounts stay listed so the gateway resolves their stub,
      // reports "configuration is invalid" on that account, and starts the
      // valid ones — instead of the whole channel refusing to start (#501).
      return [...listEmailAccountIds(parsed.config), ...Object.keys(parsed.invalidAccounts)];
    },
    resolveAccount(cfg: unknown, accountId?: string | null): ResolvedEmailAccount {
      const parsed = readEmailConfig(cfg);
      const id =
        accountId ??
        (() => {
          try {
            return resolveDefaultAccountId(parsed.config);
          } catch (err) {
            // Only invalid accounts exist — fall back to one so its status
            // stays resolvable.
            const invalidIds = Object.keys(parsed.invalidAccounts);
            if (invalidIds.length > 0) return invalidIds[0]!;
            throw err;
          }
        })();
      const account = parsed.config.accounts[id];
      if (!account) {
        const invalid = parsed.invalidAccounts[id];
        if (invalid) return invalidAccountStub(id, invalid.address);
        throw new Error(`email account not found: ${id}`);
      }
      // Secrets not resolved here — that happens in EmailChannelRuntime on
      // start(), where async resolution is fine. Sync config adapter returns
      // the rich shape without the passwords.
      return {
        accountId: id,
        address: account.address,
        displayName: account.displayName,
        auth: account.auth,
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
      const parsed = readEmailConfig(cfg);
      try {
        return resolveDefaultAccountId(parsed.config);
      } catch (err) {
        // Only invalid accounts exist: keep the binding pointed at one of them
        // so its "configuration is invalid" status stays reachable.
        const invalidIds = Object.keys(parsed.invalidAccounts);
        if (invalidIds.length > 0) return invalidIds[0]!;
        throw err;
      }
    },
    isEnabled(account: ResolvedEmailAccount) {
      // An invalid account counts as enabled so the gateway walks on to
      // isConfigured and reports the precise invalid-config reason, not
      // "disabled".
      return account.configInvalid ? true : !!account.address;
    },
    isConfigured(account: ResolvedEmailAccount) {
      if (account.configInvalid) return false;
      // Either direction is sufficient. A relay account may be send-only,
      // while an inbox connected to an agent may deliberately be receive-only.
      const inboundConfigured = account.inbound?.mode === "imap";
      const outboundConfigured = isOutboundConfigured(account);
      return inboundConfigured || outboundConfigured;
    },
    // The SDK contract is a total function returning a reason, and both ways
    // isConfigured can fail have a real one, so neither caller has to fall
    // back to its generic "not configured".
    unconfiguredReason(account: ResolvedEmailAccount) {
      return account.configInvalid
        ? INVALID_ACCOUNT_MESSAGE
        : "Email account has no incoming or outgoing mail server configured.";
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
      const id = accountId ?? resolveDefaultAccountId(parsed.config);
      return parsed.config.accounts[id]?.filters.allowFrom;
    },
  },
  security: emailSecurity,
  status: {
    buildAccountSnapshot({
      account,
      runtime,
    }: {
      account: ResolvedEmailAccount;
      runtime?: {
        accountId: string;
        running?: boolean;
        connected?: boolean;
        healthState?: string;
        lastError?: string | null;
        lastConnectedAt?: number | null;
        lastInboundAt?: number | null;
        lastOutboundAt?: number | null;
        [key: string]: unknown;
      };
    }) {
      const live = emailGlobals().runtimeSingleton?.getAccountStatus(account.accountId);
      const inboundConfigured = account.inbound?.mode === "imap";
      const outboundConfigured = isOutboundConfigured(account);
      return {
        ...runtime,
        accountId: account.accountId,
        name: account.displayName || account.address,
        enabled: !!account.address,
        configured: inboundConfigured || outboundConfigured,
        running: live?.running ?? runtime?.running ?? false,
        connected: live?.connected ?? runtime?.connected ?? false,
        healthState: live?.healthState ?? runtime?.healthState ?? "stopped",
        lastError: live ? live.lastError : (runtime?.lastError ?? null),
        lastConnectedAt: live ? live.lastConnectedAt : (runtime?.lastConnectedAt ?? null),
        lastInboundAt: live ? live.lastInboundAt : (runtime?.lastInboundAt ?? null),
        lastOutboundAt: live ? live.lastOutboundAt : (runtime?.lastOutboundAt ?? null),
        ...(senderVerificationUnavailable(account) ? { notices: [SENDER_VERIFICATION_UNAVAILABLE_NOTICE] } : {}),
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
  threading: {
    // Email is the one channel whose inbound `To` is our OWN mailbox rather
    // than the other end of the conversation, so the shared
    // `OriginatingTo ?? To` fallback would hand the tools our own address as
    // the current conversation. Everything keyed off that -- `turnSourceTo`
    // for exec-approval follow-ups and node-tool routing, and the
    // cross-context guard -- would then treat a reply to the correspondent as
    // a message to a different chat, and route approvals back to ourselves.
    //
    // The correspondent is `From`, for threads and list mail alike: you reply
    // to whoever wrote, not to the list. When the address is missing, leave
    // the binding unset rather than falling back to `To`, since every consumer
    // treats "no current conversation" as a safe skip.
    //
    // Only `currentChannelId` differs from the fallback. `currentThreadTs`
    // stays unset because email carries no `MessageThreadId` (it threads on
    // Message-ID through the outbound adapter), and `hasRepliedRef` has to be
    // passed straight back: the plugin branch returns exactly what it is
    // given, so dropping it would silently disable reply threading.
    buildToolContext: ({ context, hasRepliedRef }) => ({
      // A downgraded mail's conversation is `unverified:<address>` (dispatch.ts
      // sets it as NativeChannelId), so a reply goes there and not into the
      // claimed address's own thread.
      currentChannelId: context.NativeChannelId?.trim() || context.From?.trim() || undefined,
      hasRepliedRef,
    }),
  },
  outbound: emailOutbound,
  messaging: {
    notificationAddressFields: [{ key: "address", label: "Email address", placeholder: "you@example.com" }],
    normalizeNotificationAddress(address: string): string {
      const stripped = address
        .trim()
        .replace(/^email:/i, "")
        .trim();
      const angle = stripped.match(/<([^>\s]+@[^>\s]+)>/);
      return (angle?.[1] ?? stripped).trim().toLowerCase();
    },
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
  gateway: {
    /**
     * An inbox is its entry in the config: there is no token to clear and keep the rest, so it goes
     * whole. A password or connection it pointed at stays where it is, in Vault or on the
     * Connections page.
     */
    async logoutAccount({ accountId, cfg }) {
      const section = cfg.channels?.email as
        | { accounts?: Record<string, unknown>; defaultAccount?: string }
        | undefined;
      if (!section?.accounts || !(accountId in section.accounts)) {
        return { cleared: false, loggedOut: true };
      }
      const accounts = { ...section.accounts };
      delete accounts[accountId];
      const nextSection: Record<string, unknown> = { ...section, accounts };
      if (section.defaultAccount === accountId) {
        delete nextSection.defaultAccount;
      }
      await getEmailRuntime().config.writeConfigFile({
        ...cfg,
        channels: { ...cfg.channels, email: nextSection },
      } as typeof cfg);
      return { cleared: true, loggedOut: true };
    },
    async startAccount(ctx) {
      let rt: EmailChannelRuntime | null = null;
      try {
        const parsed = readEmailConfig(ctx.cfg);
        // Backstop: the gateway's isConfigured gate already skips invalid
        // accounts, but never hand one to the runtime.
        if (parsed.invalidAccounts[ctx.accountId]) {
          throw new Error(INVALID_ACCOUNT_MESSAGE);
        }
        rt = ensureRuntime(parsed.config);
        const publish = (status: EmailAccountRuntimeStatus) =>
          publishRuntimeStatus(ctx.accountId, status, ctx.setStatus);
        await rt.startAccount(ctx.accountId, publish);
        await rt.waitForAccountCompletion(ctx.accountId, ctx.abortSignal);
        if (ctx.abortSignal.aborted) {
          // Config removal can make the gateway unable to resolve the account
          // object needed for its stop hook. The long-lived owner therefore
          // also cleans up its own aborted runtime. Terminal IMAP completion
          // alone stays parked before this path, so outbound SMTP remains live
          // until the gateway actually stops or removes the account.
          await rt.stopAccount(ctx.accountId);
        }
      } catch (err) {
        if (ctx.abortSignal.aborted) {
          await rt?.stopAccount(ctx.accountId).catch(() => undefined);
          return;
        }
        const safeError = new Error(
          "Email account could not start. Check its configuration and credentials, then save or reconnect it.",
        );
        ctx.setStatus({
          accountId: ctx.accountId,
          running: false,
          connected: false,
          healthState: "plugin-error",
          lastError: safeError.message,
        });
        throw safeError;
      }
    },
    async notifyRestartExhausted(ctx) {
      await emailGlobals().runtimeSingleton?.noticeRestartExhausted(ctx.accountId, ctx.diagnostic);
    },
    async stopAccount(ctx) {
      await emailGlobals().runtimeSingleton?.stopAccount(ctx.accountId);
      ctx.setStatus({
        accountId: ctx.accountId,
        running: false,
        connected: false,
        restartPending: false,
        healthState: "stopped",
        lastStopAt: Date.now(),
      });
    },
  },
  reload: {
    configPrefixes: ["channels.email"],
  },
} satisfies ChannelPlugin<ResolvedEmailAccount>;
