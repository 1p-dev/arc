/**
 * The one rule (canon/model-routability.ts), asked for a chat row by every
 * chooser in chat's family: the router's tiers, the subscription step, the
 * fallback walk, Auto, the harness defaults, the pin gate and a harness's
 * `/model` (routing experience, lane 2; the audit's "what must move", items 4
 * to 6).
 *
 * A chooser gathers nothing and tests no set of its own. It asks a
 * {@link ChatRowJudge} for a row's verdict, and the judge hands the canon the
 * facts it reads: the row's account's place for chat (through
 * `auth-profiles/routability.ts`, the one reader) and whether the accounts that
 * keep it out can bill, and the operator's allowed and blocked chat models (the
 * routing store's switches). The verdict says which level decided, so a caller
 * that keeps a row on purpose (the first model of a rule the operator wrote)
 * can tell a blocked model from a kept-out account. An allowed model whose
 * kept-out account bills is held for the operator's OK (canon `needsOk`), and
 * the production judges log it once per boot (`consent-held.ts`).
 *
 * Reads fail open: a credential store or a routing store that cannot be read
 * keeps nothing out, so trouble in a store never strips an instance of its
 * models (the same contract as `kept-out-providers.ts`).
 */

import type { NotRoutableReason } from "../../canon/account-routability.js";
import { resolveRowRoutability, type RowRoutability } from "../../canon/model-routability.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { accountUseRefusal } from "../auth-profiles/account-use-refusal.js";
import {
  profileRoutabilityOfKind,
  providerRoutability,
  storedProfileCanBillEitherWay,
} from "../auth-profiles/routability.js";
import { ensureAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { virtualAccountServesModel } from "../auth-profiles/virtual-account-fields.js";
import { modelKey } from "../model-key.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { isVirtualAccountProfileId } from "../providers/virtual-account-adapter.js";
import { noteNeedsOk } from "./consent-held.js";
import { readModelSwitches } from "./store.js";

const log = createSubsystemLogger("model-router");

/** A chat row: a model on a provider, and, when the choice names one, the account it runs on. */
export type ChatRow = { provider: string; model: string; profileId?: string };

/** The rule's verdict for a chat row, read from facts gathered once for one decision. */
export type ChatRowJudge = (row: ChatRow) => RowRoutability;

/** The account level's answer for a row: why its account is kept out of chat, or undefined when it is not. */
export type ChatAccountReason = (row: ChatRow) => NotRoutableReason | undefined;

/** Whether the accounts that keep a row out of chat can add to a bill. */
export type ChatAccountCanBill = (row: ChatRow) => boolean;

/** Whether the accounts that keep a row out of chat are all off in Arc (Use in Arc, T-1206). */
export type ChatAccountNotUsedInArc = (row: ChatRow) => boolean;

/** The account level of a chat row, as the judge takes it. */
export type ChatAccountFacts = {
  accountReason: ChatAccountReason;
  accountCanBill: ChatAccountCanBill;
  /** Absent: no account is read as off in Arc, and a kept-out row says only that it is kept out. */
  accountNotUsedInArc?: ChatAccountNotUsedInArc;
  /** True when the row names a specific account that this store must judge directly (not fall through to provider level). */
  hasNamedAccount?: (row: ChatRow) => boolean;
};

const NONE: ReadonlySet<string> = new Set();

/**
 * The judge over facts the caller already holds: the account level's answer
 * and the operator's switches for chat. Pure, but for `noteNeedsOk`, which is
 * told of each allowed row held for the operator's OK. `accountCanBill` absent
 * reads every kept-out account as one that can bill.
 */
export function chatRowJudge(facts: {
  accountReason: ChatAccountReason;
  accountCanBill?: ChatAccountCanBill;
  accountNotUsedInArc?: ChatAccountNotUsedInArc;
  allowed?: ReadonlySet<string>;
  blocked?: ReadonlySet<string>;
  noteNeedsOk?: (row: ChatRow) => void;
}): ChatRowJudge {
  return (row) => {
    const accountReason = facts.accountReason(row);
    const verdict = resolveRowRoutability({
      kind: "chat",
      modelKey: modelKey(row.provider, row.model),
      accountReason,
      ...(accountReason && facts.accountCanBill ? { accountCanBill: facts.accountCanBill(row) } : {}),
      ...(accountReason && facts.accountNotUsedInArc?.(row) ? { accountNotUsedInArc: true } : {}),
      allowedModels: facts.allowed ?? NONE,
      blockedModels: facts.blocked ?? NONE,
    });
    if (!verdict.routable && verdict.level === "account" && verdict.needsOk) {
      facts.noteNeedsOk?.(row);
    }
    return verdict;
  };
}

/**
 * The account level read from a credential store in hand. A row that names
 * its account is judged by that account's own place, and bills as that
 * account does; any other by its provider's (kept out only when every account
 * of it is, and billing when any of those can). Each answer is kept for the
 * judge's life, which is one decision. With no store nothing is kept out.
 */
export function chatAccountFactsFromStore(store: AuthProfileStore | null, now?: number): ChatAccountFacts {
  if (!store) {
    return {
      accountReason: () => undefined,
      accountCanBill: () => true,
      accountNotUsedInArc: () => false,
      hasNamedAccount: () => false,
    };
  }
  const providerHasStoredProfiles = (provider: string): boolean => {
    const want = normalizeProviderIdForAuth(provider);
    for (const cred of Object.values(store.profiles ?? {})) {
      if (cred && normalizeProviderIdForAuth(cred.provider) === want) {
        return true;
      }
    }
    return false;
  };
  const named = (row: ChatRow): { specified: boolean; profileId?: string } => {
    const requested = row.profileId?.trim();
    if (!requested) {
      return { specified: false };
    }
    const cred = store.profiles?.[requested];
    if (!cred) {
      if (isVirtualAccountProfileId(requested) || providerHasStoredProfiles(row.provider)) {
        return { specified: true };
      }
      return { specified: false };
    }
    if (normalizeProviderIdForAuth(cred.provider) !== normalizeProviderIdForAuth(row.provider)) {
      return { specified: true };
    }
    if (row.model && !virtualAccountServesModel(cred, row.model)) {
      return { specified: true };
    }
    return { specified: true, profileId: requested };
  };
  const byRow = new Map<string, ReturnType<typeof providerRoutability>>();
  const providerAnswer = (provider: string, model?: string) => {
    const cacheKey = `${provider}\u0000${model ?? ""}`;
    let answer = byRow.get(cacheKey);
    if (!answer) {
      answer = providerRoutability({ store, provider, kind: "chat", ...(model ? { modelId: model } : {}), now });
      byRow.set(cacheKey, answer);
    }
    return answer;
  };
  return {
    accountReason: (row) => {
      const target = named(row);
      if (target.specified) {
        if (!target.profileId) {
          return "placed_not_routable";
        }
        const answer = profileRoutabilityOfKind({
          store,
          profileId: target.profileId,
          kind: "chat",
          provider: row.provider,
          ...(row.model ? { modelId: row.model } : {}),
        });
        return answer && !answer.routable ? answer.reason : undefined;
      }
      const answer = providerAnswer(row.provider, row.model);
      return answer.routable ? undefined : answer.reason;
    },
    accountCanBill: (row) => {
      const target = named(row);
      if (target.specified) {
        if (!target.profileId) {
          return true;
        }
        // An account off in Arc fails closed as able to bill, so no allowed model lifts it (Use in Arc, T-1206).
        if (accountUseRefusal(store, target.profileId)) {
          return true;
        }
        return storedProfileCanBillEitherWay(store, target.profileId, row.model, row.provider);
      }
      const answer = providerAnswer(row.provider, row.model);
      return answer.routable ? true : answer.canBill;
    },
    // The account named, or every account of the provider that could serve, is off in Arc: the reason the row is out
    // is that switch, which the surfaces say as such (`not_used_in_arc`), never "used only when you pick them".
    accountNotUsedInArc: (row) => {
      const target = named(row);
      if (target.specified) {
        return target.profileId !== undefined && accountUseRefusal(store, target.profileId) === "not_used_in_arc";
      }
      const answer = providerAnswer(row.provider, row.model);
      return !answer.routable && answer.notUsedInArc === true;
    },
    hasNamedAccount: (row) => named(row).specified,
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
export function readChatAccountFacts(now?: number): ChatAccountFacts {
  let facts: ChatAccountFacts | undefined;
  const read = () => (facts ??= chatAccountFactsFromStore(readAuthProfileStoreSafely(), now));
  return {
    accountReason: (row) => read().accountReason(row),
    accountCanBill: (row) => read().accountCanBill(row),
    accountNotUsedInArc: (row) => read().accountNotUsedInArc?.(row) ?? false,
    hasNamedAccount: (row) => read().hasNamedAccount?.(row) ?? false,
  };
}

/** Log an allowed chat row held for the operator's OK, once per boot. */
export function noteChatNeedsOk(row: ChatRow): void {
  noteNeedsOk("chat", modelKey(row.provider, row.model));
}

/**
 * The judge read now, from the credential store the runtime holds (or the one
 * given: the walk reads its agent's) and the routing store. For a chooser
 * outside the router, which reads these once for its decision.
 */
export function readChatRowJudge(params?: { store?: AuthProfileStore | null; now?: number }): ChatRowJudge {
  const account =
    params?.store !== undefined
      ? chatAccountFactsFromStore(params.store, params.now)
      : readChatAccountFacts(params?.now);
  return chatRowJudge({ ...account, ...readChatModelSwitches(), noteNeedsOk: noteChatNeedsOk });
}

/**
 * The chat models the operator allowed that wait for the operator's OK now (canon `needsOk`), each noted once per
 * boot by the judge: the startup check's chat half (`gateway/needs-ok-boot-check.ts`). Reads fail open, as the judge's.
 */
export function heldChatRows(): string[] {
  const switches = readChatModelSwitches();
  const judge = readChatRowJudge();
  return [...switches.allowed].filter((key) => {
    const slash = key.indexOf("/");
    if (slash <= 0) {
      return false;
    }
    const verdict = judge({ provider: key.slice(0, slash), model: key.slice(slash + 1) });
    return !verdict.routable && verdict.level === "account" && verdict.needsOk === true;
  });
}
