/**
 * What a side question (`/btw`) is asked and paid with in a chat on a coding harness: the model the chat runs, on the
 * account pool the chat itself pays from. A harness can have a pool of its own, which Arc's rule for an ordinary chat knows nothing of, so the pool is
 * settled here as the harness's own requests settle it (`gateway/harness-pool/pool.ts`). A harness with no pool, only a
 * list of accounts, has the question held to that list. Where Arc can't pay from either, the question is refused with
 * the reason, and no other account is asked.
 */

import { harnessDefinitionOf, harnessTakesNamedAccount } from "../canon/harnesses/index.js";
import { providerConsumerLabel } from "../canon/provider-account-subject.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { checkPoolAllowsHarness } from "../gateway/harness-pool/allowed-harnesses.js";
import { readOrdinaryAgentHarnessSession } from "../gateway/harness-pool/caller.js";
import {
  type HarnessPoolScope,
  readEffectiveHarnessListedAccounts,
  resolveEffectiveHarnessPool,
} from "../gateway/harness-pool/effective-pool.js";
import { usableListedAccounts } from "../gateway/harness-pool/list.js";
import { pickStopReason } from "../gateway/harness-pool/picked-account.js";
import { readSessionProjectIdStrict } from "../projects/pool-read.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { pickedSessionAccountOf } from "../sessions/session-account.js";
import { readSessionTarget } from "../sessions/session-target.js";
import { ensureAuthProfileStore } from "./auth-profiles/store.js";
import { fixtureProviderPassesPoolFence } from "./fixture-pool-fence.js";
import { harnessTurnModel } from "./harness-chat-model/chat-models.js";
import { normalizeProviderIdForAuth } from "./provider-id.js";
import { isPoolListFenced } from "./routing/pools-store.js";
import { type ResolvedPoolRef, sessionRowPoolInputStored } from "./routing/session-pool-rule.js";

/** Who pays for the question: a pool, or the accounts of the harness's own list. */
export type SideQuestionPayer =
  | { pool: ResolvedPoolRef; accounts?: undefined }
  | { pool?: undefined; accounts: string[] };

/** The harness the chat runs on, as its requests name it: its recorded target's, else its runtime's. */
function harnessOfChat(sessionKey: string, entry: SessionEntry): string | undefined {
  const state = readSessionTarget({ sessionKey, entry });
  return state.status === "valid" && state.target.kind === "harness"
    ? state.target.harness
    : entry.acp?.agent?.trim().toLowerCase() || undefined;
}

/**
 * The model a harness chat runs, for a chat whose row pins none: Arc's route knows nothing of it, and the chat's pool may
 * hold no account for the route's. Undefined for any other chat, and where nothing says which model it is.
 */
export async function sideQuestionHarnessModel(params: {
  cfg: PlayerOneConfig;
  sessionKey?: string;
  sessionEntry: SessionEntry;
}): Promise<{ provider: string; model: string } | undefined> {
  const { cfg, sessionEntry } = params;
  const sessionKey = params.sessionKey?.trim();
  if (!sessionKey || sessionEntry.modelOverride?.trim()) {
    return undefined;
  }
  const definition = harnessDefinitionOf(harnessOfChat(sessionKey, sessionEntry));
  if (!definition || definition.models.own) {
    return undefined;
  }
  const running = await harnessTurnModel({ cfg, sessionKey, meta: sessionEntry.acp });
  return running && { provider: running.provider, model: running.model };
}

/**
 * Undefined for a chat that isn't on a harness, and for one on a harness's own sign-in, which no pool of Arc's pays for.
 * Throws when Arc can't answer from the chat's pool.
 */
export function sideQuestionHarnessPayer(params: {
  cfg: PlayerOneConfig;
  agentDir: string;
  provider: string;
  sessionKey?: string;
  sessionEntry: SessionEntry;
}): SideQuestionPayer | undefined {
  const { cfg, provider, sessionEntry } = params;
  const sessionKey = params.sessionKey?.trim();
  const harness = sessionKey ? harnessOfChat(sessionKey, sessionEntry) : undefined;
  if (!sessionKey || !harness) {
    return undefined;
  }
  const definition = harnessDefinitionOf(harness);
  if (definition?.models.own) {
    return undefined;
  }
  const name = definition?.displayName ?? harness;
  const refuse = (why: string): never => {
    // A chat on a harness Arc no longer has can't answer a normal message either.
    const instead = definition ? ` Send the question as a normal message and ${name} answers it.` : "";
    throw new Error(`${why} Nothing was sent.${instead}`);
  };
  let projectId: string | undefined;
  try {
    projectId = readSessionProjectIdStrict(sessionKey);
  } catch {
    // Its project decides the pool, so a guess could be another payer.
    return refuse("This chat's project can't be read now.");
  }
  const { ordinaryAgentHarnessSession, agentRowUnreadable } = readOrdinaryAgentHarnessSession(sessionKey, sessionEntry);
  const scope: HarnessPoolScope = {
    ...sessionRowPoolInputStored(sessionEntry),
    ...(projectId ? { projectId } : {}),
    agentId: resolveAgentIdFromSessionKey(sessionKey),
    ...(agentRowUnreadable ? { agentRowUnreadable } : {}),
  };
  const store = ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false });
  const effective = resolveEffectiveHarnessPool({
    harness,
    // The pool that pays for an ordinary agent's chat on a harness.
    ...(ordinaryAgentHarnessSession ? { poolHarness: "arc" } : {}),
    scope,
    store,
    cfg,
  });
  if (effective.unreadable) {
    return refuse("The account pool this chat pays from can't be read now.");
  }
  const pick = harnessTakesNamedAccount(harness) ? pickedSessionAccountOf(sessionEntry) : undefined;
  const picked =
    pick && normalizeProviderIdForAuth(pick.provider) === normalizeProviderIdForAuth(provider)
      ? pick.profileId
      : undefined;
  /** The account a person picked for the chat has left what pays for it: the chat stops there, and so does this. */
  const stopWithoutPick = (members: readonly string[]) => {
    if (picked && !(members.includes(picked) && store.profiles[picked])) {
      throw new Error(pickStopReason(store, picked));
    }
  };
  if (effective.source === "legacy") {
    const list = readEffectiveHarnessListedAccounts({ harness, scope, store, cfg });
    stopWithoutPick(list.map((account) => account.profileId));
    const accounts = usableListedAccounts(list, provider, store, picked ? [picked] : []);
    if (picked) {
      // Alone: beside others it would count as one Arc chose, and an account used only when picked gives way to them.
      return accounts.includes(picked)
        ? { accounts: [picked] }
        : refuse(
            `The account picked for this chat can bill, and ${name}'s own list of accounts has no OK from you for it.`,
          );
    }
    return accounts.length > 0
      ? { accounts }
      : refuse(`${name}'s own list of accounts, which this chat pays from, has none that can answer /btw.`);
  }
  const allowed = checkPoolAllowsHarness(effective, "arc");
  if (!allowed.ok) {
    return refuse(
      allowed.code === "pool_harness_not_allowed"
        ? `/btw is answered by Arc, and this chat's account pool, ${effective.pool.name}, doesn't allow Arc.`
        : `The allowed harnesses of this chat's account pool, ${effective.pool.name}, can't be read.`,
    );
  }
  const { poolId, pool } = effective;
  if (isPoolListFenced(poolId) && !fixtureProviderPassesPoolFence(provider, cfg)) {
    stopWithoutPick(pool.accountOrder);
    const holdsOne = pool.accountOrder.some(
      (id) => normalizeProviderIdForAuth(store.profiles[id]?.provider ?? "") === normalizeProviderIdForAuth(provider),
    );
    if (!holdsOne) {
      return refuse(
        `/btw would ask a ${providerConsumerLabel(provider)} model, and this chat's account pool, ${pool.name}, has no account for it.`,
      );
    }
  }
  if (effective.source === "session") {
    return { pool: { poolId, source: "session_explicit" } };
  }
  // Arc's own rule has no tier for a pool set on a harness, and only Default Pool may be read as "no pool named".
  if (effective.source === "harness") {
    return { pool: { poolId, source: effective.pool.isDefault ? "default" : "agent" } };
  }
  return { pool: { poolId, source: effective.source } };
}
