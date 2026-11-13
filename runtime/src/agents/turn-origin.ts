import { readJobOriginForSession } from "../jobs/store/job-origin.js";
import { type InputProvenance, readHttpApiSourceChannel } from "../sessions/input-provenance.js";
import { type MessageOrigin, resolveTurnOrigin, type TurnOrigin } from "../sessions/message-origin.js";
import { isSubagentSessionKey } from "../sessions/session-key-utils.js";
import { readSessionOrigin } from "../sessions/session-origin.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { isDeliverableMessageChannel, normalizeMessageChannel } from "../utils/message-channel.js";

/**
 * A turn's origin (`sessions/message-origin.ts`), read once when its run
 * starts and held for the run, so every rule that asks where the turn came
 * from (inside or outside, the operator's devices) reads one answer, and
 * every message the turn sends another session carries it.
 */

/** What a run knows that its turn's origin is read from. */
export type TurnOriginRun = {
  sessionKey?: string;
  inputProvenance?: InputProvenance;
  inputSystemEntry?: unknown;
  inputSystemEntries?: readonly unknown[];
  /** The stamp a door with no provenance gives its message (a webhook's). */
  messageOrigin?: MessageOrigin;
  trigger?: string;
  senderIsOwner?: boolean;
  ownerAuthoritySource?: string;
  telephonyTurn?: boolean;
  messageChannel?: string;
  messageProvider?: string;
};

/** The channel is an external messaging channel: not the dashboard and not internal. */
function isExternalMessagingChannel(channel: string | undefined): boolean {
  const normalized = channel ? normalizeMessageChannel(channel) : undefined;
  return Boolean(normalized && isDeliverableMessageChannel(normalized));
}

/** A turn's origin, and the origin of the message that starts it when that message has its own. */
export type ReadTurnOrigin = TurnOrigin & { messageOrigin?: MessageOrigin };

/** Reads the session's row and its job, then decides. A store that will not read leaves the turn outside. */
export function readTurnOrigin(run: TurnOriginRun): ReadTurnOrigin {
  const sessionKey = run.sessionKey?.trim();
  let sessionOrigin: MessageOrigin | undefined;
  let jobOrigin: MessageOrigin | undefined;
  let unreadable = false;
  if (sessionKey) {
    try {
      sessionOrigin = readSessionOrigin(sessionKey);
      jobOrigin = isSubagentSessionKey(sessionKey) ? readJobOriginForSession(sessionKey) : undefined;
    } catch {
      unreadable = true;
    }
  }
  const provenance = run.inputProvenance;
  const fromAnotherSession = provenance?.kind === "inter_session";
  const systemEntry =
    provenance?.kind === "internal_system" ||
    (!provenance && (run.inputSystemEntry !== undefined || (run.inputSystemEntries?.length ?? 0) > 0));
  const entry = {
    provenanceKind: provenance?.kind,
    httpApi: Boolean(readHttpApiSourceChannel(provenance)),
    trigger: run.trigger,
    senderIsOwner: run.senderIsOwner,
    ownerAuthoritySource: run.ownerAuthoritySource,
    telephonyTurn: run.telephonyTurn,
    externalChannel: isExternalMessagingChannel(run.messageChannel ?? run.messageProvider),
  };
  const stamped = provenance?.origin ?? run.messageOrigin;
  const turn = resolveTurnOrigin({
    sessionOrigin,
    jobOrigin,
    unreadable,
    messageOrigin: stamped,
    fromAnotherSession,
    systemEntry,
    entry,
  });
  // The message's own origin: its stamp, else, for a message entering here,
  // what its door says. A message from another session without one has none.
  const messageOrigin =
    stamped ??
    (fromAnotherSession
      ? undefined
      : resolveTurnOrigin({ messageOrigin: undefined, fromAnotherSession, systemEntry, entry }).origin);
  return { ...turn, ...(messageOrigin ? { messageOrigin } : {}) };
}

type HeldTurnOrigin = { origin: TurnOrigin; holds: number };

const heldTurnOrigins = resolveGlobalSingleton(Symbol.for("player-one.turnOrigins"), () => ({
  byRunId: new Map<string, HeldTurnOrigin>(),
})).byRunId;

/**
 * Holds a run's turn origin for as long as the run lasts; the returned
 * function lets it go. Set once: a run already holding one keeps it, so
 * nothing later in the run, a retry under the same run id included, can
 * change where the turn came from.
 */
export function holdRunTurnOrigin(runId: string | undefined, origin: TurnOrigin): () => void {
  const id = runId?.trim();
  if (!id) {
    return () => {};
  }
  const held = heldTurnOrigins.get(id);
  if (held) {
    held.holds += 1;
  } else {
    heldTurnOrigins.set(id, { origin: { ...origin }, holds: 1 });
  }
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    const current = heldTurnOrigins.get(id);
    if (!current) {
      return;
    }
    current.holds -= 1;
    if (current.holds <= 0) {
      heldTurnOrigins.delete(id);
    }
  };
}

/**
 * The origin of the turn a run is executing. A run this process does not hold
 * (an unknown id, a tool built without its run) is an unstamped turn: outside.
 */
export function readRunTurnOrigin(runId: string | undefined): TurnOrigin {
  const id = runId?.trim();
  const held = id ? heldTurnOrigins.get(id) : undefined;
  return held ? { ...held.origin } : { passedOn: true };
}

export function resetRunTurnOriginsForTest(): void {
  heldTurnOrigins.clear();
}
