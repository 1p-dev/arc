/**
 * Who is calling the model endpoint, when the caller is a coding harness.
 *
 * Every request carries the key it was issued, and the key names its session: the endpoint
 * resolves it here, per request, to the session, the harness that session runs, its place
 * in the arc and its project (Frank, 2026-11-17: "the endpoint [should] tell which harness is
 * running ... that way we can route for those harnesses exactly"). Nothing the harness sends
 * is read, so nothing it sends can name another harness's routing; a request whose key is not
 * a harness session's seat key resolves to nothing and the endpoint serves it as it always did.
 *
 * Fails open: a read that cannot be made resolves to no harness, and the request is served by
 * the plain walk. A routing refinement never turns a request away.
 * The one exception is who pays: while the session's own row cannot be read, no account serves the request.
 */

import { harnessWaitOf } from "../../acp/harness-wait.js";
import { getAgentHarness } from "../../agents/agent-harness/store.js";
import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import { normalizeProviderId } from "../../agents/provider-id.js";
import { harnessTakesNamedAccount, isHarnessId } from "../../canon/harnesses/index.js";
import type { SessionEntry, SessionHarnessAccount, SessionPoolAssignedBy } from "../../config/sessions/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { readSessionProjectId } from "../../projects/pool-read.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { harnessOfSeat } from "../../seat-keys/harness-session-seat.js";
import { readSeatKeyRow } from "../../seat-keys/store.js";
import type { SeatKeyRow } from "../../seat-keys/types.js";
import { splitExplicitModelRef } from "../../sessions/model-overrides.js";
import {
  harnessAccountsOf,
  type PickedSessionAccount,
  pickedSessionAccountOf,
} from "../../sessions/session-account.js";
import { readSessionTarget } from "../../sessions/session-target.js";
import { readSessionRowForPool } from "./session-row.js";

const log = createSubsystemLogger("gateway/harness-pool");

export type HarnessCaller = {
  keyId: string;
  /** The session the key was issued to. */
  sessionKey: string;
  /**
   * The harness the key serves, as the `harness:<name>` routing scope names it: the harness its session runs
   * (`acp.agent`: `claude`, `codex`, ...), else the one its seat names.
   */
  harness?: string;
  /** The harness agent id that owns the session (from the seat row, else parsed from `sessionKey`). */
  agentId?: string;
  /** Where the session sits in the arc. */
  position?: { arcTeam?: string; role?: string; label?: string };
  projectId?: string;
  /** The session's row could not be read, so whether a pool is set on it is not known (`HarnessPoolScope`). */
  sessionRowUnreadable?: true;
  /** Explicit or inherited account pool stamped on the session row (`SessionEntry.poolId`). */
  sessionPoolId?: string;
  sessionPoolAssignedBy?: SessionPoolAssignedBy;
  sessionPoolInheritedFromOperator?: true;
  /**
   * True when the session carries a runtime-recorded harness `sessionTarget` for an ordinary Arc agent
   * (no `agent_harness` row), so Rule 5 pool settlement stays on Default Pool rather than `harnessPool:<harness>`.
   */
  ordinaryAgentHarnessSession?: true;
  /** The agent's own row could not be read, so which pool is its last resort is not known (`HarnessPoolScope`). */
  agentRowUnreadable?: true;
  /** The session's row says it is waiting for an account to come back (`acp.waiting`, `acp/harness-wait.ts`). */
  waitingUntil?: number;
  /**
   * The account the session's row says its key is on, by lowercased provider (`harnessAccounts`, `session-pin.ts`):
   * what the pool falls back on when its in-memory sticky has none, after a restart or a key renewal.
   */
  accounts?: Record<string, string>;
  /** The accounts the session fell over from before each of those, newest first, by lowercased provider. */
  accountsLeft?: Record<string, string[]>;
  /** The plans the session left for an account that bills per use, by lowercased provider. */
  plansLeft?: Record<string, NonNullable<SessionHarnessAccount["plans"]>>;
  /** The provider of the pin written last, lowercased: the one the row says served the session last. */
  lastServedProvider?: string;
  /**
   * The harness conversation each of those pins was made for, by lowercased provider, where it was made for one
   * (account placement part 5): the pool reads the row's account only for the same conversation.
   */
  accountConversations?: Record<string, string>;
  /** The account a person named for the chat (`/model <provider/model>@<account>`), read from its row per request. */
  picked?: PickedSessionAccount;
  /**
   * The chat's model when an account was named with it, on any harness and by a person or its agent's own list: the
   * chat's own model from then on, so nothing serves it the model it started on, or its routing profile's next one.
   */
  named?: { provider: string; id: string };
  /**
   * The chat's model when it is a person's own choice: picked for the chat, or the default the operator set on its
   * agent. A bare name has no provider.
   */
  personModel?: { provider?: string; id: string };
  /** The model the session is set to, as its row names it, without an account; none while it runs on its profile's. */
  setModel?: string;
};

export type HarnessCallerDeps = {
  seatOf: (keyId: string) => SeatKeyRow | undefined;
  entryOf: (sessionKey: string) => SessionEntry | undefined;
  projectOf?: (sessionKey: string) => string | undefined;
};

const defaultDeps: HarnessCallerDeps = {
  seatOf: readSeatKeyRow,
  entryOf: readSessionRowForPool,
  projectOf: readSessionProjectId,
};

/**
 * Whether a chat runs on a harness for an ordinary Arc agent (no `agent_harness` row), as its recorded target says. With
 * no pool of the chat's, its project's or its agent's, such a chat is on Default Pool (`poolHarness: "arc"`).
 *
 * Throws when the agent's row cannot be read: neither answer is known then, and each names another payer.
 */
export function isOrdinaryAgentHarnessSession(sessionKey: string, entry: SessionEntry | undefined): boolean {
  const state = entry ? readSessionTarget({ sessionKey, entry }) : undefined;
  if (state?.status !== "valid" || state.target.kind !== "harness") {
    return false;
  }
  const targetAgentId = state.target.agentId.trim();
  if (!targetAgentId || isHarnessId(targetAgentId)) {
    return false;
  }
  return getAgentHarness(targetAgentId) === undefined;
}

/** `isOrdinaryAgentHarnessSession` for a reader that must not throw: the answer, or that it is not known. */
export function readOrdinaryAgentHarnessSession(
  sessionKey: string,
  entry: SessionEntry | undefined,
): Pick<HarnessCaller, "ordinaryAgentHarnessSession" | "agentRowUnreadable"> {
  try {
    return isOrdinaryAgentHarnessSession(sessionKey, entry) ? { ordinaryAgentHarnessSession: true } : {};
  } catch (error) {
    log.warn(`evt=harness-agent-row-unread session=${sessionKey} error=${String(error)}`);
    return { agentRowUnreadable: true };
  }
}

/** Whether a person chose the model a session is set to: for the chat itself, or as its agent's default. */
function personChoseModel(entry: SessionEntry | undefined, model: string, agentId: string | undefined): boolean {
  if (entry?.acp?.modelPinned) {
    // The chat's pin says who chose it, and only when it is this model's.
    const pinned = splitTrailingAuthProfile(entry.modelOverride ?? "").model.trim();
    return pinned !== "" && (model === pinned || model.endsWith(`/${pinned}`)) && entry.modelInitiatedBy === undefined;
  }
  try {
    const row = agentId ? getAgentHarness(agentId) : undefined;
    return row?.modelSetBy === "operator" && splitTrailingAuthProfile(row.model ?? "").model.trim() === model;
  } catch {
    return false;
  }
}

export function resolveHarnessCaller(
  keyId: string | undefined,
  deps: HarnessCallerDeps = defaultDeps,
): HarnessCaller | undefined {
  if (!keyId) {
    return undefined;
  }
  try {
    const seat = deps.seatOf(keyId);
    // A seat that ended names no session any more. Only a harness session's key names a harness caller: a machine
    // seat's key an older build made is refused at the gate, and names nobody here either.
    const seatHarness = seat ? harnessOfSeat(seat)?.trim().toLowerCase() : undefined;
    if (!seat || seat.endedAt !== undefined || !seatHarness) {
      return undefined;
    }
    let entry: SessionEntry | undefined;
    let sessionRowUnreadable = false;
    try {
      entry = deps.entryOf(seat.sessionKey);
    } catch (error) {
      // The seat names the harness too (`harness:<name>`), so a session row that cannot be read still leaves the key
      // held to its harness. No account serves it meanwhile: the row may name the pool that pays.
      sessionRowUnreadable = true;
      log.warn(`evt=harness-caller-session-unread key=${keyId} error=${String(error)}`);
    }
    const targetState = entry ? readSessionTarget({ sessionKey: seat.sessionKey, entry }) : undefined;
    const boundHarnessTarget =
      targetState?.status === "valid" && targetState.target.kind === "harness" ? targetState.target : undefined;
    const harness = boundHarnessTarget?.harness || entry?.acp?.agent?.trim().toLowerCase() || seatHarness;
    const agentId = seat.agentId?.trim() || resolveAgentIdFromSessionKey(seat.sessionKey);
    const ordinaryAgent = readOrdinaryAgentHarnessSession(seat.sessionKey, entry);
    const liveProjectId = (() => {
      try {
        return deps.projectOf?.(seat.sessionKey)?.trim() || undefined;
      } catch {
        return undefined;
      }
    })();
    const projectId = liveProjectId || seat.projectId?.trim() || undefined;
    const sessionPoolId = entry?.poolId?.trim() || undefined;
    const sessionPoolAssignedBy = sessionPoolId ? entry?.poolAssignedBy : undefined;
    const sessionPoolInheritedFromOperator =
      sessionPoolId && entry?.poolInheritedFromOperator === true ? true : undefined;
    const waiting = harnessWaitOf(seat.sessionKey, entry?.acp);
    const pins = Object.entries(harnessAccountsOf(entry));
    const lastServedProvider = pins.reduce<(typeof pins)[number] | undefined>(
      (latest, pin) => (!latest || pin[1].at > latest[1].at ? pin : latest),
      undefined,
    )?.[0];
    const accounts = Object.fromEntries(pins.map(([provider, pin]) => [provider, pin.profileId]));
    const accountsLeft = Object.fromEntries(
      pins.flatMap(([provider, pin]) => (pin.left ? [[provider, pin.left]] : [])),
    );
    const plansLeft = Object.fromEntries(pins.flatMap(([provider, pin]) => (pin.plans ? [[provider, pin.plans]] : [])));
    const accountConversations = Object.fromEntries(
      pins.flatMap(([provider, pin]) => (pin.conversation ? [[provider, pin.conversation]] : [])),
    );
    const set = splitTrailingAuthProfile(entry?.acp?.runtimeOptions?.model ?? "");
    const own = splitExplicitModelRef(set.model);
    const pick = pickedSessionAccountOf(entry);
    // A model set since on another provider ends the pick. A bare model name, or none, says nothing of the provider, so
    // the pick stands: the account that pays never changes on a guess.
    const picks = pick && (!own || normalizeProviderId(own.provider) === normalizeProviderId(pick.provider));
    const picked = picks && harnessTakesNamedAccount(harness) ? pick : undefined;
    const bare = set.model.trim();
    const named = own
      ? picks || set.profile
        ? { provider: own.provider, id: own.model }
        : undefined
      : picks && bare
        ? { provider: pick.provider, id: bare }
        : undefined;
    const personModel =
      bare && personChoseModel(entry, bare, agentId)
        ? own
          ? { provider: own.provider, id: own.model }
          : { id: bare }
        : undefined;
    const position = {
      ...(entry?.arcTeam ? { arcTeam: entry.arcTeam } : {}),
      ...(entry?.role ? { role: entry.role } : {}),
      ...(entry?.label ? { label: entry.label } : {}),
    };
    return {
      keyId,
      sessionKey: seat.sessionKey,
      ...(harness ? { harness } : {}),
      ...(agentId ? { agentId } : {}),
      ...(Object.keys(position).length > 0 ? { position } : {}),
      ...(projectId ? { projectId } : {}),
      ...(sessionRowUnreadable ? { sessionRowUnreadable: true as const } : {}),
      ...(sessionPoolId ? { sessionPoolId } : {}),
      ...(sessionPoolAssignedBy ? { sessionPoolAssignedBy } : {}),
      ...(sessionPoolInheritedFromOperator ? { sessionPoolInheritedFromOperator: true as const } : {}),
      ...ordinaryAgent,
      ...(waiting ? { waitingUntil: waiting.until } : {}),
      ...(lastServedProvider ? { lastServedProvider } : {}),
      ...(Object.keys(accounts).length > 0 ? { accounts } : {}),
      ...(Object.keys(accountsLeft).length > 0 ? { accountsLeft } : {}),
      ...(Object.keys(plansLeft).length > 0 ? { plansLeft } : {}),
      ...(Object.keys(accountConversations).length > 0 ? { accountConversations } : {}),
      ...(picked ? { picked } : {}),
      ...(named ? { named } : {}),
      ...(personModel ? { personModel } : {}),
      ...(bare ? { setModel: bare } : {}),
    };
  } catch (error) {
    log.warn(`evt=harness-caller-unresolved key=${keyId} error=${String(error)}`);
    return undefined;
  }
}
