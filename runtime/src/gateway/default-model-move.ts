/**
 * The offer to move an install's saved default to a newer model.
 *
 * An install whose saved default order starts on Opus 5.5 stays there when the catalogue's default becomes Opus 5.6:
 * Arc doesn't record who chose 5.5. So it asks, once, in the Inbox. The offer is raised only where the answer matters
 * and the move would work: the catalogue recommends 5.6 in this build, the saved default starts on 5.5 and is what
 * decides for a pool (not Auto, and not a pool with a model choice of its own), and an account of that pool is known to
 * offer 5.6 or lists it (`account-model-list.ts`). Where Arc can't tell, it doesn't ask, and it never runs a model to
 * find out.
 *
 * "Switch" puts 5.6 in 5.5's place in the saved default and keeps the rest: the account and level written on the entry,
 * the fallbacks, and a level set for 5.5 as its own default. A connection can still refuse 5.6, so the default is marked
 * as taken from this offer (`ModelRoutingConfig.defaultFromOffer`): a refused turn goes on with the next model
 * the connection offers (5.5, unless that is refused or switched off too) and saves nothing on the chat. "Keep" changes nothing. Only the operator's answer counts
 * (`registerOperatorOwnEntry`), and whatever they do with the entry, the offer isn't raised again.
 */

import { listAgentHarnesses } from "../agents/agent-harness/store.js";
import { resolveApiKeyForProfile } from "../agents/auth-profiles/oauth.js";
import { resolveAuthProfileOrder } from "../agents/auth-profiles/order.js";
import { ensureAuthProfileStore, loadAuthProfileStoreForSecretsRuntime } from "../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { isVirtualAccountCredential } from "../agents/auth-profiles/virtual-account-fields.js";
import { modelKey } from "../agents/model-key.js";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import {
  configuredThinkingDefaultForModel,
  normalizeProviderIdForAuth,
  type ThinkLevel,
} from "../agents/model-selection.js";
import {
  accountKnownToOfferModel,
  everyAccountDeclinesModel,
  newDefaultWouldBill,
} from "../agents/providers/model-declined-by-accounts.js";
import { accountNamingRef } from "../agents/routing/agent-named-entries.js";
import { readChatRowJudge } from "../agents/routing/chat-row-routability.js";
import { listRefModels } from "../agents/routing/list-ref.js";
import {
  type AccountPool,
  listAccountPools,
  POOL_NATIVE_HARNESS_ID,
  resolvePoolAllowedHarnessesPolicy,
} from "../agents/routing/pools-store.js";
import { routingProfileUses } from "../agents/routing/profile-writes.js";
import { resolveRoute } from "../agents/routing/router.js";
import { isRoutingListOnAChat, readRoutingTable } from "../agents/routing/store.js";
import { commitRoutingTable } from "../agents/routing/table-commit.js";
import { isSignInCredentialType } from "../canon/account-plan.js";
import { formatChainEntry, splitTrailingThinkingLevel } from "../canon/chain-entry.js";
import { HARNESS_IDS } from "../canon/harnesses/index.js";
import { type CuratedModel, curatedRowsForProvider } from "../catalog/curated-models.js";
import {
  askOperator,
  findOperatorEntryEverRaised,
  type OperatorOwnEntryResult,
  type OperatorRequest,
  registerOperatorOwnEntry,
} from "../channels/operator/registry.js";
import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import { mutateConfigFile, SKIP_WRITE } from "../config/mutate.js";
import type { ModelRoutingConfig } from "../config/types.model-routing.js";
import { sleepWithAbort } from "../infra/backoff.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { WEB_UI_NOTIFICATION_CHANNEL_ID } from "../notifications/index.js";
import { ANTHROPIC_SETUP_TOKEN_PREFIX } from "../plugins/provider-auth-token.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { anAccountListsModel } from "./account-model-list.js";
import { readHarnessPoolRecordStrict } from "./harness-pool/list-store.js";

const log = createSubsystemLogger("gateway/default-model-move");

/** The one move on offer. The ids are the same on every provider that serves these rows by their maker's own names. */
export const DEFAULT_MODEL_MOVE = { maker: "anthropic", from: "claude-opus-5-5", to: "claude-opus-5-6" } as const;
const { maker: MAKER, from: FROM, to: TO } = DEFAULT_MODEL_MOVE;

/** The Inbox entry's source id. */
export const DEFAULT_MODEL_MOVE_ENTRY = "default-model-move";

/** What the entry is raised under, and found by afterwards. Only code sets a dedupe key, so no one else's entry has it. */
const RAISED_UNDER = `${DEFAULT_MODEL_MOVE_ENTRY}:${TO}`;

export const DEFAULT_MODEL_MOVE_CHECK_DELAY_MS = 45_000;

/**
 * How often an install that has had no offer is looked at again: a sign-in is known to offer 5.6 only once a call has
 * served it, and a router's list or the saved default can change at any time. Each look reads local state, and at most
 * once a day each account's own model list.
 */
export const DEFAULT_MODEL_MOVE_CHECK_EVERY_MS = 60 * 60_000;

const WHERE = "in Admin, Routing & Models";

type SavedDefault = {
  /** The named list the default points at; none for a chain written on the default itself. */
  list?: string;
  /** The first entry's parts. */
  provider: string;
  model: string;
  profileId?: string;
  models: string[];
};

/** The saved default as an ordered chain. Undefined when there is none, or it is Auto, a role or a need. */
function savedDefault(table: ModelRoutingConfig): SavedDefault | undefined {
  const use = table.default;
  if (!use || "auto" in use) {
    return undefined;
  }
  const models = listRefModels(table, use);
  const first = splitTrailingThinkingLevel(models[0] ?? "");
  if (first.invalidThinking !== undefined) {
    return undefined;
  }
  const { model: ref, profile } = splitTrailingAuthProfile(first.ref);
  const slash = ref.indexOf("/");
  if (slash <= 0) {
    return undefined;
  }
  return {
    ...("list" in use ? { list: use.list } : {}),
    provider: ref.slice(0, slash).trim(),
    model: ref.slice(slash + 1).trim(),
    ...(profile ? { profileId: profile } : {}),
    models,
  };
}

const startsOn = (saved: SavedDefault | undefined, model: string): saved is SavedDefault =>
  saved?.model.toLowerCase() === model;

function catalogueRow(id: string, provider: string = MAKER): CuratedModel | undefined {
  return curatedRowsForProvider(provider).find((row) => row.id === id);
}

/** A model's name as people say it: the catalogue's, without the family's leading "Claude". */
function nameOf(id: string, provider: string = MAKER): string {
  return (catalogueRow(id, provider)?.name ?? catalogueRow(id)?.name ?? id).replace(/^Claude /u, "");
}

/** Whether chats of Arc's own may run in this pool: one kept for other harnesses refuses them. */
function allowsArc(pool: AccountPool): boolean {
  const policy = resolvePoolAllowedHarnessesPolicy(pool);
  return (
    policy.mode === "all-compatible" ||
    (policy.mode === "restricted" && policy.harnesses.includes(POOL_NATIVE_HARNESS_ID))
  );
}

/** The pools the saved default decides for: they serve Arc's chats and have no model order of their own. */
function poolsOnTheDefault(): AccountPool[] {
  return listAccountPools().filter(
    (pool) => pool.strategy.kind === "inherit" && pool.disabledKinds?.chat !== true && allowsArc(pool),
  );
}

const readAccounts = () => ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });

/** What a chat with no choice of its own starts on in this pool. */
function routeIn(cfg: PlayerOneConfig, pool: AccountPool) {
  return resolveRoute({ cfg, context: { resolvedPool: { poolId: pool.id, source: "session_explicit" } } });
}

/** Whether new installs on this provider start on the newer model: by its own recommended row, else by the maker's. */
function isTheDefaultOf(provider: string): boolean {
  const recommended = curatedRowsForProvider(provider).find((row) => row.recommended);
  return (recommended?.id ?? curatedRowsForProvider(MAKER).find((row) => row.recommended)?.id) === TO;
}

/**
 * THE LIMIT: no offer, and no switch, while a pool on the default holds a direct Claude sign-in, until the switch has
 * been seen to work on one. Asked before the offer is raised and again when it is taken: someone can sign in meanwhile.
 *
 * The pool's own list is asked, whatever the account's place or state and whichever account the default names: a chat
 * moves to another at a usage limit, one that is off or paused comes back, and a person can keep a chat that follows the
 * default on an account kept for hand picks. A setup token saved as an API key is a sign-in too. "unread" is a key whose
 * value can't be read, which may be one. The value is compared here and goes nowhere else.
 *
 * To lift the limit, delete this, its two uses, `signedInDirectlyOutcome`, their tests, this file's rows in
 * side-call-turn-context.guard.test.ts, and the sentences in docs/technical/operate/providers.md that name it.
 */
async function heldByDirectSignIn(cfg: PlayerOneConfig, provider: string): Promise<"sign-in" | "unread" | undefined> {
  // The store in hand leaves out an account whose secret couldn't be read; the file has it.
  const onDisk = loadAuthProfileStoreForSecretsRuntime();
  const inHand = readAccounts();
  const store = { ...onDisk, profiles: { ...inHand.profiles, ...onDisk.profiles } };
  let unread = false;
  for (const profileId of new Set(poolsOnTheDefault().flatMap((pool) => pool.accountOrder))) {
    const credential = store.profiles[profileId];
    if (
      !credential ||
      normalizeProviderIdForAuth(credential.provider) !== normalizeProviderIdForAuth(provider) ||
      isVirtualAccountCredential(credential)
    ) {
      continue;
    }
    if (isSignInCredentialType(credential.type)) {
      return "sign-in";
    }
    const key = (await resolveApiKeyForProfile({ cfg, store, profileId }))?.apiKey.trim();
    if (key?.startsWith(ANTHROPIC_SETUP_TOKEN_PREFIX)) {
      return "sign-in";
    }
    unread ||= !key;
  }
  return unread ? "unread" : undefined;
}

/**
 * Whether the move could put work on an account that can cost more: in a pool the saved default decides for, one account
 * lacks the newer model and a dearer one has it. Asked before the offer is raised and again when it is taken.
 */
function wouldBillSomewhere(cfg: PlayerOneConfig, store: AuthProfileStore, saved: SavedDefault): boolean {
  const { provider, profileId } = saved;
  return poolsOnTheDefault().some((pool) =>
    newDefaultWouldBill({
      cfg,
      store,
      provider,
      modelId: TO,
      held: FROM,
      poolId: pool.id,
      ...(profileId ? { onAccount: profileId } : {}),
    }),
  );
}

/**
 * The accounts the move could work on: those of the pools the saved default decides for and where chats do start on the
 * older model. None while in one of those pools all the provider's accounts lack the newer one, or the move could put
 * work on a bill.
 */
function accountsTheMoveIsFor(cfg: PlayerOneConfig, store: AuthProfileStore, saved: SavedDefault): string[] {
  const { provider, profileId } = saved;
  // Kept out of automatic use by the operator: a default can't start on it.
  if (!readChatRowJudge({ store })({ provider, model: TO }).routable) {
    return [];
  }
  const pools = poolsOnTheDefault();
  if (
    pools.some((pool) => everyAccountDeclinesModel({ cfg, store, provider, modelId: TO, poolId: pool.id })) ||
    wouldBillSomewhere(cfg, store, saved)
  ) {
    return [];
  }
  const accounts = pools.flatMap((pool) => {
    const route = routeIn(cfg, pool);
    return route.source === "default" &&
      modelKey(route.primary.provider, route.primary.model) === modelKey(provider, FROM)
      ? resolveAuthProfileOrder({ cfg, store, provider, poolId: pool.id, routableFor: "chat" })
      : [];
  });
  return [...new Set(accounts)].filter((id) => profileId === undefined || id === profileId);
}

function effortName(level: string): string {
  return level.charAt(0).toUpperCase() + level.slice(1);
}

/** What the entry says, from the catalogue in hand. */
function offerBody(from: CuratedModel, to: CuratedModel): string {
  const [older, newer] = [nameOf(FROM), nameOf(TO)];
  // The maker's claim, only while the catalogue's own description still makes it.
  const claimed = /\bAnthropic reports it ahead of Opus 5\.5\b.{0,60}\bagentic coding\b/u.test(to.description ?? "");
  const [was, will] = [from.effort?.default, to.effort?.default];
  return [
    ...(claimed
      ? [`Anthropic reports that ${newer} does better than ${older} at coding tasks an agent works through by itself.`]
      : []),
    `Until you switch, new chats here start on ${older}.`,
    `If you switch, chats and scheduled tasks that follow the default use ${newer} from their next message or run. This includes open chats that follow the default. If your connection refuses ${newer}, Arc answers with the next Claude model it offers.`,
    ...(was && will && was !== will
      ? [
          `${newer} starts at ${effortName(will)} effort, where ${older} starts at ${effortName(was)}. A level you set yourself is kept.`,
        ]
      : []),
    "Chats, agents, rules and account pools with their own choice of model stay as they are.",
  ].join("\n\n");
}

const switchLabel = () => `Switch to ${nameOf(TO)}`;
const keepLabel = () => `Keep ${nameOf(FROM)}`;

/** Raises the offer where it applies. True when it has been raised, now or before: there is nothing left to look for. */
export async function offerDefaultModelMove(): Promise<boolean> {
  const [from, to] = [catalogueRow(FROM), catalogueRow(TO)];
  const saved = savedDefault(readRoutingTable());
  if (!from || !to || !startsOn(saved, FROM) || !isTheDefaultOf(saved.provider)) {
    return false;
  }
  const { provider } = saved;
  const cfg = loadConfig();
  const store = readAccounts();
  const accounts = accountsTheMoveIsFor(cfg, store, saved);
  if (accounts.length === 0) {
    return false;
  }
  if (findOperatorEntryEverRaised(RAISED_UNDER)) {
    return true;
  }
  if (await heldByDirectSignIn(cfg, provider)) {
    return false;
  }
  if (
    !accounts.some((id) =>
      accountKnownToOfferModel({ store, provider, modelId: TO, profileId: id, listsCount: true }),
    ) &&
    !(await anAccountListsModel({ cfg, store, provider, modelId: TO, profileIds: accounts }))
  ) {
    return false;
  }
  // Reading a key or a list takes a moment, in which the default can have been changed.
  if (!startsOn(savedDefault(readRoutingTable()), FROM)) {
    return false;
  }
  const { requestId } = await askOperator({
    question: `Switch your default model to ${nameOf(TO)}?`,
    tagline: "Arc found it on your connection. Nothing changes unless you switch.",
    body: { markdown: offerBody(from, to) },
    // In the Default Project's Inbox, where the web app starts: an entry of no project shows under all projects only.
    source: { kind: "system", id: DEFAULT_MODEL_MOVE_ENTRY, label: "Arc", projectId: DEFAULT_PROJECT_ID },
    urgency: "low",
    // The Inbox alone: an answer from a chat app wouldn't be the operator's own page.
    channels: [WEB_UI_NOTIFICATION_CHANNEL_ID],
    dedupeKey: RAISED_UNDER,
    options: [
      { label: switchLabel(), effect: `${nameOf(TO)} takes ${nameOf(FROM)}'s place in your default order.` },
      { label: keepLabel(), effect: `Nothing changes. You can switch later ${WHERE}.` },
    ],
  });
  log.info(`evt=default_model_move_offered to=${TO} request=${requestId}`);
  return true;
}

/** Whether a harness's saved settings name this list. Settings that can't be read may name it, so they count. */
function harnessRunsOn(harness: string, list: string): boolean {
  const read = readHarnessPoolRecordStrict(harness);
  if (read.status === "absent") {
    return false;
  }
  const record = read.status === "present" ? read.record : read.status === "malformed" ? read.rest : undefined;
  return record === undefined || record.routingProfile === list;
}

/**
 * Whether anything besides the default runs on this list: it must stay as it is when the default moves. A call's
 * temporary route isn't asked for: it ends with the call.
 */
function listHasOtherUsers(table: ModelRoutingConfig, list: string): boolean {
  const uses = routingProfileUses(table, list, listAgentHarnesses());
  return (
    uses.harnessAgents.length + uses.agents.length + uses.rules.length > 0 ||
    listAccountPools().some((pool) => pool.strategy.kind === "profile" && pool.strategy.profileId === list) ||
    HARNESS_IDS.some((harness) => harnessRunsOn(harness, list)) ||
    isRoutingListOnAChat(list)
  );
}

/**
 * Whether an agent wrote the account on the default's first entry. The switch keeps that account, and the offer doesn't
 * name it, so taking the offer is no pick of it: the entry stays the agent's, and an account now used only when picked
 * refuses the switch.
 */
function agentNamedTheAccount(table: ModelRoutingConfig, saved: SavedDefault): boolean {
  const ref = accountNamingRef(saved.models[0])?.ref;
  const places = ["default", ...(saved.list === undefined ? [] : [`list:${saved.list}`])];
  return ref !== undefined && places.some((place) => table.agentNamed?.[place]?.includes(ref) === true);
}

/** The table with the newer model in the older one's place at the head of the default. */
function withMovedDefault(table: ModelRoutingConfig, saved: SavedDefault): ModelRoutingConfig {
  const [first, ...rest] = saved.models;
  const { thinking, harness } = splitTrailingThinkingLevel(first);
  const ref = `${saved.provider}/${TO}${saved.profileId ? `@${saved.profileId}` : ""}`;
  const isNew = (entry: string) => splitTrailingThinkingLevel(entry).ref.toLowerCase() === ref.toLowerCase();
  // The newer model as a fallback on the same account is what now leads, at the level set there when the lead has none.
  const setThere = rest.filter(isNew).map((entry) => splitTrailingThinkingLevel(entry).thinking);
  const models = [
    formatChainEntry(ref, thinking ?? setThere.find((level) => level !== undefined) ?? null, harness ?? null),
    ...rest.filter((entry) => !isNew(entry)),
  ];
  const list = saved.list === undefined ? undefined : table.lists?.[saved.list];
  return saved.list !== undefined && list && !listHasOtherUsers(table, saved.list)
    ? { ...table, lists: { ...table.lists, [saved.list]: { ...list, models } } }
    : { ...table, default: { models } };
}

/** The level this process copied to the newer model for a switch that isn't made yet: what a failed switch takes back. */
let copied: ThinkLevel | undefined;

/** Writes the config. A write that landed counts, though what follows it failed: the file holds the change. */
async function writeConfig(change: Parameters<typeof mutateConfigFile<true>>[0]): Promise<void> {
  try {
    await mutateConfigFile(change, { label: "default-model-move" });
  } catch (err) {
    if ((err as { persisted?: unknown } | null)?.persisted !== true) {
      throw err;
    }
  }
}

/** Copies a level set for the older model as its own default to the newer one, unless that has one. */
async function carryLevel(provider: string): Promise<void> {
  await writeConfig((config) => {
    const cfg = config as PlayerOneConfig;
    const level = configuredThinkingDefaultForModel(cfg, provider, FROM);
    if (!level || configuredThinkingDefaultForModel(cfg, provider, TO)) {
      return SKIP_WRITE;
    }
    // A level is only ever read from this map, so the map is there.
    const models = config.agents.defaults.models;
    const key = modelKey(provider, TO);
    models[key] = { ...models[key], params: { ...models[key]?.params, thinking: level } };
    copied = level;
    return true;
  });
}

/** Takes the copied level back. When that can't be saved either it stays noted, and the next failed switch tries again. */
async function takeBackLevel(provider: string): Promise<void> {
  try {
    await writeConfig((config) => {
      const models = config.agents?.defaults?.models;
      const key = modelKey(provider, TO);
      if (!copied || models?.[key]?.params?.thinking !== copied) {
        return SKIP_WRITE;
      }
      delete models[key].params.thinking;
      if (Object.keys(models[key].params).length === 0) {
        delete models[key].params;
      }
      if (Object.keys(models[key]).length === 0) {
        delete models[key];
      }
      return true;
    });
    copied = undefined;
  } catch (err) {
    log.warn(`evt=default_model_move_level_left error=${formatErrorMessage(err)}`);
  }
}

/**
 * Makes the change. Throws when it couldn't be saved; does nothing when the default stopped starting on the older model.
 * The level goes first: a restart in between leaves the default as it was and the offer open, and the next Switch
 * completes it. The other way round it would find the default moved, and the level lost. Answers what held it back, when
 * the limit or a bill did: nothing is written then.
 */
async function moveDefault(provider: string): Promise<"sign-in" | "unread" | "bill" | undefined> {
  let made = false;
  try {
    const held = await heldByDirectSignIn(loadConfig(), provider);
    if (held) {
      return held;
    }
    const asked = savedDefault(readRoutingTable());
    if (asked && wouldBillSomewhere(loadConfig(), readAccounts(), asked)) {
      return "bill";
    }
    await carryLevel(provider);
    // Read again after the wait, and written in the same step: a change made meanwhile is never written over.
    const table = readRoutingTable();
    const saved = savedDefault(table);
    if (startsOn(saved, FROM) && saved.provider === provider) {
      const committed = commitRoutingTable(withMovedDefault(table, saved), {
        defaultFromOffer: `${provider}/${TO}`,
        byOperator: !agentNamedTheAccount(table, saved),
      });
      if (!committed.ok) {
        throw new Error(`the routing table refused it: ${committed.reason}`);
      }
      made = true;
      copied = undefined;
    }
    return undefined;
  } finally {
    if (!made) {
      await takeBackLevel(provider);
    }
  }
}

/** What new chats start on now, by name. */
function currentStart(): string {
  const use = readRoutingTable().default;
  if (use && "auto" in use) {
    return "the model Auto picks";
  }
  // In a pool that follows the default: another pool's own order isn't what was changed.
  const cfg = loadConfig();
  const [pool] = poolsOnTheDefault();
  const route = pool ? routeIn(cfg, pool) : resolveRoute({ cfg, context: {} });
  return route.source === "none" ? "no model" : nameOf(route.primary.model, route.primary.provider);
}

const keptOutcome = () => `Your default is still ${nameOf(FROM)}. Switch later ${WHERE}.`;
const changedMeanwhileOutcome = () =>
  `Nothing was changed, because the default model was changed after this was sent. New chats here start on ${currentStart()}. Change it ${WHERE}.`;

/** It sends no one straight to the default: one set by hand has no stand-in when the connection refuses the model. */
const signedInDirectlyOutcome = () =>
  `Nothing was changed, because your default can now use a direct Claude sign-in, and Arc doesn't make this switch for those yet. Your default is still ${nameOf(FROM)}. To move yourself, try ${nameOf(TO)} in one chat first, then change the default ${WHERE}.`;

const wouldBillOutcome = () =>
  `Nothing was changed, because ${nameOf(TO)} would now run on an account that adds to your bill: the one that covers ${nameOf(FROM)} doesn't have it. Your default is still ${nameOf(FROM)}. To move anyway, change the default ${WHERE}.`;

/** Carries out the operator's choice and says what came of it. */
async function answerDefaultModelMove(request: OperatorRequest, answer: string): Promise<OperatorOwnEntryResult> {
  if (request.id !== findOperatorEntryEverRaised(RAISED_UNDER)) {
    return { ok: false, error: "not_the_offer", message: "This isn't an offer Arc made, so nothing was changed." };
  }
  const saved = savedDefault(readRoutingTable());
  if (!startsOn(saved, FROM)) {
    return { ok: true, outcome: changedMeanwhileOutcome() };
  }
  // By place, as the entry was made: a new catalogue can spell a name another way while the entry waits.
  if (answer !== request.options?.[0]) {
    return { ok: true, outcome: keptOutcome() };
  }
  let held: Awaited<ReturnType<typeof moveDefault>>;
  try {
    held = await moveDefault(saved.provider);
  } catch (err) {
    log.warn(`evt=default_model_move_failed error=${formatErrorMessage(err)}`);
  }
  // Said from the table as it stands, whatever the write reported.
  const now = savedDefault(readRoutingTable());
  if (startsOn(now, TO)) {
    log.info(`evt=default_model_moved provider=${saved.provider} to=${TO}`);
    return { ok: true, outcome: `Your default is now ${nameOf(TO)}. Change it back ${WHERE}.` };
  }
  if (startsOn(now, FROM)) {
    if (held === "sign-in") {
      return { ok: true, outcome: signedInDirectlyOutcome() };
    }
    if (held === "bill") {
      return { ok: true, outcome: wouldBillOutcome() };
    }
    return {
      ok: false,
      error: "not_saved",
      message: `Arc couldn't save the change. Your default is still ${nameOf(FROM)}. Try again, or change it ${WHERE}.`,
    };
  }
  return { ok: true, outcome: changedMeanwhileOutcome() };
}

/** Acts on the offer's answers from now on, and holds the entry to them. */
export function registerDefaultModelMoveAnswer(): void {
  registerOperatorOwnEntry(DEFAULT_MODEL_MOVE_ENTRY, answerDefaultModelMove);
}

/** Looks for a chance to raise the offer until it has been. */
export async function runDefaultModelMove(signal: AbortSignal): Promise<void> {
  await sleepWithAbort(DEFAULT_MODEL_MOVE_CHECK_DELAY_MS, signal);
  for (;;) {
    try {
      if (await offerDefaultModelMove()) {
        return;
      }
    } catch (err) {
      log.warn(`evt=default_model_move_check_failed error=${formatErrorMessage(err)}`);
    }
    await sleepWithAbort(DEFAULT_MODEL_MOVE_CHECK_EVERY_MS, signal);
  }
}
