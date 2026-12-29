import type { AccountPool } from "@/gateway/accountPools";
import type { MachineSignInRecord } from "@/gateway/harnessManager";
import { isDisableStanding, type ProviderAccountsMap } from "@/gateway/providerAccounts";
import type { AccountKind } from "@/lib/accountKind";
import { findModelOverride } from "@/lib/ownerBilling";
import {
  formatProfileLabel,
  resolveWhyActivePool,
  type CoderSessionRowMeta,
  type CoderSessionWhyData,
  type SessionTargetView,
  type WhyPoolFault,
} from "@/pages/admin/harnesses/coder-session-why";
import { harnessTransportMode } from "@/pages/admin/harnesses/model";
import { runOnHarnessDisplayName } from "./useEligibleHarnesses";

export type HarnessTargetView = Extract<SessionTargetView, { kind: "harness" }>;

export type RestingAccounts = {
  /** Every account resting now (whole-account or per-model) or with a dead sign-in. */
  any: ReadonlySet<string>;
  /** Accounts resting as a whole or with a dead sign-in (cannot serve any model). */
  wholeAccount: ReadonlySet<string>;
  /** Model-scoped cooldowns (`scope: "model"`): profile id to cooling model ids/refs. */
  byModel: ReadonlyMap<string, ReadonlySet<string>>;
};

/** Everything the page has read about who pays. A read that failed is null, never an empty answer. */
export type ChatPayerFacts = {
  target: HarnessTargetView;
  meta: CoderSessionRowMeta;
  /** The harness the chat's agent is set to, null for an ordinary agent. Null as a whole: the roster doesn't say. */
  agent: { harnessId: string | null } | null;
  why: CoderSessionWhyData | null;
  whyFailed: boolean;
  pools: readonly AccountPool[] | null;
  accounts: ProviderAccountsMap | null;
  /** The accounts that can't serve now: resting at a limit, for one model alone included, or with a dead sign-in. */
  resting: RestingAccounts | null;
  signIns: readonly MachineSignInRecord[];
  /** Every model the chat's next message may go to, as `provider/model`; empty when nothing says what the chat runs. */
  nextModels: readonly string[];
  /** The model that answered last (`models.running` when `models.readAs` is present), or null when none answered yet. */
  answeredModel: string | null;
  /** The routing entry's leading named account (`model@account`) per `provider/model`, when the endpoint reported any. */
  entryAccounts?: Readonly<Record<string, string>>;
  /** True when the runtime could not read the chat's routing/endpoint list, so entry accounts are unknown. */
  routeUnreadable?: boolean;
  now: number;
};

export type ChatPayer = {
  account: string | null;
  /** The pool in force and, in a few words, why. */
  pool: { name: string; reason?: string } | null;
  /** Why nothing pays, or what couldn't be read, in a sentence. */
  problem: string | null;
};

/** `row` is null for a harness's own account list, which is no pool. */
type PoolInForce = { name: string; reason?: string; row: AccountPool | null };

const NOTHING: ChatPayer = { account: null, pool: null, problem: null };
const POOL_UNREAD = "Couldn't read which pool pays.";
const POOL_FAULTS: Record<WhyPoolFault, string> = {
  unreadable: "The account pool for this chat can't be read, so this chat can't continue.",
  deleted: "The account pool set here was deleted, so this chat can't continue.",
  // Also what a settings store that was lost and made again empty reads as, which no restart brings back.
  "settings-unreadable": "Account pool settings can't be read, so this chat can't continue.",
};

const problemOf = (problem: string): ChatPayer => ({ ...NOTHING, problem });

function withPlan(name: string, plan: string | undefined): string {
  return plan?.trim() && !name.includes(plan.trim()) ? `${name} (${plan.trim()})` : name;
}

/**
 * The reads that say which pool is in force, or null when none of them does.
 *
 * With no pool on the chat, its project or its agent, a harness agent falls back to its harness's own pool and an
 * ordinary agent to the Default Pool, which the runtime then names with the source `agent`. A harness's pool named for
 * an agent the roster calls ordinary means that the two disagree about the agent, so neither is believed.
 *
 * An agent on its own computer's sign-in has no use for the harness's old account list (`legacy`): there the Default
 * Pool's sign-ins decide (`poolForOwnFixedSignIn`).
 */
function readsForPool({ why, agent, target }: ChatPayerFacts): CoderSessionWhyData | null {
  const effective = why?.harnessEffective;
  if (!effective) return null;
  if (effective.source !== "harness" && effective.source !== "legacy") return why;
  if (!agent?.harnessId) return null;
  const ownSignIn =
    agent.harnessId === target.harness && harnessTransportMode(target.harness) === "machine-signed-in";
  if (!ownSignIn || effective.source !== "legacy") return why;
  return why.poolContext.activePool?.source === "default" ? { ...why, harnessEffective: null } : null;
}

/** The pool in force, or what the page says instead of one. */
function poolInForce(facts: ChatPayerFacts): { found: PoolInForce } | { instead: ChatPayer } {
  const { target, meta, agent, pools } = facts;
  const reads = readsForPool(facts);
  if (!reads) return { instead: facts.whyFailed ? problemOf(POOL_UNREAD) : NOTHING };
  // The fallback pool is the one of the harness the agent is set to, whatever this chat runs on.
  const harnessName = runOnHarnessDisplayName(agent?.harnessId ?? target.harness);
  const pool = resolveWhyActivePool({
    why: reads,
    coder: { name: "this agent", harnessName },
    maybeOrdinaryAgent: !agent?.harnessId,
    meta,
    pools: pools ?? [],
    poolsSupported: pools !== null,
  });
  if (pool.unreadable) return { instead: problemOf(pool.fault ? POOL_FAULTS[pool.fault] : POOL_UNREAD) };
  // Without the list of pools, one that was deleted looks like any other.
  if (!pools) return { instead: problemOf(POOL_UNREAD) };
  const row = pools.find((entry) => entry.id === pool.poolId) ?? null;
  if (pool.poolId && !row) return { instead: problemOf(POOL_UNREAD) };
  if (row) {
    const policy = row.allowedHarnessesPolicy;
    if (!policy) return { instead: problemOf(POOL_UNREAD) };
    if (policy.mode === "invalid") {
      return { instead: problemOf(`Which harnesses ${row.name} allows can't be read, so this chat can't continue.`) };
    }
    if (policy.mode === "restricted" && !policy.harnesses.includes(target.harness.toLowerCase())) {
      const harness = runOnHarnessDisplayName(target.harness);
      return { instead: problemOf(`${row.name} doesn't allow ${harness}, so this chat can't continue.`) };
    }
  }
  const name = pool.poolId ? pool.poolName : `${harnessName}'s own account list`;
  return { found: { name, ...(pool.poolReason ? { reason: pool.poolReason } : {}), row } };
}

function providerOf(ref: string): string {
  return ref.includes("/") ? ref.slice(0, ref.indexOf("/")).toLowerCase() : "";
}

function modelIdOf(ref: string): string {
  return ref.includes("/") ? ref.slice(ref.indexOf("/") + 1) : ref;
}

function entryAccountFor(entryAccounts: Readonly<Record<string, string>> | undefined, ref: string): string | undefined {
  if (!entryAccounts) return undefined;
  if (entryAccounts[ref]) return entryAccounts[ref];
  const slash = ref.indexOf("/");
  if (slash <= 0) return undefined;
  const normalized = `${ref.slice(0, slash).toLowerCase()}/${ref.slice(slash + 1)}`;
  return entryAccounts[normalized];
}

function accountKindOf(profileId: string, accounts: ProviderAccountsMap | null): AccountKind | undefined {
  const row = accounts?.profiles?.[profileId];
  const details = accounts?.byProfile[profileId];
  const explicit = row?.accountKind ?? details?.accountKind;
  if (explicit) return explicit;
  const billing = row?.billingPhrase ?? details?.billingPhrase;
  if (billing === "in_your_plan") return "subscription";
  if (billing === "included") return "included";
  if (billing === "pay_per_use") return "api";
  if (row?.type === "api_key") return "api";
  if (row?.type === "oauth" || row?.type === "token") return "subscription";
  return undefined;
}

function providerKeepsOneAccount(provider: string, accounts: ProviderAccountsMap | null): boolean {
  const entry = accounts?.catalogueAccounts?.[provider.toLowerCase()] as { noAccountRotation?: unknown } | undefined;
  return entry?.noAccountRotation === true;
}

/**
 * Whether `profileId` has an explicit per-model `ownerBilling` override for any model in `nextModels`.
 * Runtime `billsInPlaceOfPlan` (`plan-reset.ts:28`) decides by account AND model, so where a model is billed
 * differently from its account, the page names only the pool rather than guessing which account pays.
 */
function hasModelBillingOverride(profileId: string, { accounts, nextModels }: ChatPayerFacts): boolean {
  const view = accounts?.profiles?.[profileId]?.ownerBilling ?? accounts?.byProfile[profileId]?.ownerBilling;
  if (!view) return false;
  return nextModels.some((ref) => Boolean(findModelOverride(view, ref) ?? findModelOverride(view, modelIdOf(ref))));
}

/** Whether an account is there and nothing the page can read keeps it from serving a chat now. */
function accountStands(profileId: string, { accounts, resting, now }: ChatPayerFacts): boolean {
  const row = accounts?.profiles?.[profileId];
  if (!row || !resting || resting.any.has(profileId)) return false;
  if (isDisableStanding(row.disabled, now)) return false;
  if (accounts.switchedOffProviders?.includes(row.provider.toLowerCase())) return false;
  if (row.uses?.arc?.allowed === false || row.uses?.agents?.allowed === false) return false;
  if (row.routerPaused || row.disabledInRouter || row.notServing || row.routerDown || row.suspendedByProvider) {
    return false;
  }
  if (row.extensionStatus === "extension_not_installed" || row.extensionRetired || row.placeStepOpen) return false;
  // A computer's sign-in is never routable: only its own harness uses it.
  return row.type === "machine" || row.routable !== false;
}

/** Whether a plan account is known to be resting or dead for every model the next message may ask for. */
function planKnownResting(planId: string, { resting, nextModels }: ChatPayerFacts): boolean {
  if (!resting) return false;
  if (resting.wholeAccount.has(planId)) return true;
  const cooled = resting.byModel.get(planId);
  return Boolean(
    cooled &&
      nextModels.length > 0 &&
      nextModels.every((ref) => cooled.has(ref) || cooled.has(modelIdOf(ref))),
  );
}

/**
 * Whether a plan account in the pool may serve the chat's next message (`harness-pool/pool.ts:696-742`, `planFor`).
 * Unlike `accountStands`, `uses.agents.allowed === false` does not rule it out because an operator's own chat
 * (`ownChat: true`, `pool.ts:1343`) can still move back to it.
 */
function planCanServeNext(planId: string, facts: ChatPayerFacts): boolean {
  const { accounts, now } = facts;
  const row = accounts?.profiles?.[planId];
  if (!row || row.type === "machine") return false;
  if (planKnownResting(planId, facts)) return false;
  if (isDisableStanding(row.disabled, now)) return false;
  if (accounts.switchedOffProviders?.includes(row.provider.toLowerCase())) return false;
  if (row.uses?.arc?.allowed === false) return false;
  if (row.routerPaused || row.disabledInRouter || row.notServing || row.routerDown || row.suspendedByProvider) {
    return false;
  }
  if (row.extensionStatus === "extension_not_installed" || row.extensionRetired || row.placeStepOpen) return false;
  return row.routable !== false;
}

/**
 * Whether `planFor` (`harness-pool/pool.ts:740`, `return-to-plan.ts:81-130`, `plan-reset.ts:28-36`) may move the next
 * message off a pay-per-use key back to a plan account in the pool. Only applies to a pay-per-use key (`"api"`) on a
 * provider that rotates accounts; in a `"fill"` pool only a plan ahead of the key in `accountOrder` qualifies
 * (`standsInForPlan`). While no qualifying plan can serve, the key is still named.
 */
function planMayTakeTurn(keyId: string, keyProvider: string, facts: ChatPayerFacts, pool: AccountPool): boolean {
  if (accountKindOf(keyId, facts.accounts) !== "api") return false;
  if (providerKeepsOneAccount(keyProvider, facts.accounts)) return false;
  const keyIndex = pool.accountOrder.indexOf(keyId);
  const fill = pool.placement === "fill";
  return pool.accountOrder.some((otherId, index) => {
    if (otherId === keyId) return false;
    if (fill && index > keyIndex) return false;
    const other = facts.accounts?.profiles?.[otherId];
    if (!other || other.type === "machine" || other.provider.toLowerCase() !== keyProvider) return false;
    const kind = accountKindOf(otherId, facts.accounts);
    if (kind !== "subscription" && kind !== "included" && !hasModelBillingOverride(otherId, facts)) return false;
    return planCanServeNext(otherId, facts);
  });
}

/**
 * The account that serves this chat through Arc's endpoint, only when it can serve its next message too.
 *
 * The chat's row names the account it was last moved to, which says nothing about today: it may have left the pool or
 * Arc since. Only `harness-pin` comes from the pool that serves the chat. And after a chat went from one provider to
 * another and back, the row can still name the other provider's account, so its provider must be the model's.
 */
function servingAccount(facts: ChatPayerFacts, pool: AccountPool | null): string | null {
  if (facts.routeUnreadable) return null;
  const account = facts.meta.providerAccount;
  if (account?.source !== "harness-pin" || !pool?.accountOrder.includes(account.profileId)) return null;
  if (!accountStands(account.profileId, facts)) return null;
  const row = facts.accounts?.profiles?.[account.profileId];
  const keyProvider = row?.provider.toLowerCase();
  const { nextModels } = facts;
  if (!keyProvider || nextModels.length === 0 || nextModels.some((ref) => providerOf(ref) !== keyProvider)) return null;
  // An account behind a router serves only the models its router lists (`protocol-proxy-account-walk.ts:368`), which
  // the page isn't told. Name it only when a model-named reply has arrived (`models.readAs` + `models.running`,
  // `useStartedHarnessChat.ts:192`) and every candidate next model is that same one.
  if (row?.via && (!facts.answeredModel || nextModels.some((ref) => ref !== facts.answeredModel))) return null;
  // A routing entry that names an account (`model@account`) puts that account first (`harness-pool/pool.ts:492`,
  // `671-729`), not a stand-in on the chat's row (`sticky.ts:52` is memory-only): never name any other account.
  if (
    nextModels.some((ref) => {
      const named = entryAccountFor(facts.entryAccounts, ref);
      return named !== undefined && named !== account.profileId;
    })
  ) {
    return null;
  }
  // When the account that would be named has its own per-model billing override for any model in `nextModels`,
  // runtime `billsInPlaceOfPlan` (`plan-reset.ts:28`) may treat that model differently from the account's own kind:
  // name the pool alone rather than guessing.
  if (hasModelBillingOverride(account.profileId, facts)) return null;
  // At a turn's first request `planFor` (`harness-pool/pool.ts:740`) moves a chat off a pay-per-use key back to a plan
  // account that can serve — except when the routing entry explicitly names that key (`!lead` at `pool.ts:739`).
  const namedByEntry = nextModels.every((ref) => entryAccountFor(facts.entryAccounts, ref) === account.profileId);
  if (!namedByEntry && planMayTakeTurn(account.profileId, keyProvider, facts, pool)) return null;
  const name = formatProfileLabel(account.profileId, facts.accounts);
  const details = facts.accounts?.byProfile[account.profileId];
  return name ? withPlan(name, details?.accountKind === "api" ? undefined : details?.planLabel) : null;
}

/**
 * The account a person named for the chat with its model, also while another one of the pool stands in for it. The
 * runtime stops the chat when the pool no longer holds it (`pickStopReason`).
 */
function pickedAccount({ meta }: ChatPayerFacts): string | null {
  const account = meta.providerAccount;
  const named = account?.override ?? account;
  return named?.source === "override-user" ? named.profileId : null;
}

const emailOf = (row: MachineSignInRecord | undefined) => row?.email?.trim().toLowerCase();

/**
 * Whether the computer itself showed that the account Arc expects is signed in there. With another one signed in, Arc
 * doesn't open the chat again (`ownSignInAccountRefusal`), and on an offline computer nothing runs. Until the computer
 * has answered, the email in its row is only Arc's own copy, which says neither.
 */
function showsExpectedAccount(signIn: MachineSignInRecord, { accounts }: ChatPayerFacts): boolean {
  const expected = accounts?.profiles?.[signIn.profileId]?.signInEmail?.trim().toLowerCase();
  return signIn.probeStatus === "ok" && Boolean(expected) && emailOf(signIn) === expected;
}

/**
 * Whether another sign-in of the same account rests at a limit: they share one quota, so this one rests too
 * (`sameAccountSignIns`). Sign-ins are of one account when they show the same email; where one shows none, they may be.
 */
function sharesARest(signIn: MachineSignInRecord, { accounts, resting, signIns }: ChatPayerFacts): boolean {
  const email = emailOf(signIn);
  const provider = accounts?.profiles?.[signIn.profileId]?.provider;
  return [...(resting?.any ?? [])].some((id) => {
    const other = accounts?.profiles?.[id];
    if (id === signIn.profileId || other?.type !== "machine" || other.provider !== provider) return false;
    const otherEmail = emailOf(signIns.find((row) => row.profileId === id));
    return !email || !otherEmail || otherEmail === email;
  });
}

/**
 * Who pays for a chat on a computer's own sign-in: the sign-in it started on, never another one of that computer.
 *
 * The runtime runs it only while the pool lists that sign-in (`checkBoundHarnessSessionPoolPolicy`). A pool that never
 * had a list may still let an agent on its own sign-in through, by rules about the agent's projects and the other
 * pools (`isScopedLegacyMachineSignInAllowed`) that this page can't check, so nothing is said there.
 */
function signInPayer(facts: ChatPayerFacts, pool: PoolInForce): ChatPayer {
  const { target, agent, signIns } = facts;
  if (target.place !== "sidekick") return NOTHING;
  if (pool.row?.harnessSignInRefsError) {
    return problemOf(`The sign-ins in ${pool.name} can't be read, so this chat can't continue.`);
  }
  const { nodeId } = target.computer;
  const home = target.signInHome ?? "";
  const held = pool.row?.harnessSignIns?.find((entry) => entry.nodeId === nodeId && (entry.home ?? "") === home);
  if (!held) {
    const maybeOwnSignIn = !agent || agent.harnessId === target.harness;
    const hasList = Boolean(pool.row?.harnessSignIns || pool.row?.harnessSignInsEmptied);
    if (maybeOwnSignIn && !hasList) return NOTHING;
    return problemOf(`${pool.name} doesn't hold this chat's sign-in, so this chat can't continue.`);
  }
  const signIn = signIns.find((row) => row.profileId && row.nodeId === nodeId && (row.home ?? "") === home);
  const stands =
    signIn?.signedIn === true &&
    held.available &&
    showsExpectedAccount(signIn, facts) &&
    accountStands(signIn.profileId, facts) &&
    !sharesARest(signIn, facts);
  const name = stands ? signIn.customName?.trim() || signIn.email?.trim() : undefined;
  return {
    account: name ? withPlan(name, signIn?.plan) : null,
    pool: { name: pool.name, ...(pool.reason ? { reason: pool.reason } : {}) },
    problem: null,
  };
}

/**
 * Who pays for the next message of a chat on a harness. It names an account only when everything the page can read says
 * that account can pay, else the pool alone, and no pool it isn't sure of.
 */
export function chatPayer(facts: ChatPayerFacts): ChatPayer {
  const pool = poolInForce(facts);
  if ("instead" in pool) return pool.instead;
  const { found } = pool;
  if (harnessTransportMode(facts.target.harness) === "machine-signed-in") return signInPayer(facts, found);
  // On another harness than its agent's, the runtime takes the stored accounts of the one and the plan accounts of the
  // other (`readHarnessListedAndPool`), so neither harness's list is what pays.
  if (!found.row && facts.agent?.harnessId !== facts.target.harness) return NOTHING;
  if (found.row?.disabledKinds?.chat) return problemOf(`Chat is off in ${found.name}, so this chat can't continue.`);
  if (found.row?.accountOrder.length === 0) {
    // With the accounts unread, the runtime can send a Default Pool that only looks empty.
    if (!facts.accounts) return problemOf(POOL_UNREAD);
    return problemOf(`${found.name} has no accounts, so this chat can't continue.`);
  }
  const picked = pickedAccount(facts);
  if (picked && !found.row?.accountOrder.includes(picked)) return NOTHING;
  return {
    account: servingAccount(facts, found.row),
    pool: { name: found.name, ...(found.reason ? { reason: found.reason } : {}) },
    problem: null,
  };
}
