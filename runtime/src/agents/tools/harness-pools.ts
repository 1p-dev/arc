/**
 * The `harness_pools` tool: an agent reads and edits a coding harness's own list of accounts (its pool) through the
 * same runtime methods the Admin Harnesses page calls (`harnesses.pool.get`, `.add`, `.remove`, `.order`), so what one
 * can do the other can (AGENTS.md: every UI function has an agent equivalent).
 *
 * It exists for what words cannot do: the list is the runtime's, and putting an account that can bill in it is the
 * operator's yes on a card. When to change a list, and how to say it, is the ui-harnesses skill, this tool's guide.
 * Deferred like most tools: loaded on demand with tools_load.
 */

import {
  BILLING_PHRASE_LABELS,
  isBillingPhrase,
  phraseCanBill,
  type BillingPhrase,
} from "../../canon/billing-phrase.js";
import {
  ENDPOINT_HARNESS_IDS,
  harnessDefinitionOf,
  harnessDisplayName,
  harnessRoster,
} from "../../canon/harnesses/index.js";
import {
  DEFAULT_MACHINE_QUOTA_HOLD_PERCENT,
  MAX_MACHINE_QUOTA_HOLD_PERCENT,
  normalizeQuotaHoldPercent,
} from "../../canon/harnesses/quota-hold.js";
import { describeHarnessPoolAccount } from "../../gateway/harness-pool/edits.js";
import { readHarnessPoolRecord } from "../../gateway/harness-pool/list-store.js";
import {
  formatOtherProjectRefusalReason,
  type OtherProjectAccountInfo,
  resolveHarnessPoolAccountOtherProject,
} from "../../gateway/harness-pool/other-pools.js";
import { type LoopbackGatewayClient, withLoopbackGateway } from "../../gateway/loopback/client.js";
import { resolvePlayerOneCodingAgentDir } from "../agent-paths.js";
import { ensureAuthProfileStore } from "../auth-profiles.js";
import { HARNESS_NAME_PATTERN } from "../harness-scope.js";
import { readRunOperatorText } from "../run-operator-text.js";
import { askForAccess } from "./permission-request-tool.js";
import type { OperatorDeviceTurn } from "./policy/operator-devices.js";

const ACTIONS = ["list", "add", "remove", "order", "set"] as const;
const SETTINGS = ["reporting", "connectors"] as const;
const SETTING_VALUES = ["on", "off", "default"] as const;
type Action = (typeof ACTIONS)[number];

type RouterAccount = {
  prefix: string;
  type?: string;
  plan?: string;
  routerLabel?: string;
  disabledInRouter?: true;
  notServing?: true;
  routerDown?: true;
};
type ListEntry = {
  profileId: string;
  provider: string;
  label?: string;
  phrase: BillingPhrase;
  canBill: boolean;
  family: boolean;
  /** In the list by itself, not stored in it (`list.ts`). */
  joined?: true;
  served: boolean;
  state: string;
  restingUntil?: number;
  reason?: string;
  fingerprint?: string;
  routerAccount?: RouterAccount;
};
type Addable = {
  profileId: string;
  provider: string;
  label?: string;
  phrase: BillingPhrase;
  canBill: boolean;
  served: boolean;
  fingerprint?: string;
  routerAccount?: RouterAccount;
};
type SettingView = { on: boolean; source: string; choice?: string };
type SettingsView = {
  maker: string;
  reporting?: SettingView & { switches: string; alsoStops?: string };
  noReporting?: string;
  connectors?: SettingView & { service: string; switches: string };
};
type View = {
  harness: string;
  list?: ListEntry[];
  addable?: Addable[];
  pools?: Array<{ provider: string }>;
  settings?: SettingsView;
};

export type HarnessPoolsToolContext = {
  agentId?: unknown;
  sessionKey?: unknown;
  /** The run calling, for whether the operator's own message started it (`set`). */
  runId?: unknown;
  operatorDeviceTurn?: OperatorDeviceTurn;
  /** Resolves project ownership for the operator's approval card (default reads the gateway's pool/project stores). */
  resolveOtherProject?: (harness: string, profileId: string) => OtherProjectAccountInfo | undefined;
  /**
   * The account as the card names it, read in the gateway: `harnesses.pool.add`'s refusal of another project's account
   * names none of it to an agent (default reads the auth store).
   */
  describeAccount?: (profileId: string) => AccountFacts | undefined;
};

type AccountFacts = { provider: string; label?: string; phrase: BillingPhrase; fingerprint?: string };

function defaultResolveOtherProjectForCard(harness: string, profileId: string): OtherProjectAccountInfo | undefined {
  const poolId = readHarnessPoolRecord(harness)?.poolId;
  return resolveHarnessPoolAccountOtherProject(poolId, profileId);
}

function defaultDescribeAccountForCard(profileId: string): AccountFacts | undefined {
  const store = ensureAuthProfileStore(resolvePlayerOneCodingAgentDir());
  if (!Object.hasOwn(store.profiles, profileId)) {
    return undefined;
  }
  const { provider, label, phrase, fingerprint } = describeHarnessPoolAccount(store, profileId);
  return { provider, phrase, ...(label ? { label } : {}), ...(fingerprint ? { fingerprint } : {}) };
}

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}
function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

function rpc<T>(method: string, params: Record<string, unknown>): Promise<T> {
  return withLoopbackGateway((client: LoopbackGatewayClient) => client.request<T>(method, params));
}

const bills = (phrase: BillingPhrase) => (isBillingPhrase(phrase) ? BILLING_PHRASE_LABELS[phrase] : phrase);

/** Effective state for a listed account, surfacing router-side states over generic ready/signed-out. */
function effectiveState(account: ListEntry): string {
  if (account.state === "needs-ok" || account.state === "parked") {
    return account.state;
  }
  if (account.routerAccount?.disabledInRouter) {
    return "disabled-in-router";
  }
  if (account.routerAccount?.routerDown) {
    return "router-down";
  }
  if (account.routerAccount?.notServing) {
    return "not-serving";
  }
  return account.state;
}

/** One account as the answer names it: compact, with how it bills in the page's words. */
function row(account: ListEntry | Addable) {
  const router = account.routerAccount
    ? {
        ...(account.routerAccount.type ? { service: account.routerAccount.type } : {}),
        ...(account.routerAccount.plan ? { plan: account.routerAccount.plan } : {}),
        ...(account.routerAccount.routerLabel ? { via: account.routerAccount.routerLabel } : {}),
        ...(account.routerAccount.disabledInRouter ? { disabledInRouter: true } : {}),
        ...(account.routerAccount.notServing ? { notServing: true } : {}),
        ...(account.routerAccount.routerDown ? { routerDown: true } : {}),
      }
    : undefined;
  return {
    profileId: account.profileId,
    ...(account.label ? { label: account.label } : {}),
    provider: account.provider,
    ...(router && Object.keys(router).length > 0 ? { router } : {}),
    bills: bills(account.phrase),
    ...("state" in account
      ? {
          state: effectiveState(account),
          joined: account.joined ? "by itself (its family's plan account)" : "added",
          ...(account.restingUntil ? { until: new Date(account.restingUntil).toISOString() } : {}),
          ...(account.reason ? { reason: account.reason } : {}),
        }
      : {}),
    ...(account.served === false ? { served: false } : {}),
  };
}

/** Re-read the harness's pool view after an edit so returned rows carry real served, state, label and routerAccount. */
async function refreshedList(harness: string, fallback: ListEntry[] | undefined) {
  try {
    const view = await rpc<View>("harnesses.pool.get", { harness });
    return (view.list ?? fallback ?? []).map(row);
  } catch {
    // The edit already succeeded; fall back to the edit's own list rather than reporting an error.
    return (fallback ?? []).map(row);
  }
}

function providersOf(view: View): string {
  return (view.pools ?? []).map((pool) => pool.provider).join(", ") || "none yet";
}

const SOURCE_WORDS: Record<string, string> = {
  chosen: "the operator's choice",
  default: "the default, off",
};

/** A harness's two settings as the answer names them. */
function settingsOf(settings: SettingsView | undefined) {
  if (!settings) {
    return undefined;
  }
  const one = (setting: SettingView) => ({
    on: setting.on,
    because: SOURCE_WORDS[setting.source] ?? setting.source,
  });
  return {
    reporting: settings.reporting
      ? {
          ...one(settings.reporting),
          meaning: `Reports usage and errors to ${settings.maker}. Off, Arc sets ${settings.reporting.switches}.${settings.reporting.alsoStops ? ` ${settings.reporting.alsoStops}` : ""}`,
        }
      : (settings.noReporting ?? "none"),
    ...(settings.connectors
      ? {
          connectors: {
            ...one(settings.connectors),
            meaning: `Loads the operator's ${settings.connectors.service} connectors. Off, Arc sets ${settings.connectors.switches}.`,
          },
        }
      : {}),
  };
}

async function list(harness: string) {
  const view = await rpc<View>("harnesses.pool.get", { harness });
  const name = harnessDisplayName(harness);
  const settings = settingsOf(view.settings);
  return ok({
    harness,
    name,
    list: (view.list ?? []).map(row),
    addable: (view.addable ?? []).map(row),
    ...(settings ? { settings } : {}),
    note:
      `${name} tries these accounts in this order; one that is cooling is tried after the rest until it is back. ` +
      `Its own family's plan accounts join by themselves, a new sign-in too; anything else is in it only once added. ` +
      `Its models come from ${providersOf(view)}: an account of another provider (served: false) serves it only once its model chain names that provider's model.`,
  });
}

type PoolAddRefusalDetails = {
  code?: string;
  phrase?: BillingPhrase;
  otherProject?: string;
  harnessProject?: string;
  unresolvedProject?: boolean;
  provider?: string;
  label?: string;
  fingerprint?: string;
};

function readPoolAddRefusal(error: unknown): { details: PoolAddRefusalDetails; message: string } | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }
  const record = error as { details?: unknown; message?: unknown; code?: unknown };
  const details =
    record.details && typeof record.details === "object" && !Array.isArray(record.details)
      ? (record.details as PoolAddRefusalDetails)
      : typeof record.code === "string"
        ? (record as PoolAddRefusalDetails)
        : undefined;
  if (!details || typeof details.code !== "string") {
    return undefined;
  }
  return {
    details,
    message: typeof record.message === "string" && record.message.trim() ? record.message.trim() : details.code,
  };
}

async function add(ctx: HarnessPoolsToolContext, agentId: string, harness: string, params: Record<string, unknown>) {
  const profileId = typeof params.profileId === "string" ? params.profileId.trim() : "";
  if (!profileId) {
    return err("invalid_params", "add needs profileId: an account from action=list's addable.");
  }
  const position = typeof params.position === "number" ? params.position : undefined;
  const view = await rpc<View>("harnesses.pool.get", { harness });
  const name = harnessDisplayName(harness);
  const listed = view.list?.find((account) => account.profileId === profileId);
  const account = listed ?? view.addable?.find((one) => one.profileId === profileId);
  const elsewhere =
    !account || account.served
      ? ""
      : account.routerAccount?.type
        ? ` ${name}'s models come from ${providersOf(view)}, so it serves ${name} only once its model chain names a matching ${account.routerAccount.type} model.`
        : ` ${name}'s models come from ${providersOf(view)}, so it serves ${name} only once its model chain names one of ${account.provider}'s models.`;
  // Always let harnesses.pool.add decide what confirmation is needed: it refuses both other-project accounts (plan
  // or billing) and same-project billing accounts without writing, so we raise one card covering every required yes.
  let added: { changed: boolean; list: ListEntry[]; inOtherProject?: boolean };
  try {
    added = await rpc<{ changed: boolean; list: ListEntry[]; inOtherProject?: boolean }>("harnesses.pool.add", {
      harness,
      profileId,
      ...(position !== undefined ? { position } : {}),
    });
  } catch (rpcError) {
    const refusal = readPoolAddRefusal(rpcError);
    if (refusal?.details.code === "unknown_account") {
      return err("not_found", `No account ${profileId}. Use action=list to see the account ids.`);
    }
    if (refusal?.details.code === "harness_pool_account_in_other_project") {
      let facts: AccountFacts | undefined;
      if (!account) {
        try {
          facts = (ctx.describeAccount ?? defaultDescribeAccountForCard)(profileId);
        } catch {
          facts = undefined;
        }
      }
      const provider = account?.provider ?? facts?.provider ?? refusal.details.provider ?? "";
      const label = account?.label ?? facts?.label ?? refusal.details.label ?? profileId;
      const phrase: BillingPhrase =
        account?.phrase ??
        facts?.phrase ??
        (isBillingPhrase(refusal.details.phrase) ? refusal.details.phrase : "in_your_plan");
      const fingerprint = account?.fingerprint ?? facts?.fingerprint ?? refusal.details.fingerprint;
      let otherInfo: OtherProjectAccountInfo | undefined;
      try {
        otherInfo = (ctx.resolveOtherProject ?? defaultResolveOtherProjectForCard)(harness, profileId);
      } catch {
        otherInfo = undefined;
      }
      const resolvedInfo: OtherProjectAccountInfo = otherInfo ?? {
        accountProject: "an unresolved project",
        harnessProject: name,
        unresolved: true,
      };
      const otherProject = resolvedInfo.accountProject;
      const harnessProject = resolvedInfo.harnessProject;
      const otherProjectReason = formatOtherProjectRefusalReason({
        profileId,
        harnessLabel: name,
        info: resolvedInfo,
      });
      const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : undefined;
      const reason =
        typeof params.reason === "string" && params.reason.trim()
          ? `${params.reason.trim()} (${otherProjectReason})`
          : otherProjectReason;
      const asking = await askForAccess({
        requesterId: agentId,
        change: {
          kind: "harness-pool",
          harness,
          harnessLabel: name,
          profileId,
          provider,
          label,
          phrase,
          code: "harness_pool_account_in_other_project",
          otherProject,
          harnessProject,
          otherProjectReason,
          // Unresolved, no pool owns it: [] then, so a card raised then is asked again once a pool does.
          ...(resolvedInfo.accountPoolIds ? { otherPoolIds: resolvedInfo.accountPoolIds } : {}),
          ...(resolvedInfo.harnessPoolId ? { harnessPoolId: resolvedInfo.harnessPoolId } : {}),
          ...(position !== undefined ? { position } : {}),
          ...(fingerprint ? { fingerprint } : {}),
          ...(account?.routerAccount?.type ? { routerType: account.routerAccount.type } : {}),
          ...(account?.routerAccount?.routerLabel ? { routerLabel: account.routerAccount.routerLabel } : {}),
        },
        reason,
        sessionKey,
        operatorDeviceTurn: ctx.operatorDeviceTurn ?? { sessionKey, agentId },
      });
      if (!asking.ok) {
        return err(asking.denial ? "operator_only" : "ask_refused", asking.message);
      }
      const canBill = phraseCanBill(phrase);
      const neutralNote = canBill
        ? `${profileId} belongs to another project and can bill (${bills(phrase)}), so it goes into ${name}'s accounts only with the operator's Allow on the card in this chat.`
        : `${profileId} belongs to another project, so it goes into ${name}'s accounts only with the operator's Allow on the card in this chat.`;
      return ok({
        harness,
        profileId,
        asked: true,
        pending: true,
        code: "harness_pool_account_in_other_project",
        requestId: asking.requestId,
        ...(asking.alreadyAsked ? { alreadyAsked: true } : {}),
        bills: bills(phrase),
        note: `${asking.message} ${neutralNote} Nothing changes until they answer.${elsewhere}`,
      });
    }
    if (refusal?.details.code === "needs_yes") {
      const provider = account?.provider ?? refusal.details.provider ?? "";
      const label = account?.label ?? refusal.details.label ?? profileId;
      const phrase: BillingPhrase =
        account?.phrase ?? (isBillingPhrase(refusal.details.phrase) ? refusal.details.phrase : "pay_per_use");
      const fingerprint = account?.fingerprint ?? refusal.details.fingerprint;
      const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : undefined;
      const reason =
        typeof params.reason === "string" && params.reason.trim()
          ? params.reason.trim()
          : `Adding ${label} to ${name}'s accounts, as you asked.`;
      const asking = await askForAccess({
        requesterId: agentId,
        change: {
          kind: "harness-pool",
          harness,
          harnessLabel: name,
          profileId,
          provider,
          label,
          phrase,
          ...(position !== undefined ? { position } : {}),
          ...(fingerprint ? { fingerprint } : {}),
          ...(account?.routerAccount?.type ? { routerType: account.routerAccount.type } : {}),
          ...(account?.routerAccount?.routerLabel ? { routerLabel: account.routerAccount.routerLabel } : {}),
        },
        reason,
        sessionKey,
        operatorDeviceTurn: ctx.operatorDeviceTurn ?? { sessionKey, agentId },
      });
      if (!asking.ok) {
        return err(asking.denial ? "operator_only" : "ask_refused", asking.message);
      }
      return ok({
        harness,
        profileId,
        asked: true,
        pending: true,
        requestId: asking.requestId,
        question: asking.question,
        ...(asking.alreadyAsked ? { alreadyAsked: true } : {}),
        bills: bills(phrase),
        note: `${asking.message} ${label} can bill (${bills(phrase)}), so it goes into ${name}'s accounts only with the operator's Allow on the card in this chat. Nothing changes until they answer.${elsewhere}`,
      });
    }
    throw rpcError;
  }
  const displayLabel = account?.label ?? profileId;
  return ok({
    harness,
    profileId,
    changed: added.changed,
    list: await refreshedList(harness, added.list),
    note: added.inOtherProject
      ? `${added.changed ? `${displayLabel} is in ${name}'s list now` : `${displayLabel} was already there`}, with the operator's yes, but it belongs to another project: ${name} uses only the accounts of its own pool (Default Pool's when it is bound to none), so it may never be used.`
      : `${added.changed ? `${displayLabel} is in ${name}'s accounts now` : `${displayLabel} was already there`}; it ${account?.canBill ? `bills (${bills(account.phrase)}), with the operator's yes` : "cannot bill"}. It applies from ${name}'s next request.${elsewhere}`,
  });
}

/**
 * Global harness binding changes (`poolId`, `routingProfile`, `defaultMachineId`, `quotaHoldPercent`) alter payer,
 * routing or machine boundaries, or how much of a machine's quota starts may spend, across sessions. Direct RPC
 * writes require trusted operator origin, so the agent path always raises a `harness-binding` confirmation card for
 * the operator to approve.
 */
async function requestBindingChange(
  ctx: HarnessPoolsToolContext,
  agentId: string,
  harness: string,
  params: Record<string, unknown>,
) {
  const definition = harnessDefinitionOf(harness);
  if (!definition) {
    return err("invalid_params", `Arc defines no harness ${harness}.`);
  }
  const name = definition.displayName;

  let poolId: string | null | undefined;
  let poolName: string | undefined;
  if ("poolId" in params && params.poolId !== undefined) {
    if (definition.transportMode !== "endpoint-routed") {
      return err("invalid_params", `${name} runs in machine-signed-in mode and cannot bind to an account pool.`);
    }
    if (params.poolId === null || params.poolId === "") {
      poolId = null;
      poolName = "Default Pool";
    } else if (
      typeof params.poolId === "string" &&
      /^[a-z0-9][a-z0-9._-]{0,119}$/u.test(params.poolId.trim().toLowerCase())
    ) {
      poolId = params.poolId.trim().toLowerCase();
      if (poolId === "default") {
        poolName = "Default Pool";
      } else {
        const listed = await rpc<{ pools?: Array<{ id: string; name: string }> }>("pools.list", {});
        const found = listed.pools?.find((pool) => pool.id === poolId);
        if (!found) {
          return err("not_found", `Account pool "${poolId}" does not exist.`);
        }
        poolName = found.name;
      }
    } else {
      return err("invalid_params", "poolId must be a valid account pool id or null.");
    }
  }

  let routingProfile: string | null | undefined;
  if ("routingProfile" in params && params.routingProfile !== undefined) {
    if (params.routingProfile === null || params.routingProfile === "") {
      routingProfile = null;
    } else if (typeof params.routingProfile === "string" && params.routingProfile.trim().length <= 120) {
      routingProfile = params.routingProfile.trim();
    } else {
      return err("invalid_params", "routingProfile must be a short string or null.");
    }
  }

  let defaultMachineId: string | null | undefined;
  if ("defaultMachineId" in params && params.defaultMachineId !== undefined) {
    if (definition.transportMode !== "machine-signed-in") {
      return err("invalid_params", `${name} runs in endpoint-routed mode and does not use defaultMachineId.`);
    }
    if (params.defaultMachineId === null || params.defaultMachineId === "") {
      defaultMachineId = null;
    } else if (typeof params.defaultMachineId === "string" && params.defaultMachineId.trim().length <= 200) {
      defaultMachineId = params.defaultMachineId.trim();
    } else {
      return err("invalid_params", "defaultMachineId must be a short node id or null.");
    }
  }

  let quotaHoldPercent: number | null | undefined;
  if ("quotaHoldPercent" in params && params.quotaHoldPercent !== undefined) {
    if (definition.transportMode !== "machine-signed-in") {
      return err("invalid_params", `${name} runs in endpoint-routed mode and does not use quotaHoldPercent.`);
    }
    if (params.quotaHoldPercent === null) {
      quotaHoldPercent = null;
    } else {
      quotaHoldPercent = normalizeQuotaHoldPercent(params.quotaHoldPercent);
      if (quotaHoldPercent === undefined) {
        return err(
          "invalid_params",
          `quotaHoldPercent must be an integer from 0 to ${MAX_MACHINE_QUOTA_HOLD_PERCENT}, or null for the default (${DEFAULT_MACHINE_QUOTA_HOLD_PERCENT}).`,
        );
      }
    }
  }

  const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : undefined;
  const reason =
    typeof params.reason === "string" && params.reason.trim()
      ? params.reason.trim()
      : `Update ${name}'s binding as requested.`;
  const asking = await askForAccess({
    requesterId: agentId,
    change: {
      kind: "harness-binding",
      harness,
      harnessLabel: name,
      ...(poolId !== undefined ? { poolId } : {}),
      ...(poolName ? { poolName } : {}),
      ...(routingProfile !== undefined ? { routingProfile } : {}),
      ...(defaultMachineId !== undefined ? { defaultMachineId } : {}),
      ...(quotaHoldPercent !== undefined ? { quotaHoldPercent } : {}),
    },
    reason,
    sessionKey,
    operatorDeviceTurn: ctx.operatorDeviceTurn ?? { sessionKey, agentId },
  });
  if (!asking.ok) {
    return err(asking.denial ? "operator_only" : "ask_refused", asking.message);
  }
  return ok({
    harness,
    asked: true,
    pending: true,
    requestId: asking.requestId,
    question: asking.question,
    ...(asking.alreadyAsked ? { alreadyAsked: true } : {}),
    ...(poolId !== undefined ? { poolId } : {}),
    ...(routingProfile !== undefined ? { routingProfile } : {}),
    ...(defaultMachineId !== undefined ? { defaultMachineId } : {}),
    ...(quotaHoldPercent !== undefined ? { quotaHoldPercent } : {}),
    note: `${asking.message} Changing ${name}'s binding requires the operator's Allow on the card in this chat. Nothing changes until they answer.`,
  });
}

/**
 * One of the harness's settings, set only on the operator's own message in this turn, as the page sets it only for
 * them (Frank, 25 Nov 2026: "make it an option on the harness page"): their typed message, or their harness's on
 * their authority (`run-operator-text.ts`). Anyone else's turn is refused, and told to ask them.
 * Binding changes (`poolId`, `routingProfile`, `defaultMachineId`, `quotaHoldPercent`) always raise an operator
 * confirmation card.
 */
async function set(ctx: HarnessPoolsToolContext, agentId: string, harness: string, params: Record<string, unknown>) {
  const hasBindingPatch =
    params.poolId !== undefined ||
    params.routingProfile !== undefined ||
    params.defaultMachineId !== undefined ||
    params.quotaHoldPercent !== undefined;
  if (hasBindingPatch) {
    return await requestBindingChange(ctx, agentId, harness, params);
  }
  const setting = SETTINGS.find((one) => one === params.setting);
  const value = SETTING_VALUES.find((one) => one === params.value);
  if (!setting || !value) {
    return err(
      "invalid_params",
      "set needs setting (reporting or connectors) and value (on, off, or default, which is off), or a binding field (poolId, routingProfile, defaultMachineId, quotaHoldPercent).",
    );
  }
  const name = harnessDisplayName(harness);
  const runId = typeof ctx.runId === "string" ? ctx.runId : undefined;
  if (!readRunOperatorText(runId)) {
    return err(
      "operator_only",
      `Only the operator changes ${name}'s ${setting} setting: on Admin, Harnesses, or by asking you in their own message. This turn did not start with their own words, so nothing changed.`,
    );
  }
  await rpc("harnesses.settings.set", { harness, setting, value });
  const view = await rpc<View>("harnesses.pool.get", { harness });
  return ok({
    harness,
    setting,
    value,
    settings: settingsOf(view.settings),
    note: `${name}'s ${setting === "reporting" ? `reporting to its maker` : "connectors"} setting is ${value === "default" ? "back on its default, off" : value} now. A running session takes it at its next turn, which reopens it.`,
  });
}

async function run(
  action: Action,
  ctx: HarnessPoolsToolContext,
  agentId: string,
  harness: string,
  params: Record<string, unknown>,
) {
  switch (action) {
    case "list":
      return await list(harness);
    case "add":
      return await add(ctx, agentId, harness, params);
    case "remove": {
      const profileId = typeof params.profileId === "string" ? params.profileId.trim() : "";
      if (!profileId) {
        return err("invalid_params", "remove needs profileId: an account in the list.");
      }
      const removed = await rpc<{ changed: boolean; list: ListEntry[] }>("harnesses.pool.remove", {
        harness,
        profileId,
      });
      return ok({
        harness,
        profileId,
        changed: removed.changed,
        list: await refreshedList(harness, removed.list),
        note: removed.changed
          ? `${profileId} is out of ${harnessDisplayName(harness)}'s accounts, and stays out until it is added again. A session on it moves to the next account at its next request.`
          : `${profileId} was not in ${harnessDisplayName(harness)}'s accounts. Nothing changed.`,
      });
    }
    case "order": {
      const order = Array.isArray(params.order)
        ? params.order.filter((id): id is string => typeof id === "string")
        : [];
      if (order.length === 0) {
        return err(
          "invalid_params",
          "order needs order: the account ids in the order to try them (those left out keep their order after).",
        );
      }
      const ordered = await rpc<{ changed: boolean; list: ListEntry[] }>("harnesses.pool.order", { harness, order });
      return ok({ harness, changed: ordered.changed, list: await refreshedList(harness, ordered.list) });
    }
    case "set":
      return await set(ctx, agentId, harness, params);
  }
}

/** The harnesses a pool is kept for, as the tool's words name them. */
const HARNESS_ROSTER = harnessRoster(ENDPOINT_HARNESS_IDS);

export function createHarnessPoolsTool(ctx: HarnessPoolsToolContext = {}) {
  const agentId = typeof ctx.agentId === "string" ? ctx.agentId.trim() : "";
  return {
    name: "harness_pools",
    label: "Harness account pools",
    ownerOnly: true,
    description:
      `The accounts each coding harness may use (its pool), in the order it tries them, as Admin, Harnesses shows them: harness is the harness's routing name, ${HARNESS_ROSTER}. ` +
      "A harness's own family's plan accounts are in it by themselves (Claude sign-ins in Claude Code's, ChatGPT sign-ins in Codex's, Kimi Code keys in Kimi Code's, GitHub Copilot accounts in GitHub Copilot CLI's), a new sign-in too; anything else (a key that bills, another family's account) is in it only once added. OpenCode has no family: its list starts empty. GitHub Copilot CLI has no sign-in of its own: it runs only on this list. " +
      "action=list (harness): the list with how each bills, where each stands (ready, cooling until, parked, signed-out, needs-ok) and whether the harness's models come from its provider, and the accounts that could be added. " +
      "action=add (harness, profileId, position: from 0, the end when left out; reason: one sentence for the card): a same-project account that cannot bill goes in at once; one that can bill or belongs to another project raises a card in this chat and goes in only on the operator's yes; never put one in any other way. " +
      "action=remove (harness, profileId): out at once, and it stays out, a plan account of the family included, until added again. " +
      "action=order (harness, order: account ids in the order to try them; those left out follow in their order). A cooling account is tried last while it cools, whatever the order. " +
      "action=set (harness, setting: reporting or connectors, value: on, off or default, which is off): whether the harness's sessions report usage and errors to its maker, and whether Claude Code loads the operator's claude.ai connectors; both are off unless the operator turns one on. Only when the operator asks in their own message; action=list shows each and what off turns off. " +
      `action=set with quotaHoldPercent (harness: a machine-signed-in one such as antigravity; an integer 0 to ${MAX_MACHINE_QUOTA_HOLD_PERCENT}, 0 turns the hold off, or null for the default ${DEFAULT_MACHINE_QUOTA_HOLD_PERCENT}): the quota percentage left at which its starts wait; it raises a card in this chat and changes only on the operator's Allow. ` +
      "Say what changed, and that it applies from the harness's next request. What the harness does at a limit (switch account or wait) is the routing rule's, not this list's. Main and owner only.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...ACTIONS], description: "What to do. Defaults to list." },
        harness: {
          type: "string",
          description: `The harness's routing name: ${HARNESS_ROSTER}.`,
        },
        profileId: { type: "string", description: "add, remove: the account's id, from action=list." },
        position: {
          type: "integer",
          minimum: 0,
          description: "add: where it goes in the list, from 0; the end when left out.",
        },
        order: {
          type: "array",
          items: { type: "string" },
          description: "order: account ids in the order to try them.",
        },
        reason: { type: "string", description: "add of an account that can bill: why, one sentence for the card." },
        setting: { type: "string", enum: [...SETTINGS], description: "set: which setting." },
        value: {
          type: "string",
          enum: [...SETTING_VALUES],
          description: "set: on, off, or default (off).",
        },
        poolId: {
          type: ["string", "null"],
          description:
            "set: bind a Mode 1 harness to an account pool id (or null for Default Pool); raises an operator confirmation card.",
        },
        routingProfile: {
          type: ["string", "null"],
          description:
            "set: bind a harness's routing profile id (or null to clear); raises an operator confirmation card.",
        },
        defaultMachineId: {
          type: ["string", "null"],
          description:
            "set: bind a Mode 2 harness's default Sidekick machine id (or null to clear); raises an operator confirmation card.",
        },
        quotaHoldPercent: {
          type: ["integer", "null"],
          minimum: 0,
          maximum: MAX_MACHINE_QUOTA_HOLD_PERCENT,
          description: `set: a Mode 2 harness's quota hold, the percentage of quota left at which its starts wait (0 turns it off), or null for the default (${DEFAULT_MACHINE_QUOTA_HOLD_PERCENT}); raises an operator confirmation card.`,
        },
      },
      required: ["harness"],
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      if (!agentId) {
        return err("caller_identity_required", "A caller agent identity is required.");
      }
      const action = (typeof params.action === "string" ? params.action : "list") as Action;
      if (!ACTIONS.includes(action)) {
        return err("invalid_action", `action is one of ${ACTIONS.join(", ")}.`);
      }
      const harness = typeof params.harness === "string" ? params.harness.trim().toLowerCase() : "";
      if (!HARNESS_NAME_PATTERN.test(harness)) {
        return err("invalid_params", `harness is the harness's routing name: ${HARNESS_ROSTER}.`);
      }
      try {
        return await run(action, ctx, agentId, harness, params);
      } catch (error) {
        return err("harness_pools_failed", error instanceof Error ? error.message : String(error));
      }
    },
  };
}
