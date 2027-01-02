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
import {
  HARNESS_ORDER_SETTING,
  type HarnessAccountsOrderEntry,
} from "../../canon/permission-requests-harness-order.js";
import {
  HARNESS_DEFAULT_MACHINE_REMOVED_REASON,
  type HarnessPoolAccountForm,
  UNRESOLVED_ACCOUNT_PROJECT,
} from "../../canon/permission-requests-harness-pool.js";
import {
  describeHarnessPoolAccount,
  HARNESS_POOL_BILLS_FIRST_CODE,
  HARNESS_POOL_KEEPS_YES_CODE,
} from "../../gateway/harness-pool/edits.js";
import { readHarnessPoolRecord } from "../../gateway/harness-pool/list-store.js";
import {
  formatOtherProjectRefusalReason,
  type OtherProjectAccountInfo,
  resolveHarnessPoolAccountOtherProject,
} from "../../gateway/harness-pool/other-pools.js";
import { harnessSettingsFaultWords } from "../../gateway/harness-pool/settings-fault.js";
import { type LoopbackGatewayClient, withLoopbackGateway } from "../../gateway/loopback/client.js";
import { resolvePlayerOneCodingAgentDir } from "../agent-paths.js";
import { ensureAuthProfileStore } from "../auth-profiles.js";
import { HARNESS_NAME_PATTERN } from "../harness-scope.js";
import { readRunOperatorText } from "../run-operator-text.js";
import { askForAccess } from "./permission-request-tool.js";
import type { OperatorDeviceTurn } from "./policy/operator-devices.js";
import { unknownSandboxedAccount, withSandboxedProfileIds } from "./sandboxed-profile-ids.js";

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
  /** Only in an edit's own answer, which has no `state`: it waits for the operator. */
  needsOk?: true;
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
  storedSettings?: { state: "ok" | "damaged" | "unavailable" };
  poolUnreadable?: true;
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
  /** The caller's exec runs in a sandbox: it reads account ids that may name the person as stand-ins. */
  sandboxed?: unknown;
  /** Resolves project ownership for the operator's approval card (default reads the gateway's pool/project stores). */
  resolveOtherProject?: (harness: string, profileId: string) => OtherProjectAccountInfo | undefined;
  /**
   * The account as the card names it, read in the gateway: `harnesses.pool.add`'s refusal of another project's account
   * names none of it to an agent (default reads the auth store).
   */
  describeAccount?: (profileId: string) => AccountFacts | undefined;
};

type AccountFacts = {
  provider: string;
  label?: string;
  phrase: BillingPhrase;
  fingerprint?: string;
  accountForm?: HarnessPoolAccountForm;
};

function defaultResolveOtherProjectForCard(harness: string, profileId: string): OtherProjectAccountInfo | undefined {
  const poolId = readHarnessPoolRecord(harness)?.poolId;
  return resolveHarnessPoolAccountOtherProject(poolId, profileId);
}

function defaultDescribeAccountForCard(profileId: string): AccountFacts | undefined {
  const store = ensureAuthProfileStore(resolvePlayerOneCodingAgentDir());
  if (!Object.hasOwn(store.profiles, profileId)) {
    return undefined;
  }
  const { provider, label, phrase, fingerprint, accountForm } = describeHarnessPoolAccount(store, profileId);
  return { provider, phrase, accountForm, ...(label ? { label } : {}), ...(fingerprint ? { fingerprint } : {}) };
}

/** The account's own facts for a card, or none when they can't be read: the card then says less. */
function readAccountFacts(ctx: HarnessPoolsToolContext, profileId: string): AccountFacts | undefined {
  try {
    return (ctx.describeAccount ?? defaultDescribeAccountForCard)(profileId);
  } catch {
    return undefined;
  }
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

/**
 * One account as the answer names it: compact, with how it bills in the page's words. A sandboxed caller gets no
 * `label`, which is the operator's own name for the account.
 */
function row(account: ListEntry | Addable, sandboxed: boolean) {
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
    ...(account.label && !sandboxed ? { label: account.label } : {}),
    provider: account.provider,
    ...(router && Object.keys(router).length > 0 ? { router } : {}),
    bills: bills(account.phrase),
    ...("state" in account
      ? {
          state: effectiveState(account),
          joined: account.joined ? "by itself (its family's account)" : "added",
          ...(account.restingUntil ? { until: new Date(account.restingUntil).toISOString() } : {}),
          ...(account.reason ? { reason: account.reason } : {}),
        }
      : {}),
    ...(account.served === false ? { served: false } : {}),
  };
}

/** Re-read the harness's pool view after an edit so returned rows carry real served, state, label and routerAccount. */
async function refreshedList(harness: string, fallback: ListEntry[] | undefined, sandboxed: boolean) {
  try {
    const view = await rpc<View>("harnesses.pool.get", { harness });
    if (
      view.poolUnreadable ||
      view.storedSettings?.state === "damaged" ||
      view.storedSettings?.state === "unavailable"
    ) {
      return (fallback ?? []).map((account) => row(account, sandboxed));
    }
    return (view.list ?? fallback ?? []).map((account) => row(account, sandboxed));
  } catch {
    // The edit already succeeded; fall back to the edit's own list rather than reporting an error.
    return (fallback ?? []).map((account) => row(account, sandboxed));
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
          meaning: `Sends telemetry and error reports to ${settings.maker}. Off, Arc sets ${settings.reporting.switches}.${settings.reporting.alsoStops ? ` ${settings.reporting.alsoStops}` : ""}`,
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

async function list(harness: string, sandboxed: boolean) {
  const view = await rpc<View>("harnesses.pool.get", { harness });
  const name = harnessDisplayName(harness);
  const stored = view.storedSettings?.state;
  if (stored === "damaged" || stored === "unavailable") {
    const { why, fix } = harnessSettingsFaultWords(harness, stored);
    return err("harness_settings_unreadable", `${why}, so its accounts can't be shown or changed. ${fix}`);
  }
  if (view.poolUnreadable) {
    return err(
      "harness_pool_unreadable",
      `Arc can't read ${name}'s account pool right now, so its accounts can't be shown or changed. Try again in a moment. If this keeps happening, restart Arc.`,
    );
  }
  const settings = settingsOf(view.settings);
  return ok({
    harness,
    name,
    list: (view.list ?? []).map((account) => row(account, sandboxed)),
    addable: (view.addable ?? []).map((account) => row(account, sandboxed)),
    ...(settings ? { settings } : {}),
    note:
      `${name} tries these accounts in this order; one that is cooling is tried after the rest until it is back. ` +
      `Its own family's accounts join by themselves, a new sign-in too, and a key that bills while Chat is on for it; anything else is in it only once added. ` +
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
  ahead?: string[];
  accounts?: HarnessAccountsOrderEntry[];
  before?: string[];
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

const SANDBOXED_ORDER_NEEDS_CARD =
  "This puts an account that can bill ahead of accounts that cannot, which needs the operator's yes on a card, and a sandboxed session cannot raise one. Nothing was changed: ask the operator to have an agent that has this tool and runs without a sandbox do it, which asks them on a card.";

/** A sandboxed caller raises no card: the card names the account to the operator, and its answer comes back to the chat. */
const SANDBOXED_ADD_NEEDS_CARD =
  "harness_pools action=add needs the operator's yes on a card for this account, which a sandboxed session cannot raise. Nothing was changed: ask the operator to have an agent that has this tool and runs without a sandbox do it, which asks them on a card.";

/**
 * The answer to an edit refused because it moves an account that can bill ahead of one that cannot: the operator is
 * asked on the card a provider order's or a chat route's is, whose Allow writes the order. Undefined for any other error.
 */
async function askForOrder(
  ctx: HarnessPoolsToolContext,
  agentId: string,
  harness: string,
  params: Record<string, unknown>,
  error: unknown,
) {
  const details = readPoolAddRefusal(error)?.details;
  const accounts = details?.accounts ?? [];
  const moved = accounts.filter((account) => details?.ahead?.includes(account.profileId));
  const first = moved[0];
  if (details?.code !== HARNESS_POOL_BILLS_FIRST_CODE || !first) {
    return undefined;
  }
  if (ctx.sandboxed === true) {
    return err("sandboxed", SANDBOXED_ORDER_NEEDS_CARD);
  }
  const name = harnessDisplayName(harness);
  const names = moved.map((account) => account.label).join(", ");
  const label = names.length <= 120 ? names : `${moved.length} accounts`;
  // As the refusal names it: reading the harness's view here could bind the harness to a pool, and the list asked about
  // would then decide nothing.
  const provider = details.provider ?? first.profileId.split(":")[0];
  const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : undefined;
  const reason =
    typeof params.reason === "string" && params.reason.trim()
      ? params.reason.trim()
      : `Changing the order of ${name}'s accounts, as you asked.`;
  const asking = await askForAccess({
    requesterId: agentId,
    change: {
      kind: "model-default",
      setting: HARNESS_ORDER_SETTING,
      provider,
      model: provider,
      label,
      harness,
      harnessLabel: name,
      accounts,
      before: details.before ?? [],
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
    changed: false,
    asked: true,
    pending: true,
    requestId: asking.requestId,
    question: asking.question,
    ...(asking.alreadyAsked ? { alreadyAsked: true } : {}),
    note: `${asking.message} This puts ${label}, which can bill, ahead of accounts of ${name}'s that cannot, so it is done only with the operator's Allow on the card in this chat. Nothing changes until they answer.`,
  });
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
    const asked = await askForOrder(ctx, agentId, harness, params, rpcError);
    if (asked) {
      return asked;
    }
    const refusal = readPoolAddRefusal(rpcError);
    if (refusal?.details.code === "unknown_account") {
      // A computer's sign-in can be taken out with no account in Arc: its setup makes one, and then it can go back in.
      const setup =
        harnessDefinitionOf(harness)?.transportMode === "machine-signed-in"
          ? ` If it is a sign-in that works on its computer, make its account first: harness_setup (agent: "${harness}", agentId: the agent set up on it on that computer, status: "signed-in").`
          : "";
      return err("not_found", `No account ${profileId}. Use action=list to see the account ids.${setup}`);
    }
    if (refusal?.details.code === "harness_pool_account_in_other_project") {
      const facts = readAccountFacts(ctx, profileId);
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
        accountProject: UNRESOLVED_ACCOUNT_PROJECT,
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
      // The agent's own words or none: the card's question says whose the account is and when it is used.
      const reason = typeof params.reason === "string" ? params.reason.trim() : "";
      if (ctx.sandboxed === true) {
        return err("sandboxed", SANDBOXED_ADD_NEEDS_CARD);
      }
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
          ...(facts?.accountForm ? { accountForm: facts.accountForm } : {}),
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
      const accountForm = readAccountFacts(ctx, profileId)?.accountForm;
      const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : undefined;
      const reason =
        typeof params.reason === "string" && params.reason.trim()
          ? params.reason.trim()
          : `Adding ${label} to ${name}'s accounts, as you asked.`;
      if (ctx.sandboxed === true) {
        return err("sandboxed", SANDBOXED_ADD_NEEDS_CARD);
      }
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
          ...(accountForm ? { accountForm } : {}),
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
  const sandboxed = ctx.sandboxed === true;
  const displayLabel = (sandboxed ? undefined : account?.label) ?? profileId;
  const listNow = await refreshedList(harness, added.list, sandboxed);
  const inList = added.changed ? `${displayLabel} is in ${name}'s accounts now` : `${displayLabel} was already there`;
  // In the list, and left alone until the operator allows it: one whose plan question is open, say.
  // When the list couldn't be read again, `listNow` is the add's own answer, whose entries have no state.
  const waits = listNow.some(
    (entry) =>
      entry.profileId === profileId &&
      (entry.state === "needs-ok" ||
        (entry.state === undefined &&
          added.list?.some((account) => account.profileId === profileId && account.needsOk === true) === true)),
  );
  return ok({
    harness,
    profileId,
    changed: added.changed,
    list: listNow,
    note: added.inOtherProject
      ? `${added.changed ? `${displayLabel} is in ${name}'s list now` : `${displayLabel} was already there`}, with the operator's yes. It is not in ${name}'s own pool, so whether a chat can use it depends on what pays for that chat.`
      : waits
        ? `${inList}, but ${name} doesn't use it until the operator allows it in its window on the Accounts page.${elsewhere}`
        : `${inList}; it ${account?.canBill ? `bills (${bills(account.phrase)}), with the operator's yes` : "cannot bill"}. It applies from ${name}'s next request.${elsewhere}`,
  });
}

/**
 * Global harness binding changes (`poolId`, `routingProfile`, `quotaHoldPercent`) alter payer,
 * routing, or how much of a machine's quota starts may spend, across sessions. Direct RPC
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
    ...(quotaHoldPercent !== undefined ? { quotaHoldPercent } : {}),
    note: `${asking.message} Changing ${name}'s binding requires the operator's Allow on the card in this chat. Nothing changes until they answer.`,
  });
}

/**
 * One of the harness's settings, set only on the operator's own message in this turn, as the page sets it only for
 * them (Frank, 25 Nov 2026: "make it an option on the harness page"): their typed message, or their harness's on
 * their authority (`run-operator-text.ts`). Anyone else's turn is refused, and told to ask them.
 * Binding changes (`poolId`, `routingProfile`, `quotaHoldPercent`) always raise an operator
 * confirmation card.
 */
async function set(ctx: HarnessPoolsToolContext, agentId: string, harness: string, params: Record<string, unknown>) {
  if ("defaultMachineId" in params && params.defaultMachineId !== undefined) {
    return err("invalid_params", HARNESS_DEFAULT_MACHINE_REMOVED_REASON);
  }
  const hasBindingPatch =
    params.poolId !== undefined || params.routingProfile !== undefined || params.quotaHoldPercent !== undefined;
  if (hasBindingPatch) {
    return await requestBindingChange(ctx, agentId, harness, params);
  }
  const setting = SETTINGS.find((one) => one === params.setting);
  const value = SETTING_VALUES.find((one) => one === params.value);
  if (!setting || !value) {
    return err(
      "invalid_params",
      "set needs setting (reporting or connectors) and value (on, off, or default, which is off), or a binding field (poolId, routingProfile, quotaHoldPercent).",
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
  await rpc("harnesses.settings.set", {
    harness,
    setting,
    value,
    ...(runId ? { requestedRunId: runId } : {}),
  });
  const view = await rpc<View>("harnesses.pool.get", { harness });
  return ok({
    harness,
    setting,
    value,
    settings: settingsOf(view.settings),
    note: `${name}'s ${setting === "reporting" ? `reporting to its maker` : "connectors"} setting is ${value === "default" ? "back on its default, off" : value} now. A running session takes it at its next turn, which reopens it.`,
  });
}

/** What taking an account out of a harness's own list stops, and what it does not. */
function removedNote(harness: string, profileId: string): string {
  const name = harnessDisplayName(harness);
  const out = `${profileId} is out of ${name}'s own list, and stays out of it until it is added again.`;
  return harnessDefinitionOf(harness)?.transportMode === "machine-signed-in"
    ? `${out} No chat starts or resumes on it, whatever pool the chat has.`
    : `${out} A session paid from that list goes on with another account in it at its next request, or stops when none can serve or the chat is set to this one. One paid by an account pool can still use this account while it is in the pool, unless the account can bill and is off for Chat: the operator's yes for ${name} went with its place in this list. To stop that, take it out of the pool too (routing's update_pool): that stops it for every chat on the pool, and is refused when it is the account's last pool.`;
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
      return await list(harness, ctx.sandboxed === true);
    case "add":
      return await add(ctx, agentId, harness, params);
    case "remove": {
      const profileId = typeof params.profileId === "string" ? params.profileId.trim() : "";
      if (!profileId) {
        return err("invalid_params", "remove needs profileId: an account in the list.");
      }
      let removed: { changed: boolean; list: ListEntry[] };
      try {
        removed = await rpc<{ changed: boolean; list: ListEntry[] }>("harnesses.pool.remove", { harness, profileId });
      } catch (rpcError) {
        const refusal = readPoolAddRefusal(rpcError);
        if (refusal?.details.code === HARNESS_POOL_KEEPS_YES_CODE) {
          return err("operator_only", refusal.message);
        }
        throw rpcError;
      }
      return ok({
        harness,
        profileId,
        changed: removed.changed,
        list: await refreshedList(harness, removed.list, ctx.sandboxed === true),
        note: removed.changed
          ? removedNote(harness, profileId)
          : `${profileId} was not in ${harnessDisplayName(harness)}'s own list. Nothing changed.`,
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
      let ordered: { changed: boolean; list: ListEntry[] };
      try {
        ordered = await rpc<{ changed: boolean; list: ListEntry[] }>("harnesses.pool.order", { harness, order });
      } catch (rpcError) {
        const asked = await askForOrder(ctx, agentId, harness, params, rpcError);
        if (asked) {
          return asked;
        }
        throw rpcError;
      }
      return ok({
        harness,
        changed: ordered.changed,
        list: await refreshedList(harness, ordered.list, ctx.sandboxed === true),
      });
    }
    case "set":
      return await set(ctx, agentId, harness, params);
  }
}

/** The harnesses a pool is kept for, as the tool's words name them. */
const HARNESS_ROSTER = harnessRoster(ENDPOINT_HARNESS_IDS);

/** The params of `harness_pools` that carry account ids. */
const HARNESS_POOLS_PROFILE_ID_PARAMS = { single: ["profileId"], list: ["order"] } as const;

export function createHarnessPoolsTool(ctx: HarnessPoolsToolContext = {}) {
  const agentId = typeof ctx.agentId === "string" ? ctx.agentId.trim() : "";
  // Declared in the registered factory itself: the tool inventory reads the name from there.
  const tool = {
    name: "harness_pools",
    label: "Harness account pools",
    ownerOnly: true,
    description:
      `The accounts each coding harness may use (its pool), in the order it tries them, as Admin, Harnesses shows them: harness is the harness's routing name, ${HARNESS_ROSTER}. ` +
      "A harness's own family's plan accounts are in it by themselves (Claude sign-ins in Claude Code's, ChatGPT sign-ins in Codex's, Kimi Code keys in Kimi Code's, GitHub Copilot accounts in GitHub Copilot CLI's), a new sign-in too, and so is a key of its family's that bills, while Chat is on for it; anything else (another family's account) is in it only once added. OpenCode has no family: its list starts empty. GitHub Copilot CLI has no sign-in of its own: it runs only on this list. " +
      "action=list (harness): the list with how each bills, where each stands (ready, cooling until, parked, signed-out, needs-ok) and whether the harness's models come from its provider, and the accounts that could be added. " +
      "action=add (harness, profileId, position: from 0, the end when left out; reason: one sentence for the card): a same-project account that cannot bill goes in at once; one that can bill or belongs to another project raises a card in this chat and goes in only on the operator's yes; never put one in any other way. " +
      "action=remove (harness, profileId): out of the harness's own list at once, and it stays out of that list, a plan account of the family included, until added again; one that cannot bill and that the harness uses only with the operator's yes kept in this list is not an agent's to take out, and no card asks: the operator stops it by turning off Use in Arc in the account's window on Accounts & Pools, which stops it everywhere in Arc. A chat paid by an account pool can still use an account that is in the pool: to stop that, take it out of the pool too (routing's update_pool), which stops it for every chat on that pool. No Antigravity chat starts or resumes on a sign-in taken out of its list, whatever its pool. " +
      "action=order (harness, order: account ids in the order to try them; those left out follow in their order; reason: one sentence for the card). An order that puts an account that can bill ahead of one of its provider that cannot raises a card in this chat and is written only on the operator's yes, and so does an add that moves a listed account so. A cooling account is tried last while it cools, whatever the order. " +
      "action=set (harness, setting: reporting or connectors, value: on, off or default, which is off): whether the harness's sessions send telemetry and error reports to its maker, and whether Claude Code loads the operator's claude.ai connectors; both are off unless the operator turns one on. Only when the operator asks in their own message; action=list shows each and what off turns off. " +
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
        reason: {
          type: "string",
          description:
            "add of an account that can bill, or an order that puts one ahead: why, one sentence for the card.",
        },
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
  return withSandboxedProfileIds(
    tool,
    ctx.sandboxed === true,
    HARNESS_POOLS_PROFILE_ID_PARAMS,
    unknownSandboxedAccount,
  );
}
