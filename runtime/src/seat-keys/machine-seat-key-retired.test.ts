/**
 * The machine seat key route is gone (harness agents plan, "Today's routes"): a machine seat's key an older build
 * made, still live in `seat_keys` and `api_keys` after the upgrade, never authenticates again. The gate refuses it on
 * its row alone, and it is ended as `retired` with its vault item removed, at its first request or the first sweep,
 * so the API keys page shows it ended. A harness session's own key, the one seat key that stands, is untouched.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApiKey, resolveApiKeyByToken, resolveLiveApiKeyById } from "../gateway/api-keys-store.js";
import { sweepSeatKeys } from "./boot.js";
import { apiKeyStandsForRequest, setSeatKeyStandingCheck } from "./gate.js";
import {
  harnessSessionKey,
  seatKeyWorld,
  settle,
  setUpSeatKeyWorld,
  storeMachineSeatKey,
  tearDownSeatKeyWorld,
} from "./seat-keys.test-helpers.js";
import { readSeatKeyRow } from "./store.js";

beforeEach(async () => {
  await setUpSeatKeyWorld();
});

afterEach(async () => {
  await tearDownSeatKeyWorld();
});

describe("a machine seat key an older build left live", () => {
  it("is refused at the endpoint gate, then ended as retired with its vault item removed", async () => {
    const stored = await storeMachineSeatKey();

    expect(resolveApiKeyByToken(stored.token)).toBeNull();
    await settle();
    expect(readSeatKeyRow(stored.keyId)).toMatchObject({ endReason: "retired" });
    expect(readSeatKeyRow(stored.keyId)?.endedAt).toBeDefined();
    expect(resolveLiveApiKeyById(stored.keyId)).toBeNull();
    expect(apiKeyStandsForRequest(stored.keyId)).toBe(false);
    expect(seatKeyWorld().vault.has(stored.vaultItemId)).toBe(false);
  });

  it("is refused on its row alone: a session store that cannot be read does not keep it alive", async () => {
    const stored = await storeMachineSeatKey();
    seatKeyWorld().sessionReadFails = true;

    expect(resolveApiKeyByToken(stored.token)).toBeNull();
    await settle();
    expect(readSeatKeyRow(stored.keyId)).toMatchObject({ endReason: "retired" });
  });

  it("is ended by the sweep with no request needed, and a harness session's key beside it still stands", async () => {
    const machine = await storeMachineSeatKey({ machine: "runner-host" });
    const harness = await harnessSessionKey();

    expect(await sweepSeatKeys()).toBe(1);
    expect(readSeatKeyRow(machine.keyId)).toMatchObject({ endReason: "retired" });
    expect(seatKeyWorld().vault.size).toBe(0);
    expect(resolveApiKeyByToken(machine.token)).toBeNull();
    expect(resolveApiKeyByToken(harness.token)?.id).toBe(harness.keyId);
    expect(readSeatKeyRow(harness.keyId)?.endedAt).toBeUndefined();
  });

  it("stays refused, and keeps the reason it ended with, when presented again", async () => {
    const stored = await storeMachineSeatKey();
    await sweepSeatKeys();

    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(resolveApiKeyByToken(stored.token)).toBeNull();
    }
    expect(readSeatKeyRow(stored.keyId)).toMatchObject({ endReason: "retired" });
  });
});

describe("the gate fails closed", () => {
  it("refuses every seat key in a process that never wired the check, and no other key", async () => {
    const { token } = await harnessSessionKey();
    const plain = createApiKey({ name: "an app", scopes: ["completions"] });
    seatKeyWorld().stop();
    expect(resolveApiKeyByToken(token)).toBeNull();
    expect(resolveApiKeyByToken(plain.token)?.id).toBe(plain.record.id);
  });

  it("refuses a seat key, and ends nothing, when the check itself throws", async () => {
    const { token, keyId } = await harnessSessionKey();
    setSeatKeyStandingCheck(() => {
      throw new Error("check fault");
    });
    expect(resolveApiKeyByToken(token)).toBeNull();
    expect(readSeatKeyRow(keyId)?.endedAt).toBeUndefined();
  });
});
