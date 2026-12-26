/**
 * A harness session's account, written on its own session row (`harnessAccounts`), so it outlives the gateway and the
 * session's key (account placement part 3).
 *
 * The pool's in-memory sticky (`sticky.ts`) is keyed by the key and lost on a restart and on a key renewal; this is
 * keyed by the session, and the caller reads it back from the row on every request (`caller.ts`). The pool writes only
 * when the account changes, or when the session is back on this provider from another, so a session's run of requests on
 * one account writes once. The pin with the newest time is the account that served last (`sessions/session-account.ts`).
 *
 * Bookkeeping only: a write that fails is logged, and the request is served as it was.
 */

import type { AccountMoveFacts } from "../../agents/auth-profiles/plan-reset.js";
import { withPlanLeft } from "../../config/sessions/account-move.js";
import { updateSessionStoreEntry } from "../../config/sessions/store.js";
import type { SessionHarnessAccount } from "../../config/sessions/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { listLiveSeatKeys } from "../../seat-keys/store.js";
import { harnessAccountsOf, withHarnessAccount } from "../../sessions/session-account.js";
import { loadSessionEntry } from "../session-utils.lookup.js";
import { forgetEntryStandIns, forgetStickyAccountsForKey, hasStickyAccounts } from "./sticky.js";

const log = createSubsystemLogger("gateway/harness-pool");

/** How many accounts a pin remembers its session fell over from. */
const MAX_LEFT = 5;

async function writePin(
  sessionKey: string,
  next: (pins: ReturnType<typeof harnessAccountsOf>) => ReturnType<typeof withHarnessAccount> | null,
): Promise<boolean> {
  const loaded = loadSessionEntry(sessionKey);
  if (!loaded.entry) {
    return false;
  }
  let wrote = false;
  await updateSessionStoreEntry({
    storePath: loaded.storePath,
    sessionKey: loaded.legacyKey ?? loaded.canonicalKey,
    update: async (entry) => {
      const pins = next(harnessAccountsOf(entry));
      if (pins === null) {
        return null;
      }
      wrote = true;
      return { harnessAccounts: pins };
    },
  });
  return wrote;
}

/**
 * The session's key was served on `profileId` for `provider`: the row says so, with when, and for which of the
 * harness's own conversations when the pin is the key plus one (`conversation.ts`). With `fellFrom`, the account the
 * request was for and another served in place of, the row remembers it beside those the session left before.
 */
export async function recordSessionAccount(params: {
  sessionKey: string;
  provider: string;
  profileId: string;
  conversation?: string;
  fellFrom?: string;
  /** What the row said was left, for one whose pin was cleared since; or the plans a new session started in place of. */
  leftBefore?: readonly string[];
  /** The plans the session had left before, as the request read them. */
  plansBefore?: SessionHarnessAccount["plans"];
  /** What this move means for a later way back to a plan. */
  facts?: AccountMoveFacts;
  now?: number;
}): Promise<void> {
  const { sessionKey, provider, profileId, conversation } = params;
  const at = params.now ?? Date.now();
  try {
    const wrote = await writePin(sessionKey, (pins) => {
      const key = provider.trim().toLowerCase();
      const current = pins[key];
      const before = current?.left ?? params.leftBefore ?? [];
      const left: string[] = params.fellFrom
        ? [...new Set([params.fellFrom, ...before])].filter((id) => id !== profileId).slice(0, MAX_LEFT)
        : !current || current.profileId === profileId
          ? before.filter((id) => id !== profileId).slice(0, MAX_LEFT)
          : [];
      const leftPlan = params.facts?.leftPlan;
      const plansBefore = current?.plans ?? params.plansBefore;
      const plans = leftPlan ? withPlanLeft(plansBefore, leftPlan, at) : plansBefore;
      const newestOther = Math.max(0, ...Object.entries(pins).map(([other, pin]) => (other === key ? 0 : pin.at)));
      return current?.profileId === profileId &&
        current.conversation === conversation &&
        current.at > newestOther &&
        left.length === (current.left?.length ?? 0)
        ? null
        : withHarnessAccount({ harnessAccounts: pins }, provider, {
            profileId,
            // Newer than every other provider's, also after the clock was set back.
            at: Math.max(at, newestOther + 1),
            ...(conversation ? { conversation } : {}),
            ...(left.length > 0 ? { left } : {}),
            ...(plans ? { plans } : {}),
          });
    });
    if (wrote) {
      log.info(`evt=harness-pool-account-recorded session=${sessionKey} provider=${provider} profile=${profileId}`);
    }
  } catch (error) {
    log.warn(`evt=harness-pool-account-record-failed session=${sessionKey} error=${String(error)}`);
  }
}

/** The session leaves `profileId` for `provider`; a different account recorded since is left alone. */
export async function clearSessionAccount(params: {
  sessionKey: string;
  provider: string;
  profileId: string;
}): Promise<void> {
  const { sessionKey, provider, profileId } = params;
  try {
    await writePin(sessionKey, (pins) =>
      pins[provider.trim().toLowerCase()]?.profileId === profileId
        ? withHarnessAccount({ harnessAccounts: pins }, provider, undefined)
        : null,
    );
  } catch (error) {
    log.warn(`evt=harness-pool-account-clear-failed session=${sessionKey} error=${String(error)}`);
  }
}

/**
 * Forget every in-memory sticky account held for `sessionKey`'s live seat keys
 * so a reset session's next request is placed fresh instead of reusing the old
 * conversation's in-memory account. Short-circuits when no sticky entry is held
 * in memory, and fails open if the seat-key store cannot be read.
 */
export function forgetSessionStickyAccounts(sessionKey: string): void {
  forgetEntryStandIns(sessionKey);
  if (!hasStickyAccounts()) {
    return;
  }
  try {
    for (const seat of listLiveSeatKeys({ sessionKey })) {
      forgetStickyAccountsForKey(seat.keyId);
    }
  } catch (error) {
    log.warn(`evt=harness-pool-sticky-forget-failed session=${sessionKey} error=${String(error)}`);
  }
}
