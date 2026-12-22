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
 */

import { harnessWaitOf } from "../../acp/harness-wait.js";
import { getAgentHarness } from "../../agents/agent-harness/store.js";
import { sessionRowPoolInput } from "../../agents/routing/session-pool-rule.js";
import { isHarnessId } from "../../canon/harnesses/index.js";
import type { SessionEntry, SessionPoolAssignedBy } from "../../config/sessions/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { readSessionProjectId } from "../../projects/pool-read.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { harnessOfSeat } from "../../seat-keys/harness-session-seat.js";
import { readSeatKeyRow } from "../../seat-keys/store.js";
import type { SeatKeyRow } from "../../seat-keys/types.js";
import { harnessAccountsOf } from "../../sessions/session-account.js";
import { readSessionTarget } from "../../sessions/session-target.js";
import { loadSessionEntry } from "../session-utils.lookup.js";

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
  /** Explicit or inherited account pool stamped on the session row (`SessionEntry.poolId`). */
  sessionPoolId?: string;
  sessionPoolAssignedBy?: SessionPoolAssignedBy;
  sessionPoolInheritedFromOperator?: true;
  /** See `SessionPoolChoiceInput.sessionPoolProofUnreadable`. */
  sessionPoolProofUnreadable?: true;
  /**
   * True when the session carries a runtime-recorded harness `sessionTarget` for an ordinary Arc agent
   * (no `agent_harness` row), so Rule 5 pool settlement stays on Default Pool rather than `harnessPool:<harness>`.
   */
  ordinaryAgentHarnessSession?: true;
  /** The session's row says it is waiting for an account to come back (`acp.waiting`, `acp/harness-wait.ts`). */
  waitingUntil?: number;
  /**
   * The account the session's row says its key is on, by lowercased provider (`harnessAccounts`, `session-pin.ts`):
   * what the pool falls back on when its in-memory sticky has none, after a restart or a key renewal.
   */
  accounts?: Record<string, string>;
  /**
   * The harness conversation each of those pins was made for, by lowercased provider, where it was made for one
   * (account placement part 5): the pool reads the row's account only for the same conversation.
   */
  accountConversations?: Record<string, string>;
};

export type HarnessCallerDeps = {
  seatOf: (keyId: string) => SeatKeyRow | undefined;
  entryOf: (sessionKey: string) => SessionEntry | undefined;
  projectOf?: (sessionKey: string) => string | undefined;
};

const defaultDeps: HarnessCallerDeps = {
  seatOf: readSeatKeyRow,
  entryOf: (sessionKey) => loadSessionEntry(sessionKey).entry,
  projectOf: readSessionProjectId,
};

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
    try {
      entry = deps.entryOf(seat.sessionKey);
    } catch (error) {
      // The seat names the harness too (`harness:<name>`), so a session row that cannot be read still leaves the key
      // held to its harness's list.
      log.warn(`evt=harness-caller-session-unread key=${keyId} error=${String(error)}`);
    }
    const targetState = entry ? readSessionTarget({ sessionKey: seat.sessionKey, entry }) : undefined;
    const boundHarnessTarget =
      targetState?.status === "valid" && targetState.target.kind === "harness" ? targetState.target : undefined;
    const harness = boundHarnessTarget?.harness || entry?.acp?.agent?.trim().toLowerCase() || seatHarness;
    const agentId = seat.agentId?.trim() || resolveAgentIdFromSessionKey(seat.sessionKey);
    const ordinaryAgentHarnessSession = (() => {
      if (!boundHarnessTarget) {
        return undefined;
      }
      const targetAgentId = boundHarnessTarget.agentId.trim();
      if (!targetAgentId || isHarnessId(targetAgentId)) {
        return undefined;
      }
      try {
        return getAgentHarness(targetAgentId) === undefined ? (true as const) : undefined;
      } catch {
        return undefined;
      }
    })();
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
    // Every model call of the harness pays from here, so it is a turn that may report an unproven pool.
    const rowPool = sessionRowPoolInput(entry, { sessionKey: seat.sessionKey });
    const sessionPoolInheritedFromOperator = rowPool.sessionPoolInheritedFromOperator;
    const sessionPoolProofUnreadable = rowPool.sessionPoolProofUnreadable;
    const waiting = harnessWaitOf(seat.sessionKey, entry?.acp);
    const pins = Object.entries(harnessAccountsOf(entry));
    const accounts = Object.fromEntries(pins.map(([provider, pin]) => [provider, pin.profileId]));
    const accountConversations = Object.fromEntries(
      pins.flatMap(([provider, pin]) => (pin.conversation ? [[provider, pin.conversation]] : [])),
    );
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
      ...(sessionPoolId ? { sessionPoolId } : {}),
      ...(sessionPoolAssignedBy ? { sessionPoolAssignedBy } : {}),
      ...(sessionPoolInheritedFromOperator ? { sessionPoolInheritedFromOperator: true as const } : {}),
      ...(sessionPoolProofUnreadable ? { sessionPoolProofUnreadable: true as const } : {}),
      ...(ordinaryAgentHarnessSession ? { ordinaryAgentHarnessSession } : {}),
      ...(waiting ? { waitingUntil: waiting.until } : {}),
      ...(Object.keys(accounts).length > 0 ? { accounts } : {}),
      ...(Object.keys(accountConversations).length > 0 ? { accountConversations } : {}),
    };
  } catch (error) {
    log.warn(`evt=harness-caller-unresolved key=${keyId} error=${String(error)}`);
    return undefined;
  }
}
