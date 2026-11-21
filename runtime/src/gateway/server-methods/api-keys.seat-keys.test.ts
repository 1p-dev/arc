/**
 * Seat keys on the API keys page's methods. The list shows a machine seat key an older build made with its machine,
 * holder, task and why it ended, and leaves a harness session's own key out; the operator revokes one like any key,
 * which ends it and removes its vault item; a seat key is never reissued; and the operator's switch that let agents
 * make machine seat keys is gone with the route (`apikeys.setSeatKeys` is no method, and the list reports no switch).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sweepSeatKeys } from "../../seat-keys/boot.js";
import {
  harnessSessionKey,
  seatKeyWorld,
  sessionOf,
  settle,
  setUpSeatKeyWorld,
  storeMachineSeatKey,
  tearDownSeatKeyWorld,
} from "../../seat-keys/seat-keys.test-helpers.js";
import { readSeatKeyRow } from "../../seat-keys/store.js";
import { createApiKey, resolveApiKeyByToken } from "../api-keys-store.js";
import { ErrorCodes } from "../protocol/index.js";
import { apiKeysHandlers } from "./api-keys.js";
import type { GatewayClient } from "./types.js";

type Captured = { ok: boolean; payload?: unknown; error?: { code?: string; message?: string } };
type ListPayload = { keys: Array<Record<string, unknown>> } & Record<string, unknown>;

const OPERATOR_PAGE = {
  connect: {
    client: { id: "player-one-control-ui", displayName: "Player One", version: "test", platform: "linux", mode: "ui" },
  },
} as unknown as GatewayClient;

async function call(method: string, params: Record<string, unknown>) {
  let captured: Captured | undefined;
  const handler = apiKeysHandlers[method];
  if (!handler) {
    throw new Error(`${method} is not a method`);
  }
  await handler({
    req: { type: "req", id: "req-1", method },
    params,
    client: OPERATOR_PAGE,
    isWebchatConnect: () => false,
    respond: (ok: boolean, payload?: unknown, error?: unknown) => {
      captured = { ok, payload, error: error as Captured["error"] };
    },
    context: { broadcast: vi.fn() } as never,
  });
  if (!captured) {
    throw new Error(`${method} did not respond`);
  }
  return captured;
}

beforeEach(async () => {
  await setUpSeatKeyWorld();
});

afterEach(async () => {
  await tearDownSeatKeyWorld();
});

describe("apikeys.list", () => {
  it("shows an older build's machine seat key with its seat, an ordinary key without one, and no harness session key", async () => {
    const machine = await storeMachineSeatKey({ machine: "box", sessionKey: sessionOf("lead") });
    const harness = await harnessSessionKey();
    const plain = createApiKey({ name: "an app" });

    const listed = await call("apikeys.list", {});
    expect(listed.ok).toBe(true);
    const payload = listed.payload as ListPayload;
    const byId = new Map(payload.keys.map((key) => [key.id, key]));
    expect(byId.get(machine.keyId)).toMatchObject({
      seat: { resource: "machine:box", machine: "box", sessionKey: sessionOf("lead"), agentId: "main", task: "build" },
    });
    expect(byId.get(plain.record.id)).not.toHaveProperty("seat");
    expect(byId.has(harness.keyId)).toBe(false);
    expect(JSON.stringify(payload)).not.toContain(machine.token);
  });

  it("shows it ended as retired once the sweep has run, and reports no switch", async () => {
    const machine = await storeMachineSeatKey();
    await sweepSeatKeys();

    const payload = (await call("apikeys.list", {})).payload as ListPayload;
    expect(payload.keys.find((key) => key.id === machine.keyId)).toMatchObject({ seat: { endReason: "retired" } });
    expect(payload).not.toHaveProperty("seatKeys");
  });
});

describe("the operator and a seat key", () => {
  it("revokes it like any key, which ends it for good and removes its vault item", async () => {
    const machine = await storeMachineSeatKey();
    expect((await call("apikeys.revoke", { id: machine.keyId })).ok).toBe(true);
    await settle();
    expect(resolveApiKeyByToken(machine.token)).toBeNull();
    expect(readSeatKeyRow(machine.keyId)).toMatchObject({ endReason: "revoked" });
    expect(seatKeyWorld().vault.has(machine.vaultItemId)).toBe(false);
  });

  it("cannot reissue a harness session's key: its secret is held nowhere it could be reissued from", async () => {
    const harness = await harnessSessionKey();
    const reissued = await call("apikeys.reissue", { id: harness.keyId });
    expect(reissued).toMatchObject({ ok: false, error: { code: ErrorCodes.INVALID_REQUEST } });
    expect(reissued.payload).toBeUndefined();
    expect(resolveApiKeyByToken(harness.token)?.id).toBe(harness.keyId);
  });

  it("has no switch any more: apikeys.setSeatKeys is not a method", () => {
    expect(Object.hasOwn(apiKeysHandlers, "apikeys.setSeatKeys")).toBe(false);
  });
});
