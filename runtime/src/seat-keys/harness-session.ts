/**
 * Making and ending a harness session's endpoint key (`harness-session-seat.ts` says what it is).
 *
 * The session manager asks for one before every start of a routed session's runtime and before each of its turns
 * (`acp/control-plane/harness-endpoint.ts`): the session's live key is given again, so the whole session runs on one
 * key and the endpoint's sticky account (`gateway/harness-pool/sticky.ts`) holds for all of it. A new one is made only
 * when the session has none, or the one it had stopped standing or is near its backstop. The manager ends it when the
 * session ends for good: closed, let go when idle, a one-shot turn done. A halt ends it through the halt's own end of
 * the session's seat keys (`end.ts`), a restart through the boot sweep. Every key a session has had stays on record
 * under its claim id, which is how a session that started routed is known to stay routed (`harnessSessionWasRouted`).
 *
 * Where the token goes: the registry (memory) and the environment of the session's harness processes, through the
 * plugin SDK. The base URL is the seat listener's (`gateway/seat-listener.ts`), plain http on 127.0.0.1, which serves
 * the model endpoint's paths and seat keys only, whatever the gateway's own bind and TLS. Only the gateway process makes
 * one: the per-request check that lets a seat key in is wired there alone (`boot.ts`), so a key made anywhere else
 * would be refused on every call. Never throws: a key that cannot be made is no key.
 */

import { createApiKey, mintApiKeyId, resolveLiveApiKeyById } from "../gateway/api-keys-store.js";
import { PROTOCOL_PROXY_ENDPOINTS } from "../gateway/protocol-proxy-endpoints.js";
import { ensureSeatListener, SEAT_LISTENER_HOST } from "../gateway/seat-listener.js";
import { isGatewayProcess } from "../infra/gateway-process-context.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { seatKeyDeps } from "./deps.js";
import { endSeatKey } from "./end.js";
import {
  type HarnessEndpointModels,
  type HarnessSessionEndpointAccess,
  type HeldHarnessSessionKey,
  heldHarnessSessionKey,
  holdHarnessSessionKey,
  holdsHarnessSessionKey,
  releaseHeldHarnessSessionKey,
  takeHeldHarnessSessionKey,
} from "./harness-session-registry.js";
import {
  harnessSessionClaimId,
  harnessSessionKeyDueForRenewal,
  harnessSessionSeatRowFor,
} from "./harness-session-seat.js";
import { readSeatKeyStanding } from "./standing.js";
import { hasSeatKeyRowForClaim, insertSeatKeyRow, readLiveSeatKeyForClaim, readSeatKeyRow } from "./store.js";
import type { SeatKeyEndReason } from "./types.js";

const log = createSubsystemLogger("seat-keys");

export type HarnessSessionKeyDeps = {
  /** The seat listener's port, opening it on first use. */
  listenerPort: () => Promise<number>;
  /** This is the gateway process, where the seat-key check is wired. */
  inGateway: () => boolean;
};

const defaultDeps: HarnessSessionKeyDeps = { listenerPort: ensureSeatListener, inGateway: isGatewayProcess };

/** One making at a time per session, so two starts at once cannot make it two keys. */
const making = new Map<string, Promise<HarnessSessionEndpointAccess | undefined>>();

function endpointsAt(origin: string): HarnessSessionEndpointAccess["endpoints"] {
  return Object.fromEntries(PROTOCOL_PROXY_ENDPOINTS.map((endpoint) => [endpoint.id, `${origin}${endpoint.basePath}`]));
}

/** Why the key the session holds cannot be given again, or undefined when it can. */
function whyNotReusable(held: HeldHarnessSessionKey, harness: string, now: number): SeatKeyEndReason | undefined {
  if (!held.access || held.harness !== harness) {
    return "failed";
  }
  const seat = readSeatKeyRow(held.keyId);
  if (!seat) {
    return "failed";
  }
  if (seat.endedAt !== undefined) {
    return seat.endReason ?? "seat-gone";
  }
  const standing = readSeatKeyStanding(seat, now);
  if (!standing.stands) {
    return standing.reason;
  }
  if (!resolveLiveApiKeyById(held.keyId, now)) {
    return "revoked";
  }
  return harnessSessionKeyDueForRenewal(seat, now) ? "lapsed" : undefined;
}

async function makeKey(params: {
  sessionKey: string;
  harness: string;
  models?: HarnessEndpointModels;
  now: number;
  deps: HarnessSessionKeyDeps;
}): Promise<HarnessSessionEndpointAccess | undefined> {
  const { sessionKey, harness, now } = params;
  // The listener first: with none to serve it, a key would only be a row to clean up.
  const port = await params.deps.listenerPort();
  const seatDeps = seatKeyDeps();
  const session = seatDeps.session(sessionKey);
  const projectId = seatDeps.projectOf(session.canonicalKey);
  // A live row on the session's claim that this gateway does not hold is one an earlier gateway left (the boot sweep
  // ends it too, and may not have reached it yet): its token is gone, and it would stand in the new key's way.
  const stale = readLiveSeatKeyForClaim(harnessSessionClaimId(session.canonicalKey));
  if (stale && !holdsHarnessSessionKey(stale.keyId)) {
    await endSeatKey(stale.keyId, "seat-gone", now);
  }
  const keyId = mintApiKeyId();
  // Held before its row exists, so a sweep that reads the row in between does not take it for a lost one.
  holdHarnessSessionKey({ keyId, sessionKey, harness });
  const row = harnessSessionSeatRowFor({
    keyId,
    sessionKey: session.canonicalKey,
    harness,
    agentId: resolveAgentIdFromSessionKey(session.canonicalKey),
    ...(session.arcTeam ? { arcTeam: session.arcTeam } : {}),
    ...(projectId ? { projectId } : {}),
    now,
  });
  try {
    await insertSeatKeyRow(row);
  } catch (error) {
    releaseHeldHarnessSessionKey(sessionKey, keyId);
    log.warn(`evt=harness-session-key-make-failed session=${sessionKey} harness=${harness} error=${String(error)}`);
    return undefined;
  }
  try {
    const { token } = createApiKey({
      id: keyId,
      name: `Harness key: ${harness}, for ${session.canonicalKey}`,
      scopes: ["completions"],
      expiresAt: row.expiresAt,
      hash: "seat",
    });
    // A session halted or deleted while the key was being made is refused on the key's first use: refuse it now.
    const standing = readSeatKeyStanding(row, seatDeps.now());
    if (!standing.stands) {
      releaseHeldHarnessSessionKey(sessionKey, keyId);
      await endSeatKey(keyId, standing.reason);
      return undefined;
    }
    const access: HarnessSessionEndpointAccess = {
      token,
      endpoints: endpointsAt(`http://${SEAT_LISTENER_HOST}:${port}`),
      ...(params.models ? { models: params.models } : {}),
    };
    holdHarnessSessionKey({ keyId, sessionKey, harness, access });
    log.info(`evt=harness-session-key-made key=${keyId} session=${sessionKey} harness=${harness}`);
    return access;
  } catch (error) {
    releaseHeldHarnessSessionKey(sessionKey, keyId);
    log.warn(`evt=harness-session-key-make-failed session=${sessionKey} harness=${harness} error=${String(error)}`);
    await endSeatKey(keyId, "failed").catch(() => false);
    return undefined;
  }
}

async function ensureOnce(params: {
  sessionKey: string;
  harness: string;
  models?: HarnessEndpointModels;
  now: number;
  deps: HarnessSessionKeyDeps;
}): Promise<HarnessSessionEndpointAccess | undefined> {
  if (!params.deps.inGateway()) {
    return undefined;
  }
  const held = heldHarnessSessionKey(params.sessionKey);
  if (held) {
    const why = whyNotReusable(held, params.harness, params.now);
    if (!why && held.access) {
      // The same key; the models as the endpoint serves them now.
      if (params.models) {
        const access = { ...held.access, models: params.models };
        holdHarnessSessionKey({ ...held, access });
        return access;
      }
      return held.access;
    }
    releaseHeldHarnessSessionKey(params.sessionKey, held.keyId);
    await endSeatKey(held.keyId, why ?? "failed", params.now);
  }
  return await makeKey(params);
}

/**
 * The session's endpoint key: the one it holds while that still stands, else a new one. Undefined when none can be
 * made.
 */
export async function ensureHarnessSessionKey(params: {
  sessionKey: string;
  harness: string;
  /** The models the harness may name, as the endpoint serves them now (`served-models.ts`). */
  models?: HarnessEndpointModels;
  now?: number;
  deps?: HarnessSessionKeyDeps;
}): Promise<HarnessSessionEndpointAccess | undefined> {
  const slot = params.sessionKey.trim().toLowerCase();
  const inFlight = making.get(slot);
  if (inFlight) {
    return await inFlight;
  }
  const run = ensureOnce({
    sessionKey: params.sessionKey,
    harness: params.harness.trim().toLowerCase(),
    ...(params.models ? { models: params.models } : {}),
    now: params.now ?? Date.now(),
    deps: params.deps ?? defaultDeps,
  })
    .catch((error: unknown) => {
      log.warn(`evt=harness-session-key-make-failed session=${params.sessionKey} error=${String(error)}`);
      return undefined;
    })
    .finally(() => {
      making.delete(slot);
    });
  making.set(slot, run);
  return await run;
}

/**
 * End a key already taken out of the registry (`takeHeldHarnessSessionKey`): its token stops resolving at once. Never
 * throws: a key that could not be ended is refused anyway, since the registry no longer holds it.
 */
export async function endTakenHarnessSessionKey(held: HeldHarnessSessionKey, reason: SeatKeyEndReason): Promise<void> {
  try {
    await endSeatKey(held.keyId, reason);
  } catch (error) {
    log.warn(`evt=harness-session-key-end-failed key=${held.keyId} session=${held.sessionKey} error=${String(error)}`);
  }
}

/** End the session's endpoint key for good, if it holds one. Never throws. */
export async function endHarnessSessionKey(sessionKey: string, reason: SeatKeyEndReason): Promise<void> {
  const held = takeHeldHarnessSessionKey(sessionKey);
  if (held) {
    await endTakenHarnessSessionKey(held, reason);
  }
}

/** Whether the session has ever had an endpoint key: one that started routed stays routed for its life. */
export function harnessSessionWasRouted(sessionKey: string): boolean {
  return hasSeatKeyRowForClaim(harnessSessionClaimId(seatKeyDeps().session(sessionKey).canonicalKey));
}
