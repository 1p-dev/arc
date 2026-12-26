/** One account's line on the no-answer card, from the availability verdict and what the store records about it. */

import { authProfileDisplayName } from "../../canon/account-name.js";
import type { AvailabilityAccountVerdict } from "../../canon/availability-verdict.js";
import { isOperatorDisableActive, isProviderStatedUsageWindowReason } from "../../canon/availability.js";
import { accountLabelFromProfileId } from "../../canon/provider-account-subject.js";
import type { FailoverReason } from "../../canon/reason-policy.js";
import { accountUseOfSwitch } from "../auth-profiles/account-use-refusal.js";
import { readStoredAccounts } from "../auth-profiles/accounts.js";
import { getActiveModelCooldown } from "../auth-profiles/model-cooldowns.js";
import { everyUseWaits } from "../auth-profiles/routability.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { usageAccountLabel } from "../auth-profiles/usage.js";
import { isVirtualAccountCredential } from "../auth-profiles/virtual-account-fields.js";
import { normalizeProviderId } from "../provider-id.js";
import { providerDisplayName } from "../providers/provider-issue.js";
import { getVirtualAccountAdapter } from "../providers/virtual-account-adapter.js";
import type { NoAnswerAccount } from "./types.js";

/** The code Anthropic gives when an organization doesn't allow a subscription sign-in. */
const ORGANIZATION_BLOCKED_CODE = "oauth_not_allowed_for_organization";

/** The company behind a product whose own name is another. Any other provider goes by its display name. */
const COMPANY_OF: Readonly<Record<string, string>> = {
  anthropic: "Anthropic",
  "openai-codex": "OpenAI",
  gemini: "Google",
  google: "Google",
  "google-antigravity": "Google",
  "google-gemini-cli": "Google",
  "google-vertex": "Google",
  "github-copilot": "GitHub",
};

const LIMIT_OF: Readonly<Record<string, NoAnswerAccount["limit"]>> = {
  "weekly-limit": "weekly",
  "5h-limit": "five_hour",
  "day-limit": "daily",
  "daily-limit": "daily",
};

export function providerNames(provider: string): { provider: string; product: string } {
  const product = providerDisplayName(provider);
  return { provider: COMPANY_OF[normalizeProviderId(provider)] ?? product, product };
}

function ownName(store: AuthProfileStore, profileId: string): string | undefined {
  const credential = store.profiles[profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
  return isVirtualAccountCredential(credential)
    ? usageAccountLabel(store, profileId)
    : (authProfileDisplayName(credential) ?? readStoredAccounts(store)[profileId]?.email ?? undefined);
}

function isApiKey(store: AuthProfileStore, profileId: string): boolean {
  return store.profiles[profileId]?.type === "api_key";
}

/** The account's own name, and that it is a key where a sign-in at the same company has that name too. */
function nameByKind(store: AuthProfileStore, profileId: string): string | undefined {
  const name = ownName(store, profileId);
  const companyOf = (id: string) => providerNames(store.profiles[id]?.provider ?? "").provider;
  if (!name || !isApiKey(store, profileId)) {
    return name;
  }
  const signInToo = Object.keys(store.profiles).some(
    (id) => !isApiKey(store, id) && ownName(store, id) === name && companyOf(id) === companyOf(profileId),
  );
  return signInToo ? `${name} (API key)` : name;
}

/** Tails of an account's id that say nothing to a person: `default`, a number, and any with an email, a UUID or a key in it. */
const UNREADABLE_TAIL_RE = /^(?:default|\d+)$|@|[0-9a-f]{8}-[0-9a-f]{4}-|[0-9a-f]{16}/i;

/** The tail of the account's id, only when it is a word a person gave it. */
function readableTail(profileId: string): string | undefined {
  const tail = accountLabelFromProfileId(profileId)?.trim();
  return tail && !UNREADABLE_TAIL_RE.test(tail) ? tail : undefined;
}

/** "ChatGPT account", "OpenAI API key". */
function whatItIs(store: AuthProfileStore, profileId: string, tells = ""): string {
  const kind = isApiKey(store, profileId) ? "API key" : "account";
  return `${providerNames(store.profiles[profileId]?.provider ?? "").product}${tells} ${kind}`;
}

/**
 * The account as the person knows it: its name, else its email. Undefined for a lone one that has neither: the card then
 * says "Your ChatGPT account". Accounts that would read the same are told apart by the word their id ends in, and where
 * that is no word a person gave (`default`, a UUID, an email) or is the same too, by a number. An id, a UUID or an email
 * is never what tells them apart.
 */
export function accountName(
  store: AuthProfileStore,
  profileId: string,
  standIn?: (profileId: string) => string,
): string | undefined {
  if (standIn) {
    return standIn(profileId);
  }
  const name = nameByKind(store, profileId);
  // The card shows the product beside a name, and in place of a missing one.
  const productOf = (id: string) => providerNames(store.profiles[id]?.provider ?? "").product;
  const product = productOf(profileId);
  const alike = Object.keys(store.profiles).filter((id) => nameByKind(store, id) === name && productOf(id) === product);
  if (alike.length < 2) {
    return name;
  }
  const told = (id: string): string => {
    const tail = readableTail(id);
    const tells = tail ? ` (${tail})` : "";
    return name ? `${name}${tells}` : whatItIs(store, id, tells);
  };
  const own = told(profileId);
  // Numbered by id, so an account keeps its number from card to card.
  const same = alike.filter((id) => told(id) === own).toSorted();
  return same.length > 1 ? `${own} (${same.indexOf(profileId) + 1})` : own;
}

/** The account a step names: a step always says who answers. */
export function accountNameForStep(store: AuthProfileStore, profileId: string): string {
  return accountName(store, profileId) ?? whatItIs(store, profileId);
}

function isAhead(at: number | undefined, now: number): at is number {
  return typeof at === "number" && Number.isFinite(at) && at > now;
}

type Line = Pick<
  NoAnswerAccount,
  "reason" | "limit" | "scope" | "resetAt" | "retryAt" | "setByOwner" | "fix" | "appealUrl"
>;

/** An account that is paused as a whole: at a limit, out of credit, suspended, or resting after failures. */
function pausedLine(params: AccountLineParams): Line {
  const { store, now } = params;
  const { profileId, retryAt } = params.verdict;
  const stats = store.usageStats?.[profileId];
  const retry = isAhead(retryAt, now) ? { retryAt } : {};
  if (
    stats?.disabledReason === "suspended" &&
    (stats.disabledUntil === undefined || isAhead(stats.disabledUntil, now))
  ) {
    return { reason: "suspended", fix: "appeal" };
  }
  if (stats?.disabledReason === "billing" && isAhead(stats.disabledUntil, now)) {
    return { reason: "no_credit", fix: "add_credit", ...retry };
  }
  if (isAhead(stats?.usageCooldownUntil, now)) {
    // A pause the provider didn't state is Arc's own: its end is the next try, no reset.
    if (!isProviderStatedUsageWindowReason(stats.usageCooldownReason)) {
      return { reason: "limited_no_time", scope: "account", retryAt: stats.usageCooldownUntil, fix: "wait" };
    }
    const limit = LIMIT_OF[stats.usageCooldownReason ?? ""];
    return {
      reason: "usage_limit",
      scope: "account",
      resetAt: stats.usageCooldownUntil,
      fix: "wait",
      ...(limit ? { limit } : {}),
    };
  }
  if (params.failed) {
    const line = failedLine(params.failed, store, profileId);
    return line.fix === undefined || line.fix === "wait" ? { ...line, ...retry } : line;
  }
  return (stats?.failureCounts?.rate_limit ?? 0) > 0
    ? { reason: "limited_no_time", scope: "account", fix: "wait", ...retry }
    : { reason: "unknown", fix: "wait", ...retry };
}

function modelLimitLine(store: AuthProfileStore, profileId: string, model: string, now: number): Line {
  const rest = getActiveModelCooldown(store, profileId, model, now);
  const until = rest?.until;
  // A time is a reset only for a used-up limit whose refusal stated it. Without one, Arc's own pause ends then.
  const usedUp = /usage_limit_reached/i.test(`${rest?.reason ?? ""} ${rest?.upstreamError ?? ""}`);
  return usedUp
    ? {
        reason: "usage_limit",
        scope: "model",
        fix: "wait",
        ...(rest?.untilGiven ? { resetAt: until } : { retryAt: until }),
      }
    : { reason: "limited_no_time", scope: "model", fix: "wait", ...(until ? { retryAt: until } : {}) };
}

function signInLine(store: AuthProfileStore, profileId: string): Line {
  const credential = store.profiles[profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
  if (store.usageStats?.[profileId]?.disabledCode === ORGANIZATION_BLOCKED_CODE) {
    return { reason: "organization_blocked" };
  }
  // A router's account signs in at its router, not here.
  if (isVirtualAccountCredential(credential)) {
    return { reason: "sign_in_expired", fix: "open_account" };
  }
  return credential?.type === "api_key"
    ? { reason: "key_refused", fix: "replace_key" }
    : { reason: "sign_in_expired", fix: "sign_in" };
}

/** What the turn's own failure says of an account that nothing in the store holds back. */
function failedLine(reason: FailoverReason | undefined, store: AuthProfileStore, profileId: string): Line {
  switch (reason) {
    case "rate_limit":
      return { reason: "limited_no_time", scope: "account", fix: "wait" };
    case "overloaded":
    case "timeout":
    case "suspended":
      return { reason, ...(reason === "suspended" ? { fix: "appeal" as const } : {}) };
    case "billing":
      return { reason: "no_credit", fix: "add_credit" };
    case "auth":
    case "auth_permanent":
    case "session_expired":
      return signInLine(store, profileId);
    case "model_unavailable_on_account":
      return { reason: "model_not_offered" };
    default:
      return { reason: "unknown" };
  }
}

function lineOf(params: AccountLineParams): Line {
  const { store, verdict, model, now } = params;
  const { profileId, status, retryAt } = verdict;
  const until = isAhead(retryAt, now) ? { retryAt } : {};
  switch (status) {
    case "disabled_account":
      // The verdict also says so of an account that failed for good with no end known.
      return isOperatorDisableActive(store.operatorDisabled?.[profileId], now)
        ? { reason: "turned_off", setByOwner: true, fix: "open_account", ...until }
        : pausedLine(params);
    case "not_used_in_arc":
    case "not_for_unattended":
    case "not_for_others": {
      const switches = { not_used_in_arc: "arc", not_for_unattended: "unattended", not_for_others: "others" } as const;
      const setting = accountUseOfSwitch(store, profileId, switches[status])?.setting;
      return { reason: status, fix: "open_account", ...(setting?.by === "operator" ? { setByOwner: true } : {}) };
    }
    case "disabled_upstream":
      return { reason: "paused_in_router", fix: "open_account" };
    case "auth_expired":
    case "not_connected":
      return signInLine(store, profileId);
    case "cooldown_account":
      return pausedLine(params);
    case "cooldown_account_model":
      return modelLimitLine(store, profileId, model, now);
    case "model_not_served_by_account":
      return { reason: "model_not_offered" };
    case "only_when_picked_account":
      return everyUseWaits(store, profileId)
        ? { reason: "waits_for_answer", fix: "answer_billing" }
        : { reason: "only_when_picked", fix: "open_account" };
    case "only_when_picked_model":
      return { reason: "only_when_picked", fix: "open_account" };
    case "billing_hold":
      return { reason: "waits_for_billing_answer", fix: "answer_billing" };
    case "extension_not_installed":
      return { reason: "extension_missing", fix: "open_account" };
    case "connection_unreachable": {
      const credential = store.profiles[profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
      const health = isVirtualAccountCredential(credential)
        ? getVirtualAccountAdapter(credential.via.adapter)?.connectionHealth(credential.via.connectionProfileId, now)
        : undefined;
      return health && !health.healthy && health.clientKeyRejected
        ? { reason: "router_key_refused", fix: "fix_router_key" }
        : { reason: "router_unreachable", fix: "wait", ...until };
    }
    default:
      return failedLine(params.failed, store, profileId);
  }
}

export type AccountLineParams = {
  store: AuthProfileStore;
  verdict: AvailabilityAccountVerdict;
  provider: string;
  model: string;
  /** How the turn failed on the asked model, for an account the store holds nothing against. */
  failed?: FailoverReason;
  appealUrl?: string;
  /** Arc can't read whether this account's extension is installed. */
  extensionUnknown?: boolean;
  /** The router took no more requests at once on this account's key. */
  tooManyRequests?: boolean;
  now: number;
  /** A sandboxed session's reader: accounts by id, routers by kind. */
  standIn?: (profileId: string) => string;
};

export function accountLine(params: AccountLineParams): NoAnswerAccount {
  const { store, verdict, provider, standIn } = params;
  const { profileId } = verdict;
  const credential = store.profiles[profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
  const via = isVirtualAccountCredential(credential) ? credential.via : undefined;
  const name = accountName(store, profileId, standIn);
  const line: Line = params.extensionUnknown
    ? { reason: "extension_missing", fix: "open_account" }
    : params.tooManyRequests
      ? { reason: "too_many_requests", fix: "wait" }
      : lineOf(params);
  return {
    ...(name ? { name } : {}),
    ...providerNames(provider),
    ...line,
    ...(via ? { router: standIn ? via.adapter : via.label.trim() || via.adapter } : {}),
    ...(line.reason === "suspended" && params.appealUrl ? { appealUrl: params.appealUrl } : {}),
    ...(params.extensionUnknown ? { extensionUnknown: true } : {}),
    ...(standIn ? {} : { profileId }),
  };
}
