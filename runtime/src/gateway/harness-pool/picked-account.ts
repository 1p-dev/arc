/**
 * The account a person named for a harness chat (`/model <provider/model>@<account>`), as the chat's pool follows it.
 *
 * The named account serves while it can. When it cannot, the pool's other accounts that chat may use by itself do, the
 * chat says so in one line, and the named one is first again from the next turn. An account outside the pool, or one
 * used only when picked, never steps in. A named account that left the pool stops the chat instead, and so does one
 * whose extension isn't installed or can't be checked, or whose router adapter isn't loaded.
 *
 * A turn keeps what it started with: the pick its first request read, and the account that serves it while that one
 * can. Reasoning a provider encrypts for one account cannot be read by another, so nothing moves back mid-turn.
 */

import {
  formatPinnedMissingExtensionRefusal,
  mayCredentialExtensionServe,
} from "../../agents/auth-profiles/extension-ready.js";
import { resolveAuthProfileOrder } from "../../agents/auth-profiles/order.js";
import { formatPinYieldNotice } from "../../agents/auth-profiles/pin-yield-notice.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { isVirtualAccountCredential } from "../../agents/auth-profiles/virtual-account-fields.js";
import { withholdsMemoryNotes, withholdsOperatorFacts } from "../../agents/prompt/operator-section.js";
import { normalizeProviderIdForAuth } from "../../agents/provider-id.js";
import { ensureVirtualAccountAdapterLoaded } from "../../agents/providers/virtual-account-adapter.js";
import {
  formatRemovedPinnedAccountRefusal,
  removedAccountRecordIfSingleStore,
} from "../../agents/routing/removed-account-refusal.js";
import { sessionSandboxedOrUnknown } from "../../agents/sandbox/runtime-status.js";
import { sandboxedAccountRef } from "../../agents/tools/sandboxed-profile-ids.js";
import { providerAccountSubject, providerConsumerLabel } from "../../canon/provider-account-subject.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import type { PickedSessionAccount } from "../../sessions/session-account.js";
import type { PoolStanding } from "./standing.js";

const MAX_SESSIONS = 512;

export type TurnPick = {
  runId?: string;
  pick?: PickedSessionAccount;
  /** The account serving the turn, by provider and harness conversation. */
  serving: Map<string, string>;
  /** The moves the chat was told of. */
  announced: Set<string>;
};

const turns = new Map<string, TurnPick>();
/** The sessions told that their start left an entry at its account's limit. */
const startsTold = new Map<string, true>();

/** The session's current turn with the pick it started on; a request outside a turn reads the row's as it is now. */
export function turnPickOf(
  sessionKey: string,
  runId: string | undefined,
  pick: PickedSessionAccount | undefined,
): TurnPick {
  const key = sessionKey.trim().toLowerCase();
  const held = turns.get(key);
  if (held && runId && held.runId === runId) {
    return held;
  }
  const next: TurnPick = {
    ...(runId ? { runId } : {}),
    ...(pick ? { pick } : {}),
    serving: new Map(),
    announced: new Set(),
  };
  if (runId) {
    turns.delete(key);
    turns.set(key, next);
    pruneMapToMaxSize(turns, MAX_SESSIONS);
  }
  return next;
}

/** The account the turn's pick names for `provider`; a request to another provider has none. */
export function pickedFor(turn: TurnPick, provider: string): string | undefined {
  return turn.pick && normalizeProviderIdForAuth(turn.pick.provider) === normalizeProviderIdForAuth(provider)
    ? turn.pick.profileId
    : undefined;
}

/** The pool's list for a chat with a pick: the named account, and the others chat may use by itself. */
export function pickedList(params: {
  store: AuthProfileStore;
  provider: string;
  cfg?: PlayerOneConfig;
  listed: readonly string[];
  picked: string;
}): string[] {
  const { listed, picked, ...read } = params;
  const automatic = new Set(
    resolveAuthProfileOrder({ ...read, listed, routableFor: "chat", named: [picked], use: "automatic" }),
  );
  return listed.filter((profileId) => profileId === picked || automatic.has(profileId));
}

/** The account the request goes to first; undefined leaves it to the pool, when the named one cannot serve now. */
export function leadingAccount(params: {
  picked: string;
  serving: string | undefined;
  listed: readonly string[];
  standing: PoolStanding | undefined;
  /** At a limit the chat waits for its account. */
  waits: boolean;
}): string | undefined {
  const { picked, serving, listed, standing } = params;
  const accountOf = (profileId: string) => standing?.accounts.find((account) => account.profileId === profileId);
  const ready = (profileId: string) => {
    const account = accountOf(profileId);
    return listed.includes(profileId) && (!standing || (account !== undefined && account.restingUntil === undefined));
  };
  if (serving && ready(serving)) {
    return serving;
  }
  return ready(picked) || (params.waits && accountOf(picked)) ? picked : undefined;
}

/** Why a chat whose named account is not in its pool stops, and what to send. It names the provider, never an id or email. */
export function pickStopReason(store: AuthProfileStore, picked: string): string {
  const removed = removedAccountRecordIfSingleStore(picked, (id) => Boolean(store.profiles[id]));
  const provider = store.profiles[picked]?.provider;
  return removed
    ? formatRemovedPinnedAccountRefusal(removed)
    : `This chat is set to an account (${providerAccountSubject({ profileId: picked, ...(provider ? { provider } : {}) })}) that is not in its account pool now, so nothing was sent. Send /model with a model alone to use the pool's accounts, or with an account that is in the pool.`;
}

/**
 * Why a chat stops when its named account can't run for want of its extension: it is not installed, the extension list
 * can't be read, or a router account's adapter isn't loaded, which is tried here first. Undefined when it may run. The
 * same question and words as a chat on Arc (`pickedAccountUnableToServe`): no other account pays in its place.
 */
export function pickExtensionStopReason(
  store: AuthProfileStore,
  picked: string,
  cfg?: PlayerOneConfig,
): string | undefined {
  const credential = store.profiles[picked];
  if (!credential) {
    return undefined;
  }
  const router = isVirtualAccountCredential(credential) ? credential.via.adapter : undefined;
  const adapterLoaded = router === undefined || ensureVirtualAccountAdapterLoaded(router, cfg) !== undefined;
  if (!mayCredentialExtensionServe(credential)) {
    return formatPinnedMissingExtensionRefusal(credential);
  }
  return adapterLoaded
    ? undefined
    : `This chat's picked account cannot run because the "${router}" router adapter isn't loaded yet. Nothing else was tried. Try again in a moment, or pick another model or account.`;
}

/**
 * Tells the chat, once a turn, that another account serves it in place of the named one. A sandboxed session's notice
 * names both by their stand-ins, and the operator's sentence rides apart (`formatPinYieldNotice`).
 */
export function announcePickYield(params: {
  cfg?: PlayerOneConfig;
  turn: TurnPick;
  sessionKey: string;
  store: AuthProfileStore;
  picked: string;
  served: string;
  poolId?: string;
  /** The named account is out for something other than a limit. */
  unavailable: boolean;
  /** A routing entry names the account, and not a person: the entry's model. */
  entryModel?: string;
  /** The model the turn moved to with the account, when it is another one. */
  servedModel?: string;
  /** The chat started on that model: said once for the session, not once a turn. */
  atStart?: true;
  /** The chat stays on the account it moved to. */
  stays?: true;
}): void {
  const { turn, store, picked, served, poolId } = params;
  // An entry's account at its limit is said beside another reason for the same move (`yes-elsewhere.ts`).
  const told = params.entryModel ? `${picked}\u0000${served}` : served;
  if (!turn.runId || turn.announced.has(told)) {
    return;
  }
  if (params.atStart) {
    const key = params.sessionKey.trim().toLowerCase();
    if (startsTold.has(key)) {
      return;
    }
    startsTold.set(key, true);
    pruneMapToMaxSize(startsTold, MAX_SESSIONS);
  }
  turn.announced.add(told);
  const sandboxed =
    sessionSandboxedOrUnknown({ cfg: params.cfg, sessionKey: params.sessionKey }) ||
    withholdsOperatorFacts({ sessionKey: params.sessionKey }) ||
    withholdsMemoryNotes({ sessionKey: params.sessionKey });
  const notice = formatPinYieldNotice({
    store,
    pinnedProfileId: picked,
    servedProfileId: served,
    inPool: poolId !== undefined,
    unavailable: params.unavailable,
    ...(params.entryModel
      ? { entryModel: params.entryModel, modelId: params.entryModel.slice(params.entryModel.indexOf("/") + 1) }
      : {}),
    ...(params.servedModel ? { servedModel: params.servedModel } : {}),
    ...(params.atStart ? { atStart: true } : {}),
    ...(params.stays ? { stays: true } : {}),
    ...(sandboxed
      ? {
          standIns: {
            from: sandboxedAccountRef(picked),
            to: sandboxedAccountRef(served),
            providerLabel: providerConsumerLabel(store.profiles[picked]?.provider),
          },
        }
      : {}),
  });
  emitAgentEvent({
    runId: turn.runId,
    sessionKey: params.sessionKey,
    stream: "lifecycle",
    data: {
      phase: "account_failover",
      fromProfileId: sandboxed ? notice.fromLabel : picked,
      toProfileId: sandboxed ? notice.toLabel : served,
      ...notice,
      ...(poolId ? { poolId } : {}),
    },
  });
}

export function resetTurnPicksForTests(): void {
  turns.clear();
  startsTold.clear();
}
