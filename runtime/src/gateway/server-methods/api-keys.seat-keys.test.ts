/**
 * Seat keys on the API keys page's methods: the list shows each one with its
 * machine, holder, division, task and expiry and says whether the switch is on;
 * the operator revokes one like any key, and that ends it and removes its
 * vault item; a seat key is never reissued; and `apikeys.setSeatKeys` is the
 * operator's switch, written through the config transaction, refused to an
 * agent, and ending every seat key when it goes off.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache, clearRuntimeConfigSnapshot, loadConfig } from "../../config/config.js";
import { clearConfigSnapshotCache } from "../../config/io.js";
import {
  expectMade,
  holderOf,
  makeKey,
  seatKeyWorld,
  sessionOf,
  setUpSeatKeyWorld,
  settle,
  START,
  takeSeat,
  tearDownSeatKeyWorld,
  tokenOf,
} from "../../seat-keys/seat-keys.test-helpers.js";
import { readSeatKeyRow } from "../../seat-keys/store.js";
import { SEAT_KEY_LIMITS } from "../../seat-keys/types.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { createApiKey, resolveApiKeyByToken } from "../api-keys-store.js";
import { ErrorCodes } from "../protocol/index.js";
import { apiKeysHandlers } from "./api-keys.js";
import type { GatewayClient } from "./types.js";

type Captured = { ok: boolean; payload?: unknown; error?: { code?: string; message?: string } };
type ListPayload = { keys: Array<Record<string, unknown>>; seatKeys: { enabled: boolean } };

function listPayload(captured: Captured): ListPayload {
  return captured.payload as ListPayload;
}

const clientInfo = (id: string, mode: string, displayName?: string) => ({
  id,
  displayName,
  version: "test",
  platform: "linux",
  mode,
});
const AGENT_TOOL = {
  connect: { client: clientInfo("gateway-client", "backend", "agent") },
} as unknown as GatewayClient;
const AGENT_PROCESS = { internal: { localRuntimeCapability: { id: "cap" } } } as unknown as GatewayClient;
const OPERATOR_PAGE = {
  connect: { client: clientInfo("player-one-control-ui", "ui", "Player One") },
} as unknown as GatewayClient;

async function call(method: string, params: Record<string, unknown>, client: GatewayClient | null = OPERATOR_PAGE) {
  let captured: Captured | undefined;
  const broadcast = vi.fn();
  await apiKeysHandlers[method]({
    req: { type: "req", id: "req-1", method },
    params,
    client,
    isWebchatConnect: () => false,
    respond: (ok: boolean, payload?: unknown, error?: unknown) => {
      captured = { ok, payload, error: error as Captured["error"] };
    },
    context: { broadcast } as never,
  });
  if (!captured) {
    throw new Error(`${method} did not respond`);
  }
  return { ...captured, broadcast };
}

let configPath = "";

async function savedConfig(): Promise<Record<string, unknown>> {
  return JSON.parse(await fs.readFile(configPath, "utf-8")) as Record<string, unknown>;
}

function freshConfig() {
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  clearConfigSnapshotCache();
}

async function inConfig(initial: Record<string, unknown>, run: () => Promise<void>): Promise<void> {
  await fs.writeFile(configPath, `${JSON.stringify(initial)}\n`, "utf-8");
  await withEnvAsync(
    {
      PLAYER_ONE_AGENT_FILES: "0",
      PLAYER_ONE_CONFIG_PATH: configPath,
      PLAYER_ONE_DISABLE_CONFIG_CACHE: "1",
      PLAYER_ONE_STATE_DIR: seatKeyWorld().scratch,
      PLAYER_ONE_TEST_FAST: "1",
    },
    async () => {
      freshConfig();
      try {
        await run();
      } finally {
        freshConfig();
      }
    },
  );
}

const ON = { gateway: { apiKeys: { seatKeys: true } } };

beforeEach(async () => {
  const world = await setUpSeatKeyWorld();
  configPath = path.join(world.scratch, "1p.json");
  // The seat keys read the same config file the methods write.
  world.config = () => loadConfig();
});

afterEach(async () => {
  await tearDownSeatKeyWorld();
});

describe("apikeys.list", () => {
  it("shows a seat key with its seat, an ordinary key without one, and whether the switch is on", async () => {
    await inConfig(ON, async () => {
      await takeSeat(holderOf("lead", "main", "team-a"), "machine:box", { task: "task-7" });
      const made = expectMade(await makeKey(sessionOf("lead")));
      const plain = createApiKey({ name: "an app" });

      const listed = await call("apikeys.list", {});
      expect(listed.ok).toBe(true);
      expect(listPayload(listed).seatKeys).toEqual({ enabled: true });
      const byId = new Map(listPayload(listed).keys.map((key) => [key.id, key]));
      expect(byId.get(made.keyId)).toMatchObject({
        expiresAt: START + SEAT_KEY_LIMITS.maxLifetimeMs,
        seat: {
          resource: "machine:box",
          machine: "box",
          claimId: made.claimId,
          sessionKey: sessionOf("lead"),
          agentId: "main",
          division: "team-a",
          task: "task-7",
        },
      });
      expect(byId.get(plain.record.id)).not.toHaveProperty("seat");
      expect(JSON.stringify(listed.payload)).not.toContain(tokenOf(made));
    });
  });

  it("says the switch is off when the config does not turn it on", async () => {
    await inConfig({}, async () => {
      expect(listPayload(await call("apikeys.list", {})).seatKeys).toEqual({ enabled: false });
    });
  });
});

describe("the operator and a seat key", () => {
  it("revokes it like any key, which ends it for good and removes its vault item", async () => {
    await inConfig(ON, async () => {
      await takeSeat(holderOf("lead"));
      const made = expectMade(await makeKey(sessionOf("lead")));
      const token = tokenOf(made); // secret-scan-ok: minted in a temp database
      const revoked = await call("apikeys.revoke", { id: made.keyId });
      expect(revoked.ok).toBe(true);
      await settle();
      expect(resolveApiKeyByToken(token)).toBeNull();
      expect(readSeatKeyRow(made.keyId)).toMatchObject({ endReason: "revoked" });
      expect(seatKeyWorld().vault.has(made.vaultRef.id)).toBe(false);
    });
  });

  it("cannot reissue it: its secret lives only in the agent's vault item", async () => {
    await inConfig(ON, async () => {
      await takeSeat(holderOf("lead"));
      const made = expectMade(await makeKey(sessionOf("lead")));
      const reissued = await call("apikeys.reissue", { id: made.keyId });
      expect(reissued).toMatchObject({ ok: false, error: { code: ErrorCodes.INVALID_REQUEST } });
      expect(reissued.payload).toBeUndefined();
      expect(resolveApiKeyByToken(tokenOf(made))?.id).toBe(made.keyId);
    });
  });
});

describe("apikeys.setSeatKeys, the operator's switch", () => {
  it("turns it on and off through the config file, and off removes the setting", async () => {
    await inConfig({ gateway: { port: 18789 } }, async () => {
      const on = await call("apikeys.setSeatKeys", { enabled: true });
      expect(on).toMatchObject({ ok: true, payload: { enabled: true, ended: 0 } });
      expect(on.broadcast).toHaveBeenCalledWith("apikeys.changed", {}, { dropIfSlow: true });
      expect((await savedConfig()).gateway).toEqual({ port: 18789, apiKeys: { seatKeys: true } });
      expect((await call("apikeys.setSeatKeys", { enabled: false })).ok).toBe(true);
      expect((await savedConfig()).gateway).toEqual({ port: 18789 });
    });
  });

  it("off ends every seat key at once, and makes no new one", async () => {
    await inConfig(ON, async () => {
      await takeSeat(holderOf("a"));
      await takeSeat(holderOf("b"), "machine:other");
      const first = expectMade(await makeKey(sessionOf("a")));
      const second = expectMade(await makeKey(sessionOf("b"), "machine:other"));
      // Read now: ending a key removes its vault item, the one place the secret was.
      const secrets = [first, second].map((made) => [made, tokenOf(made)] as const); // secret-scan-ok: temp database
      const off = await call("apikeys.setSeatKeys", { enabled: false });
      expect(off.payload).toEqual({ enabled: false, ended: 2 });
      await settle();
      for (const [made, secret] of secrets) {
        expect(resolveApiKeyByToken(secret)).toBeNull();
        expect(readSeatKeyRow(made.keyId)).toMatchObject({ endReason: "switch-off" });
        expect(seatKeyWorld().vault.has(made.vaultRef.id)).toBe(false);
      }
      expect(await makeKey(sessionOf("a"))).toMatchObject({ ok: false, error: "switch_off" });
    });
  });

  it("refuses an agent, by its gateway tool or by its own process, and writes nothing", async () => {
    await inConfig({}, async () => {
      for (const agent of [AGENT_TOOL, AGENT_PROCESS]) {
        const refused = await call("apikeys.setSeatKeys", { enabled: true }, agent);
        expect(refused).toMatchObject({ ok: false, error: { code: ErrorCodes.INVALID_REQUEST } });
        expect(refused.error?.message).toContain("gateway.apiKeys.seatKeys");
      }
      expect(await savedConfig()).toEqual({});
    });
  });

  it("takes exactly one boolean", async () => {
    await inConfig({}, async () => {
      for (const params of [{}, { enabled: "true" }, { enabled: 1 }, { enabled: true, also: 1 }]) {
        expect((await call("apikeys.setSeatKeys", params)).ok, JSON.stringify(params)).toBe(false);
      }
      expect(await savedConfig()).toEqual({});
    });
  });
});
