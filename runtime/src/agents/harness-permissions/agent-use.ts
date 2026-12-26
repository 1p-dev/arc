/**
 * Who may give a harness agent work while its account's "Let my agents use it" switch is off (A-1127-11, canon
 * `agent-use.ts`; Frank, 27 Nov 2026: customers drive such a subscription interactively, and decide whether to allow
 * their agents).
 *
 * ONLY A PERSON'S OWN CHAT. A turn passes when it is a person's own message in that harness agent's own chat, read
 * from the turn's origin stamp and never from its words (`isPersonsOwnChatTurn`): positively the operator's, entered in
 * this session rather than passed on from another, and descended from no scheduled job. Everything else is refused
 * while the switch is off: an agent's or a teammate's start or send, a delegation, a flow, and any job or schedule,
 * one the operator wrote himself included, since nobody is driving it.
 *
 * WHICH ACCOUNT. A harness whose sign-in hook declares the switch (`HarnessSignIn.agentUseSwitch`: its own sign-in
 * on the agent's computer) runs on one account, and the rule reads that account. A harness on Arc's endpoint
 * runs on its pool of accounts, and the rule refuses only when every account in the pool has its switch off; the pool
 * itself skips each account that is off for such a turn (`gateway/harness-pool/pool.ts`). A harness with a sign-in hook
 * that declares no switch is untouched.
 *
 * AN ACCOUNT THAT CANNOT BE FOUND reads as off (fail-closed), as the other rules on the account held on a computer read
 * a computer they cannot place: a start on a computer that cannot be checked is
 * refused (`checkHarnessComputer`). A person's own chat is never refused by this rule, account or none, because it is
 * judged before the account is read. A fault reading the account once the agent's row shows it is a harness agent is
 * refused too; a fault before that (its row unread) refuses nobody, so a broken store never turns every agent into a
 * refused one, and the pool still skips each account that is off.
 */

import { ACCOUNT_POOLS_REPAIR } from "../../canon/account-pools-unreadable.js";
import { AGENT_USE_SWITCH_LABEL } from "../../canon/agent-use.js";
import type { HarnessId } from "../../canon/harnesses/index.js";
import type { SessionPoolAssignedBy } from "../../config/sessions/types.js";
import type { HarnessSettingsFaultWords } from "../../gateway/harness-pool/settings-fault.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { type TurnOrigin, turnIsInside } from "../../sessions/message-origin.js";
import { isPersonsTypedEntry, type TurnEntryFacts, turnHasScheduledJobMark } from "../../sessions/turn-use-context.js";

const log = createSubsystemLogger("acp");

/** What the delivering door holds of the message that starts the turn, beside the turn's origin. */
export type HarnessTurnEntry = TurnEntryFacts;

/**
 * Pure. Whether a turn is a person's own message in the chat it runs in: the operator's origin, recorded and not
 * marked by any rule that refuses it, not passed on from another session, a job or a flow, descended from no scheduled
 * job, and a message a person typed rather than the runtime's own entry (a notice, a timer, a heartbeat). A harness's
 * turn reads this from the turn its door resolved (`agents/turn-origin.ts`) and the message it delivers.
 */
export function isPersonsOwnChatTurn(origin: TurnOrigin, entry: HarnessTurnEntry = {}): boolean {
  // An operator's own app's send is the operator's own (`chat.app-sender.test.ts`): an install's own apps are its
  // owner's and trusted like his own hand (Frank, 26 Nov 2026), so it counts as a person's own chat here too.
  return (
    turnIsInside(origin) &&
    origin.passedOn === false &&
    origin.sessionRefused !== true &&
    !turnHasScheduledJobMark(origin, entry) &&
    isPersonsTypedEntry(entry)
  );
}

/** Session/project scope passed to `readFacts` so pooled harnesses check the session's own pool. */
export type HarnessAgentUseFactsContext = {
  sessionKey?: string;
  starterSessionKey?: string;
  projectId?: string;
  sessionPoolId?: string;
  sessionPoolAssignedBy?: SessionPoolAssignedBy;
  /** The session's target harness when it differs from the agent row's default harness. */
  harness?: HarnessId;
  /** Paired computer name and sign-in home when starting an ordinary agent on a machine-signed-in harness. */
  machine?: string;
  signInHome?: string;
};

/** What the rule reads of a harness agent's account, given so a test can state it. */
export type HarnessAgentUseFacts =
  /** No harness agent, or a harness whose sign-in declares no switch. */
  | { kind: "untouched" }
  /**
   * One account on one computer (`accountWords`, its hook's name for it), in the agent's sign-in home there when it has
   * one; `allowed` false when not found.
   */
  | { kind: "fixed"; accountWords: string; computer: string; home?: string; allowed: boolean }
  /**
   * The session's own pool on Arc's endpoint: whether any account in it may be used by agents.
   * When `unreadable` is true, the pool or project pool setting could not be read and the check fails closed;
   * `settingsFault` when stored settings of a harness are what can't be read.
   */
  | {
      kind: "pooled";
      harness: string;
      anyAllowed: boolean;
      unreadable?: true;
      settingsFault?: HarnessSettingsFaultWords;
    };

export type HarnessAgentUseDeps = {
  readFacts: (agentId: string, context?: HarnessAgentUseFactsContext) => Promise<HarnessAgentUseFacts>;
};

const defaultDeps: HarnessAgentUseDeps = {
  readFacts: async (agentId, context) =>
    (await import("./agent-use-facts.runtime.js")).readHarnessAgentUseFacts(agentId, context),
};

/** The refusal for a harness agent on one account whose switch is off. */
export function fixedAccountAgentUseRefusal(params: {
  agent: string;
  accountWords: string;
  computer: string;
  home?: string;
  /** When true, use general words instead of computer and home-folder names. */
  redactLocations?: boolean;
}): string {
  const { agent, accountWords, computer, home, redactLocations } = params;
  if (redactLocations) {
    return `${agent} runs on the ${accountWords} on a paired computer, whose "${AGENT_USE_SWITCH_LABEL}" switch is off, so only a person's own chat with ${agent} can give it work. Ask the operator: they can switch it on in Accounts, on that account's row.`;
  }
  const where = home ? `${computer} (~/${home})` : computer;
  const switchAt = home
    ? `in Accounts, on that account's row, or on the Machines tab, on ${computer}'s ~/${home} row`
    : "in Accounts, on that account's row";
  return `${agent} runs on the ${accountWords} on ${where}, whose "${AGENT_USE_SWITCH_LABEL}" switch is off, so only a person's own chat with ${agent} can give it work. Ask the operator: they can switch it on ${switchAt}.`;
}

/** The refusal for a harness agent whose pool's accounts all have the switch off. */
export function pooledAccountsAgentUseRefusal(params: { agent: string; harness: string }): string {
  const { agent, harness } = params;
  return `${agent} runs on ${harness} accounts whose "${AGENT_USE_SWITCH_LABEL}" switches are all off, so only a person's own chat with ${agent} can give it work. Ask the operator: they can switch one on in Accounts, on that account's row.`;
}

/** The refusal for a pooled harness agent whose session pool or project pool setting could not be read. */
export function pooledAccountsUnreadableAgentUseRefusal(params: {
  agent: string;
  harness: string;
  settingsFault?: HarnessSettingsFaultWords;
}): string {
  const { agent, harness, settingsFault } = params;
  if (settingsFault) {
    return `${settingsFault.why}, so only a person's own chat with ${agent} can give it work until they can be read. ${settingsFault.fix}`;
  }
  return `Could not read the account pool or project pool setting for ${agent} (${harness}), so only a person's own chat with ${agent} can give it work until it is readable again. ${ACCOUNT_POOLS_REPAIR}`;
}

/**
 * The refusal for work given to the harness agent `agentId` (or the agent of `sessionKey`) in a turn of this origin,
 * or undefined when it may: always for a person's own chat, else when its account lets agents use it. Logged once
 * here, where it is refused.
 */
export async function harnessAgentUseRefusal(
  params: {
    agentId?: string;
    sessionKey?: string;
    starterSessionKey?: string;
    projectId?: string;
    sessionPoolId?: string;
    sessionPoolAssignedBy?: SessionPoolAssignedBy;
    harness?: HarnessId;
    machine?: string;
    signInHome?: string;
    redactLocations?: boolean;
    origin: TurnOrigin;
  } & HarnessTurnEntry,
  deps: HarnessAgentUseDeps = defaultDeps,
): Promise<string | undefined> {
  if (isPersonsOwnChatTurn(params.origin, params)) {
    return undefined;
  }
  const agentId = params.agentId?.trim() || (params.sessionKey ? resolveAgentIdFromSessionKey(params.sessionKey) : "");
  if (!agentId) {
    return undefined;
  }
  const factsContext: HarnessAgentUseFactsContext | undefined =
    params.sessionKey ||
    params.starterSessionKey ||
    params.projectId ||
    params.sessionPoolId ||
    params.harness ||
    params.machine ||
    params.signInHome
      ? {
          ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
          ...(params.starterSessionKey ? { starterSessionKey: params.starterSessionKey } : {}),
          ...(params.projectId ? { projectId: params.projectId } : {}),
          ...(params.sessionPoolId ? { sessionPoolId: params.sessionPoolId } : {}),
          ...(params.sessionPoolAssignedBy ? { sessionPoolAssignedBy: params.sessionPoolAssignedBy } : {}),
          ...(params.harness ? { harness: params.harness } : {}),
          ...(params.machine ? { machine: params.machine } : {}),
          ...(params.signInHome ? { signInHome: params.signInHome } : {}),
        }
      : undefined;
  let facts: HarnessAgentUseFacts;
  try {
    facts = factsContext ? await deps.readFacts(agentId, factsContext) : await deps.readFacts(agentId);
  } catch (error) {
    // Its row unread, nothing shows it is a harness agent: a fault never makes every agent one (`agent-reading.ts`).
    // A fault reading its account once the row is read is the facts' own to answer: off, for a fixed account.
    log.warn(`evt=harness-agent-use-unread agent=${agentId} error=${error instanceof Error ? error.name : "Error"}`);
    return undefined;
  }
  if (facts.kind === "untouched") {
    return undefined;
  }
  if (facts.kind === "fixed" ? facts.allowed : facts.anyAllowed) {
    return undefined;
  }
  log.info(
    `evt=harness-turn-refused reason=${facts.kind === "pooled" && facts.unreadable ? "agent-use-pool-unreadable" : "agent-use-off"} kind=${facts.kind} agent=${agentId}`,
  );
  if (facts.kind === "fixed") {
    return fixedAccountAgentUseRefusal({
      agent: agentId,
      accountWords: facts.accountWords,
      computer: facts.computer,
      ...(facts.home ? { home: facts.home } : {}),
      ...(params.redactLocations ? { redactLocations: true } : {}),
    });
  }
  return facts.unreadable
    ? pooledAccountsUnreadableAgentUseRefusal({
        agent: agentId,
        harness: facts.harness,
        ...(facts.settingsFault ? { settingsFault: facts.settingsFault } : {}),
      })
    : pooledAccountsAgentUseRefusal({ agent: agentId, harness: facts.harness });
}
