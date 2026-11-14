/**
 * The one rule (canon/model-routability.ts), asked for a chat row by every
 * chooser in chat's family: the router's tiers, the subscription step, the
 * fallback walk, Auto, the harness defaults, the pin gate and a harness's
 * `/model` (routing experience, lane 2; the audit's "what must move", items 4
 * to 6).
 *
 * A chooser gathers nothing and tests no set of its own. It asks a
 * {@link ChatRowJudge} for a row's verdict, and the judge hands the canon the
 * three facts it reads: the row's account's place for chat (through
 * `auth-profiles/routability.ts`, the one reader), and the operator's allowed
 * and blocked chat models (the routing store's switches). The verdict says
 * which level decided, so a caller that keeps a row on purpose (the first
 * model of a rule the operator wrote) can tell a blocked model from a kept-out
 * account.
 *
 * Reads fail open: a credential store or a routing store that cannot be read
 * keeps nothing out, so trouble in a store never strips an instance of its
 * models (the same contract as `kept-out-providers.ts`).
 */

import type { NotRoutableReason } from "../../canon/account-routability.js";
import { resolveRowRoutability, type RowRoutability } from "../../canon/model-routability.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { profileRoutabilityOfKind, providerRoutability } from "../auth-profiles/routability.js";
import { ensureAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { modelKey } from "../model-key.js";
import { readModelSwitches } from "./store.js";

const log = createSubsystemLogger("model-router");

/** A chat row: a model on a provider, and, when the choice names one, the account it runs on. */
export type ChatRow = { provider: string; model: string; profileId?: string };

/** The rule's verdict for a chat row, read from facts gathered once for one decision. */
export type ChatRowJudge = (row: ChatRow) => RowRoutability;

/** The account level's answer for a row: why its account is kept out of chat, or undefined when it is not. */
export type ChatAccountReason = (row: ChatRow) => NotRoutableReason | undefined;

const NONE: ReadonlySet<string> = new Set();

/**
 * The judge over facts the caller already holds: the account level's answer
 * and the operator's switches for chat. Pure.
 */
export function chatRowJudge(facts: {
  accountReason: ChatAccountReason;
  allowed?: ReadonlySet<string>;
  blocked?: ReadonlySet<string>;
}): ChatRowJudge {
  return (row) =>
    resolveRowRoutability({
      kind: "chat",
      modelKey: modelKey(row.provider, row.model),
      accountReason: facts.accountReason(row),
      allowedModels: facts.allowed ?? NONE,
      blockedModels: facts.blocked ?? NONE,
    });
}

/**
 * The account level read from a credential store in hand. A row that names
 * its account is judged by that account's own place; any other by its
 * provider's (kept out only when every account of it is). Each answer is kept
 * for the judge's life, which is one decision.
 */
export function chatAccountReasonFromStore(store: AuthProfileStore | null, now?: number): ChatAccountReason {
  if (!store) {
    return () => undefined;
  }
  const byProvider = new Map<string, NotRoutableReason | undefined>();
  return (row) => {
    if (row.profileId && store.profiles?.[row.profileId]) {
      const answer = profileRoutabilityOfKind({ store, profileId: row.profileId, kind: "chat" });
      return answer && !answer.routable ? answer.reason : undefined;
    }
    if (!byProvider.has(row.provider)) {
      const answer = providerRoutability({ store, provider: row.provider, kind: "chat", now });
      byProvider.set(row.provider, answer.routable ? undefined : answer.reason);
    }
    return byProvider.get(row.provider);
  };
}

/** The operator's chat switches, or none when the routing store cannot be read. */
export function readChatModelSwitches(): { allowed: ReadonlySet<string>; blocked: ReadonlySet<string> } {
  try {
    const switches = readModelSwitches("chat");
    return { allowed: new Set(switches.allowed), blocked: new Set(switches.blocked) };
  } catch (err) {
    log.warn(`evt=chat_model_switches_unreadable error=${formatErrorMessage(err)}`);
    return { allowed: NONE, blocked: NONE };
  }
}

/** The credential store the runtime holds, or null when it cannot be read (which keeps nothing out). */
function readAuthProfileStoreSafely(): AuthProfileStore | null {
  try {
    return ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
  } catch (err) {
    log.warn(`evt=chat_row_accounts_unreadable error=${formatErrorMessage(err)}`);
    return null;
  }
}

/** The account level read from the runtime's credential store, on the first row that asks. */
export function readChatAccountReason(now?: number): ChatAccountReason {
  let reason: ChatAccountReason | undefined;
  return (row) => (reason ??= chatAccountReasonFromStore(readAuthProfileStoreSafely(), now))(row);
}

/**
 * The judge read now, from the credential store the runtime holds (or the one
 * given: the walk reads its agent's) and the routing store. For a chooser
 * outside the router, which reads these once for its decision.
 */
export function readChatRowJudge(params?: { store?: AuthProfileStore | null; now?: number }): ChatRowJudge {
  const accountReason =
    params?.store !== undefined
      ? chatAccountReasonFromStore(params.store, params.now)
      : readChatAccountReason(params?.now);
  return chatRowJudge({ accountReason, ...readChatModelSwitches() });
}
