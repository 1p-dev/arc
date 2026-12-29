/**
 * A harness chat whose account can bill and was allowed for another coding app only (`listedAccountsWithNoPool`): it no
 * longer pays for the chat. The chat is told once when another account takes over, and stops where it can't be told.
 */

import { readStoredAccounts } from "../../agents/auth-profiles/accounts.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { usageAccountLabel } from "../../agents/auth-profiles/usage.js";
import { withholdsMemoryNotes, withholdsOperatorFacts } from "../../agents/prompt/operator-section.js";
import { sessionSandboxedOrUnknown } from "../../agents/sandbox/runtime-status.js";
import { sandboxedAccountRef } from "../../agents/tools/sandboxed-profile-ids.js";
import { providerAccountSubject, providerConsumerLabel } from "../../canon/provider-account-subject.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import { ProtocolRequestError } from "../protocol-proxy-errors.js";
import type { TurnPick } from "./picked-account.js";

/** The stop of such a chat: no other account and no other model of its profile is tried in its place. */
export class LeftAccountStop extends ProtocolRequestError {
  constructor(reason: string) {
    super(403, reason);
  }
}

/** The account each conversation left, by key, provider and conversation, until its chat is told: a failed request may
 * place the conversation on another account before any serves. */
const untold = new Map<string, string>();

export const untoldMoveOf = (key: string): string | undefined => untold.get(key);
export const forgetUntoldMove = (key: string): boolean => untold.delete(key);
export function keepUntoldMove(key: string, account: string): void {
  untold.set(key, account);
  pruneMapToMaxSize(untold, 512);
}

const TURN_ON = "To use it here, turn Chat on for that account on Admin, Accounts & Pools.";

/**
 * Why the chat stops: its list holds no other account (`none`) or none that can serve now (`resting`), or no turn runs
 * that could say another one pays (`untold`). No id or email.
 */
export function yesElsewhereStopReason(
  store: AuthProfileStore,
  account: string,
  left: "none" | "resting" | "untold",
): string {
  const provider = store.profiles[account]?.provider;
  const subject = providerAccountSubject({ profileId: account, ...(provider ? { provider } : {}) });
  const next = {
    none: "No other account in this chat's list can take over.",
    resting: "The other accounts in this chat's list can't serve now.",
    untold: "Send a message here to go on with another account.",
  }[left];
  return `The account this chat was using (${subject}) can bill and is allowed for another coding app only, so nothing was sent. ${TURN_ON} ${next}`;
}

/**
 * Tells the chat, once a turn, which account pays now and why. A sandboxed session's line names both by their stand-ins,
 * and the operator's sentence rides apart, as in `announcePickYield`.
 */
export function announceYesElsewhere(params: {
  cfg?: PlayerOneConfig;
  turn: TurnPick;
  sessionKey: string;
  store: AuthProfileStore;
  from: string;
  served: string;
}): void {
  const { turn, store, from, served } = params;
  if (!turn.runId || turn.announced.has(served)) {
    return;
  }
  turn.announced.add(served);
  const accounts = readStoredAccounts(store);
  const name = usageAccountLabel(store, from, accounts);
  const servedName = usageAccountLabel(store, served, accounts);
  const text = `${name} can bill and is allowed for another coding app only; this chat now runs on ${servedName}. ${TURN_ON}`;
  const sandboxed =
    sessionSandboxedOrUnknown({ cfg: params.cfg, sessionKey: params.sessionKey }) ||
    withholdsOperatorFacts({ sessionKey: params.sessionKey }) ||
    withholdsMemoryNotes({ sessionKey: params.sessionKey });
  const fromRef = sandboxedAccountRef(from);
  const servedRef = sandboxedAccountRef(served);
  const provider = providerConsumerLabel(store.profiles[from]?.provider);
  emitAgentEvent({
    runId: turn.runId,
    sessionKey: params.sessionKey,
    stream: "lifecycle",
    data: {
      phase: "account_failover",
      ...(sandboxed
        ? {
            fromProfileId: fromRef,
            toProfileId: servedRef,
            fromLabel: fromRef,
            toLabel: servedRef,
            text: `This chat's ${provider} account (${fromRef}) can bill and is allowed for another coding app only; this chat now runs on another ${provider} account (${servedRef}). ${TURN_ON}`,
            operatorText: text,
          }
        : { fromProfileId: from, toProfileId: served, fromLabel: name, toLabel: servedName, text }),
    },
  });
}
