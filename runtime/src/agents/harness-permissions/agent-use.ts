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

import { AGENT_USE_SWITCH_LABEL } from "../../canon/agent-use.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { type TurnOrigin, turnIsInside } from "../../sessions/message-origin.js";

const log = createSubsystemLogger("acp");

/** What the delivering door holds of the message that starts the turn, beside the turn's origin. */
export type HarnessTurnEntry = {
  inputProvenance?: Pick<InputProvenance, "kind" | "scheduledJobs">;
  /** The runtime's own entries the turn delivers (a notice, a timer's callback), when it is one. */
  systemEntries?: readonly unknown[];
  /**
   * The entries only resume, after a restart, a turn the session's row records as a person's own chat
   * (`SessionAcpMeta.ownChatTurn`): the resume keeps that turn's verdict.
   */
  resumesOwnChatTurn?: true;
};

/** The kinds of input a person's own message never is: another session's, the runtime's own, another instance's. */
const NOT_A_PERSONS_MESSAGE = new Set<string>(["inter_session", "internal_system", "remote_peer"]);

/**
 * Pure. Whether a turn is a person's own message in the chat it runs in: the operator's origin, recorded and not
 * marked by any rule that refuses it, not passed on from another session, a job or a flow, descended from no scheduled
 * job, and a message a person typed rather than the runtime's own entry (a notice, a timer, a heartbeat). A harness's
 * turn reads this from the turn its door resolved (`agents/turn-origin.ts`) and the message it delivers.
 */
export function isPersonsOwnChatTurn(origin: TurnOrigin, entry: HarnessTurnEntry = {}): boolean {
  const provenance = entry.inputProvenance;
  // An operator's own app's send is the operator's own (`chat.app-sender.test.ts`): an install's own apps are its
  // owner's and trusted like his own hand (Frank, 26 Nov 2026), so it counts as a person's own chat here too.
  const typed =
    entry.resumesOwnChatTurn === true ||
    ((entry.systemEntries?.length ?? 0) === 0 && !(provenance?.kind && NOT_A_PERSONS_MESSAGE.has(provenance.kind)));
  return (
    turnIsInside(origin) &&
    origin.passedOn === false &&
    origin.sessionRefused !== true &&
    (origin.scheduledJobs?.length ?? 0) === 0 &&
    (origin.receivedScheduledJobs?.length ?? 0) === 0 &&
    typed &&
    (provenance?.scheduledJobs?.length ?? 0) === 0
  );
}

/** What the rule reads of a harness agent's account, given so a test can state it. */
export type HarnessAgentUseFacts =
  /** No harness agent, or a harness whose sign-in declares no switch. */
  | { kind: "untouched" }
  /** One account on one computer (`accountWords`, its hook's name for it); `allowed` false when not found. */
  | { kind: "fixed"; accountWords: string; computer: string; allowed: boolean }
  /** Its harness's pool on Arc's endpoint: whether any account in it may be used by agents. */
  | { kind: "pooled"; harness: string; anyAllowed: boolean };

export type HarnessAgentUseDeps = { readFacts: (agentId: string) => Promise<HarnessAgentUseFacts> };

const defaultDeps: HarnessAgentUseDeps = {
  readFacts: async (agentId) => (await import("./agent-use-facts.runtime.js")).readHarnessAgentUseFacts(agentId),
};

/** The refusal for a harness agent on one account whose switch is off. */
export function fixedAccountAgentUseRefusal(params: { agent: string; accountWords: string; computer: string }): string {
  const { agent, accountWords, computer } = params;
  return `${agent} runs on the ${accountWords} on ${computer}, whose "${AGENT_USE_SWITCH_LABEL}" switch is off, so only a person's own chat with ${agent} can give it work. Ask the operator: they can switch it on in Accounts, on that account's row.`;
}

/** The refusal for a harness agent whose pool's accounts all have the switch off. */
export function pooledAccountsAgentUseRefusal(params: { agent: string; harness: string }): string {
  const { agent, harness } = params;
  return `${agent} runs on ${harness} accounts whose "${AGENT_USE_SWITCH_LABEL}" switches are all off, so only a person's own chat with ${agent} can give it work. Ask the operator: they can switch one on in Accounts, on that account's row.`;
}

/**
 * The refusal for work given to the harness agent `agentId` (or the agent of `sessionKey`) in a turn of this origin,
 * or undefined when it may: always for a person's own chat, else when its account lets agents use it. Logged once
 * here, where it is refused.
 */
export async function harnessAgentUseRefusal(
  params: { agentId?: string; sessionKey?: string; origin: TurnOrigin } & HarnessTurnEntry,
  deps: HarnessAgentUseDeps = defaultDeps,
): Promise<string | undefined> {
  if (isPersonsOwnChatTurn(params.origin, params)) {
    return undefined;
  }
  const agentId = params.agentId?.trim() || (params.sessionKey ? resolveAgentIdFromSessionKey(params.sessionKey) : "");
  if (!agentId) {
    return undefined;
  }
  let facts: HarnessAgentUseFacts;
  try {
    facts = await deps.readFacts(agentId);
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
  log.info(`evt=harness-turn-refused reason=agent-use-off kind=${facts.kind} agent=${agentId}`);
  return facts.kind === "fixed"
    ? fixedAccountAgentUseRefusal({ agent: agentId, accountWords: facts.accountWords, computer: facts.computer })
    : pooledAccountsAgentUseRefusal({ agent: agentId, harness: facts.harness });
}
