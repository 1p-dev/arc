/**
 * One world for the seat-key tests: a real 1p.db file (the key store, the lock
 * pool and `seat_keys` are all real), the lock service on a test clock, and the
 * seat keys wired as the gateway wires them (`startSeatKeys`). What stays fake
 * is what lives outside 1p.db: the config's switch, a halt on a session row,
 * an agent's principal, and the vault, which here is a map that records what
 * it was handed, so a test can say where the secret went and where it did not.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";
import type { PlayerOneConfig } from "../config/types.player-one.js";
import { setLockServiceDepsForTests } from "../locks/service-state.js";
import { claimLock } from "../locks/service.js";
import { startLockService, stopLockService } from "../locks/sweeper.js";
import type { LockHolder } from "../locks/types.js";
import { readLockClaim } from "../locks/validate.js";
import { setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { startSeatKeys } from "./boot.js";
import type { SeatAgentStatus } from "./decide.js";
import { setSeatKeyDepsForTests, type SeatKeySecret } from "./deps.js";
import { drainSeatKeyVaultRemovals } from "./end.js";
import { SessionStoreUnavailableError } from "./holder.js";
import { makeSeatKey, type SeatKeyMade, type SeatKeyResult } from "./service.js";

export const MIN = 60_000;
export const START = Date.UTC(2026, 10, 12, 10, 0, 0);
export const PUBLIC_URL = "https://one.example.test";
export const PROJECT = "project-a";
/** The vault write's deadline here: short, so a hung write is given up within a test. */
export const VAULT_WRITE_MS = 150;

export type FakeVaultItem = SeatKeySecret & { itemId: string };

export type SeatKeyWorld = {
  switchOn: boolean;
  /** Read the config from here instead of `switchOn`: a test that writes a real config file. */
  config?: () => PlayerOneConfig;
  halts: Map<string, number>;
  /** An agent's status here; absent is `local`. `unregistered` is a deleted agent. */
  principals: Map<string, SeatAgentStatus>;
  /** Sessions whose row has been deleted. */
  deletedSessions: Set<string>;
  /** The harness a session's row runs (`acp.agent`), for a harness session's own seat. */
  acpAgents: Map<string, string>;
  projects: Map<string, string | undefined>;
  vault: Map<string, FakeVaultItem>;
  /** Every value the vault was handed, removed or not. */
  vaultValues: string[];
  /** Run inside the vault save, before it returns: a seat ending mid-make, a vault fault, a hang. */
  duringSave?: (secret: SeatKeySecret) => Promise<void>;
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

export function holderOf(name: string, agentId = "main", arcTeam?: string): LockHolder {
  return { sessionKey: sessionOf(name, agentId), agentId, ...(arcTeam ? { arcTeam } : {}) };
}

export async function setUpSeatKeyWorld(): Promise<SeatKeyWorld> {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "seat-keys-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  let ids = 0;
  // One clock for everything, the key store's own expiry check included:
  // only Date is faked, so setImmediate and the write slot run as they do live.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  const w: SeatKeyWorld = {
    switchOn: true,
    halts: new Map(),
    principals: new Map(),
    deletedSessions: new Set(),
    acpAgents: new Map(),
    sessionReadFails: false,
    projects: new Map(),
    vault: new Map(),
    vaultValues: [],
    scratch,
    stop: () => {},
  };
  world = w;
  setLockServiceDepsForTests({
    now: () => Date.now(),
    newId: () => `claim-${++ids}`,
    deliver: async () => ({ deliveryId: "d", status: "queued" }),
  });
  let items = 0;
  setSeatKeyDepsForTests({
    now: () => Date.now(),
    loadConfig: () => (w.config ? w.config() : ({ gateway: { apiKeys: { seatKeys: w.switchOn } } } as PlayerOneConfig)),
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
    agentStatus: (agentId) => w.principals.get(agentId) ?? "local",
    projectOf: (sessionKey) => (w.projects.has(sessionKey) ? w.projects.get(sessionKey) : PROJECT),
    saveSecret: async (secret) => {
      w.vaultValues.push(secret.value);
      await w.duringSave?.(secret);
      const itemId = `item-${++items}`;
      w.vault.set(itemId, { ...secret, itemId });
      return { itemId };
    },
    removeSecret: async (seat) => {
      w.vault.delete(seat.vaultItemId);
    },
    publicBaseUrl: () => PUBLIC_URL,
    vaultWriteMs: VAULT_WRITE_MS,
  });
  await startLockService();
  w.stop = startSeatKeys();
  return w;
}

export async function tearDownSeatKeyWorld(): Promise<void> {
  const w = world;
  world = undefined;
  await drainSeatKeyVaultRemovals();
  w?.stop();
  stopLockService();
  setSeatKeyDepsForTests(null);
  setLockServiceDepsForTests(null);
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

/** Take a seat (or any claim) for `holder` on `resource`. */
export async function takeSeat(
  holder: LockHolder,
  resource = "machine:box",
  over: Record<string, unknown> = {},
  opts: { queue?: boolean } = {},
) {
  const input = readLockClaim({ resource, reason: "harness", kind: "shared", ttl_minutes: 60, ...over });
  if ("error" in input) {
    throw new Error(input.error);
  }
  return claimLock(holder, input, { queue: opts.queue ?? false });
}

export async function makeKey(sessionKey: string, resource = "machine:box", sandboxed = false): Promise<SeatKeyResult> {
  return makeSeatKey({ sessionKey, sandboxed }, resource);
}

export function expectMade(result: SeatKeyResult): SeatKeyMade {
  if (!result.ok) {
    throw new Error(`expected a key, got ${result.error}: ${result.message}`);
  }
  return result;
}

/** The plaintext the vault holds for a made key: the one place it exists. */
export function tokenOf(made: SeatKeyMade): string {
  const item = seatKeyWorld().vault.get(made.vaultRef.id);
  if (!item) {
    throw new Error(`no vault item ${made.vaultRef.id}`);
  }
  return item.value;
}

/** Let the fire-and-forget ends (a refused request, a claim-ended listener) and the vault drain settle. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  await drainSeatKeyVaultRemovals();
}
