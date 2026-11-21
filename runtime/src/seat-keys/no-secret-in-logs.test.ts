/**
 * A seat key's secret never reaches a log, at any level, through a key's whole life: a harness session's key made,
 * used, ended and refused after, and a machine seat key an older build left refused and retired. One capture spans it
 * all, in a file of its own, because a subsystem logger keeps the child logger it first wrote through: a capture
 * started after another test's capture had come and gone misses that logger's lines. The lines that must be there are
 * asserted first, so an empty capture cannot pass.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { captureVerboseLogs } from "../../test/helpers/extensions/log-capture.js";
import { resolveApiKeyByToken } from "../gateway/api-keys-store.js";
import { endHarnessSessionKey } from "./harness-session.js";
import {
  HARNESS_SESSION,
  harnessSessionKey,
  setUpSeatKeyWorld,
  settle,
  storeMachineSeatKey,
  tearDownSeatKeyWorld,
} from "./seat-keys.test-helpers.js";

let logs: ReturnType<typeof captureVerboseLogs>;

beforeEach(async () => {
  logs = captureVerboseLogs();
  await setUpSeatKeyWorld();
});

afterEach(async () => {
  await tearDownSeatKeyWorld();
  logs.restore();
});

describe("the secret never reaches a log", () => {
  it("not when a key is made, used, ended or refused, nor when an older build's machine seat key is retired", async () => {
    const harness = await harnessSessionKey(); // secret-scan-ok: minted in a temp database
    expect(resolveApiKeyByToken(harness.token)?.id).toBe(harness.keyId);
    await endHarnessSessionKey(HARNESS_SESSION, "released");
    await settle();
    expect(resolveApiKeyByToken(harness.token)).toBeNull();

    const machine = await storeMachineSeatKey(); // secret-scan-ok: minted in a temp database
    expect(resolveApiKeyByToken(machine.token)).toBeNull();
    await settle();

    const text = logs.text();
    expect(text).toContain("evt=harness-session-key-made");
    expect(text).toContain("evt=seat-key-ended");
    expect(text).toContain("evt=seat-key-refused");
    for (const value of [harness.token, machine.token]) {
      expect(value).toMatch(/^ek_/);
      expect(text).not.toContain(value);
      expect(text).not.toContain(value.slice(3));
    }
  });
});
