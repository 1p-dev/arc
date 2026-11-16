/**
 * A seat key's secret never reaches a log, at any level, through a key's
 * whole life: made, used, refused once its seat ends, asked for again, and a
 * making the vault refuses. One capture spans it all, in a file of its own,
 * because a subsystem logger keeps the child logger it first wrote through:
 * a capture started after another test's capture had come and gone misses
 * that logger's lines. The lines that must be there are asserted first, so an
 * empty capture cannot pass.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { captureVerboseLogs } from "../../test/helpers/extensions/log-capture.js";
import { resolveApiKeyByToken } from "../gateway/api-keys-store.js";
import { releaseLock } from "../locks/service.js";
import {
  expectMade,
  holderOf,
  makeKey,
  seatKeyWorld,
  sessionOf,
  setUpSeatKeyWorld,
  settle,
  takeSeat,
  tearDownSeatKeyWorld,
  tokenOf,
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
  it("not when a key is made, used, refused, ended, asked for again, or its making fails", async () => {
    await takeSeat(holderOf("lead"));
    const made = expectMade(await makeKey(sessionOf("lead")));
    const secret = tokenOf(made); // secret-scan-ok: minted in a temp database
    expect(resolveApiKeyByToken(secret)?.id).toBe(made.keyId);
    await releaseLock(sessionOf("lead"), "machine:box");
    await settle();
    expect(resolveApiKeyByToken(secret)).toBeNull();
    expect(await makeKey(sessionOf("lead"))).toMatchObject({ ok: false, error: "no_seat" });

    await takeSeat(holderOf("lead"));
    seatKeyWorld().duringSave = async () => {
      throw new Error("vault locked");
    };
    expect(await makeKey(sessionOf("lead"))).toMatchObject({ ok: false, error: "failed" });
    const handed = seatKeyWorld().vaultValues; // secret-scan-ok: values minted in a temp database

    const text = logs.text();
    expect(text).toContain("evt=seat-key-made");
    expect(text).toContain("evt=seat-key-ended");
    expect(text).toContain("evt=seat-key-request-refused");
    expect(text).toContain("evt=seat-key-make-failed");
    expect(handed).toHaveLength(2);
    for (const value of handed) {
      expect(value).toMatch(/^ek_/);
      expect(text).not.toContain(value);
      expect(text).not.toContain(value.slice(3));
    }
  });
});
