/**
 * One world for the seat-key tests: a real 1p.db file (the key store and `seat_keys` are real), one test clock, and the
 * seat keys wired as the gateway wires them (`startSeatKeys`). What stays fake is what lives outside 1p.db: a halt on
 * a session row, a deleted session, the harness a row runs, the session's project, and the vault, which here is a map
 * an older build's machine seat key can have left an item in.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";
import { createApiKey, mintApiKeyId } from "../gateway/api-keys-store.js";
import { setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { startSeatKeys } from "./boot.js";
import { setSeatKeyDepsForTests } from "./deps.js";
import { drainSeatKeyVaultRemovals } from "./end.js";
import { heldHarnessSessionKey, resetHarnessSessionKeysForTests } from "./harness-session-registry.js";
import { ensureHarnessSessionKey } from "./harness-session.js";
import { SessionStoreUnavailableError } from "./holder.js";
import { insertSeatKeyRow } from "./store.js";

export const MIN = 60_000;
export const START = Date.UTC(2026, 10, 12, 10, 0, 0);
export const PROJECT = "project-a";
/** A harness session the gateway runs, and the harness its row runs. */
export const HARNESS_SESSION = "agent:claude:acp:11111111-1111-4111-8111-111111111111";

export type SeatKeyWorld = {
  halts: Map<string, number>;
  /** Sessions whose row has been deleted. */
  deletedSessions: Set<string>;
  /** The harness a session's row runs (`acp.agent`), for a harness session's own seat. */
  acpAgents: Map<string, string>;
  projects: Map<string, string | undefined>;
  /** Vault items by id: only an older build's machine seat key has one. */
  vault: Map<string, { value: string }>;
  /** The session store cannot be read: every session read throws, as the strict reader's `unavailable` does. */
  sessionReadFails: boolean;
  scratch: string;
  stop: () => void;
};

let world: SeatKeyWorld | undefined;

export function seatKeyWorld(): SeatKeyWorld {
  if (!world) {
    throw new Error("no seat-key world: call setUpSeatKeyWorld in beforeEach");
  }
  return world;
}

export function sessionOf(name: string, agentId = "main"): string {
  return `agent:${agentId}:${name}`;
}

export async function setUpSeatKeyWorld(): Promise<SeatKeyWorld> {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "seat-keys-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  // One clock for everything, the key store's own expiry check included:
  // only Date is faked, so setImmediate and the write slot run as they do live.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  const w: SeatKeyWorld = {
    halts: new Map(),
    deletedSessions: new Set(),
    acpAgents: new Map([[HARNESS_SESSION, "claude"]]),
    sessionReadFails: false,
    projects: new Map(),
    vault: new Map(),
    scratch,
    stop: () => {},
  };
  world = w;
  setSeatKeyDepsForTests({
    now: () => Date.now(),
    session: (sessionKey) => {
      if (w.sessionReadFails) {
        throw new SessionStoreUnavailableError();
      }
      return {
        canonicalKey: sessionKey,
        exists: !w.deletedSessions.has(sessionKey),
        ...(w.halts.has(sessionKey) ? { haltedAt: w.halts.get(sessionKey) } : {}),
        ...(w.acpAgents.has(sessionKey) ? { acpAgent: w.acpAgents.get(sessionKey) } : {}),
      };
    },
    projectOf: (sessionKey) => (w.projects.has(sessionKey) ? w.projects.get(sessionKey) : PROJECT),
    removeSecret: async (seat) => {
      w.vault.delete(seat.vaultItemId);
    },
  });
  w.stop = startSeatKeys();
  return w;
}

export async function tearDownSeatKeyWorld(): Promise<void> {
  const w = world;
  world = undefined;
  await drainSeatKeyVaultRemovals();
  w?.stop();
  resetHarnessSessionKeysForTests();
  setSeatKeyDepsForTests(null);
  setPlayerOneDbPathForTests(null);
  vi.useRealTimers();
  if (w) {
    fs.rmSync(w.scratch, { recursive: true, force: true });
  }
}

/** Move the one clock on. */
export function advance(ms: number): void {
  vi.setSystemTime(Date.now() + ms);
}

/** A harness session's endpoint key, as the gateway makes it at the session's start: its token and its id. */
export async function harnessSessionKey(
  sessionKey = HARNESS_SESSION,
  harness = "claude",
): Promise<{ token: string; keyId: string }> {
  const access = await ensureHarnessSessionKey({
    sessionKey,
    harness,
    deps: { listenerPort: async () => 4321, inGateway: () => true },
  });
  const held = heldHarnessSessionKey(sessionKey);
  if (!access || !held) {
    throw new Error("no harness session key was made");
  }
  return { token: access.token, keyId: held.keyId }; // secret-scan-ok: a key minted in a temp database
}

/**
 * A machine seat key as an older build left it: a live `seat_keys` row on `machine:<name>` with its claim, its
 * completions key in the seat hash domain, and its secret in a vault item owned by the holder's agent. Nothing makes
 * one any more; this is the row an upgrade finds.
 */
export async function storeMachineSeatKey(
  params: { machine?: string; sessionKey?: string; agentId?: string } = {},
): Promise<{ token: string; keyId: string; vaultItemId: string }> {
  const keyId = mintApiKeyId();
  const now = Date.now();
  const expiresAt = now + 24 * 60 * MIN;
  const { token } = createApiKey({
    id: keyId,
    name: `Seat key: ${params.machine ?? "box"}, for ${params.sessionKey ?? sessionOf("lead")}`,
    scopes: ["completions"],
    expiresAt,
    hash: "seat",
  });
  const vaultItemId = `item-${keyId}`;
  seatKeyWorld().vault.set(vaultItemId, { value: token });
  await insertSeatKeyRow({
    keyId,
    claimId: `claim-${keyId}`,
    resource: `machine:${params.machine ?? "box"}`,
    sessionKey: params.sessionKey ?? sessionOf("lead"),
    agentId: params.agentId ?? "main",
    task: "build",
    projectId: PROJECT,
    vaultItemId,
    createdAt: now,
    expiresAt,
  });
  return { token, keyId, vaultItemId };
}

/** Let the fire-and-forget ends (a refused request) and the vault drain settle. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  await drainSeatKeyVaultRemovals();
}
