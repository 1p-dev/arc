/**
 * What an agent's turn is told about the operator, read from their card: the
 * name, the notes for agents, the time zone and the language their voice notes
 * are transcribed in.
 *
 * LIGHT ON PURPOSE. The prompt and the per-turn time line are built on every
 * turn by modules far from the contacts store, so this module imports no
 * store: the contacts registration hands it a reader at boot
 * (`registerOperatorCardFacts`, in `contactsGateway.ts`). A process that
 * never registered one (a CLI, a unit test) reads no facts at all, and never
 * opens a database to find that out.
 */

import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export type OperatorActiveModeFact = {
  /** Active notification mode name (e.g. "Current", "Work", "Sleep"). */
  name: string;
  /** Plain label of who set the active mode (e.g. "You", "Mai", "Existing routing"). */
  setBy?: string;
  /** Optional ISO-8601 end time when the active mode expires. */
  endsAt?: string;
};

export type OperatorCardFacts = {
  /** The operator's name, or undefined while the card has the placeholder. */
  name?: string;
  /** The notes for agents, or undefined when there are none. */
  agentNotes?: string;
  /** The card's canonical IANA time zone, or undefined. */
  timezone?: string;
  /** The language the operator speaks with their agents (ISO 639-1), or undefined. */
  language?: string;
  /** Active notification mode (A7, N-09), `null` when read with none in force, or `undefined` when not read. */
  activeMode?: OperatorActiveModeFact | null;
};

type OperatorCardFactsState = { reader?: () => OperatorCardFacts | undefined };

const state = resolveGlobalSingleton<OperatorCardFactsState>(Symbol.for("player-one.operatorCardFacts"), () => ({}));

/**
 * How the card is read. Registered at boot by the contacts registration; a
 * later registration replaces the earlier one (idempotent across the
 * loader's passes).
 */
export function registerOperatorCardFacts(reader: () => OperatorCardFacts | undefined): void {
  state.reader = reader;
}

/** The card's facts, or undefined when nothing is registered or the read failed. */
export function readOperatorCardFacts(): OperatorCardFacts | undefined {
  try {
    return state.reader?.();
  } catch {
    // Fail open: a store that cannot be read this turn must not take the turn
    // down with it; the turn goes without the operator's facts.
    return undefined;
  }
}

/** Tests only: forget the registered reader. */
export function resetOperatorCardFactsForTests(): void {
  state.reader = undefined;
}

export type OperatorChannelDirectChat = {
  channel: string;
  accountId?: string;
  peerId: string;
};

type OperatorChannelTargetCheckState = {
  check?: (chat: OperatorChannelDirectChat) => boolean;
};

const channelTargetCheckState = resolveGlobalSingleton<OperatorChannelTargetCheckState>(
  Symbol.for("player-one.operatorChannelTargetCheck"),
  () => ({}),
);

/**
 * Whether an external direct chat targets a verified operator channel row
 * (`isConfiguredOperatorChannelTarget`). Registered at boot by
 * `channels/operator/setup.ts`; fails closed when unregistered or on throw.
 */
export function registerOperatorChannelTargetCheck(check: (chat: OperatorChannelDirectChat) => boolean): void {
  channelTargetCheckState.check = check;
}

/** True only when a registered check positively matches this direct chat; fails closed otherwise. */
export function isOperatorChannelDirectChat(chat: OperatorChannelDirectChat): boolean {
  try {
    return channelTargetCheckState.check?.(chat) === true;
  } catch {
    return false;
  }
}

/** Tests only: forget the registered operator channel target check. */
export function resetOperatorChannelTargetCheckForTests(): void {
  channelTargetCheckState.check = undefined;
}
