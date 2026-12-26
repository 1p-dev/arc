import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ProviderLimitResets, ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import { closePlayerOneDb, PLAYER_ONE_DB_FILENAME, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import {
  claimLimitResetAttempt,
  LIMIT_RESET_RETRY_MS,
  type LimitResetAttemptRecord,
  readOpenLimitResetAttempts,
  settleLimitResetAttempt,
  withUnconfirmedLimitReset,
} from "./attempts.js";

const AT = Date.parse("2026-12-24T12:00:00Z");
const UNTIL = AT + LIMIT_RESET_RETRY_MS;
let dir: string;

const wanted = (change: Partial<LimitResetAttemptRecord> = {}): LimitResetAttemptRecord => ({
  provider: "example",
  profileId: "example:direct",
  accountKey: "example/account-1",
  resetId: "r1",
  attemptId: "attempt-1",
  at: AT,
  left: 1,
  ...change,
});
const resets = (readAt: number, left = 1): ProviderLimitResets => ({
  count: left,
  use: "arc",
  resets: left > 0 ? [{ id: "r1", left, refills: [], usableNow: true }] : [],
  readAt,
});
const claim = (record: LimitResetAttemptRecord, now: number, readAt = AT - 1, notUsedSince?: number) =>
  claimLimitResetAttempt(record, {
    limitResets: resets(readAt),
    isUsable: true,
    now,
    ...(notUsedSince !== undefined ? { notUsedSince } : {}),
  });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "limit-reset-attempts-"));
  setPlayerOneDbPathForTests(path.join(dir, PLAYER_ONE_DB_FILENAME));
});

afterEach(() => {
  setPlayerOneDbPathForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("claiming an account for one use of a limit reset", () => {
  it("lets only one of two attempts have it, also when the sign-in is in Arc twice", async () => {
    const router = { profileId: "example:via:router:a1", attemptId: "attempt-2" };
    const answers = await Promise.all([claim(wanted(), AT), claim(wanted(router), AT)]);
    expect(answers.map((answer) => (answer.ok ? "claimed" : answer.error))).toEqual(["claimed", "unconfirmed_attempt"]);
  });

  it("takes the same reset at the same provider for one account where either account isn't known", async () => {
    await claim(wanted({ accountKey: undefined }), AT);
    const other = { profileId: "example:other", attemptId: "attempt-2" };
    expect(await claim(wanted(other), AT)).toMatchObject({ ok: false, error: "unconfirmed_attempt" });
    expect(await claim(wanted({ ...other, resetId: "r2" }), AT)).toMatchObject({ ok: true });
  });

  it("outlives a restart: the same attempt may repeat for ten minutes and no longer", async () => {
    await claim(wanted(), AT);
    closePlayerOneDb();
    expect(await claim(wanted({ at: AT + 1 }), UNTIL - 1)).toMatchObject({
      ok: true,
      repeat: true,
      alreadyUsed: false,
      attempt: { at: AT },
    });
    expect(await claim(wanted(), UNTIL)).toMatchObject({ ok: false, error: "too_late" });
  });

  it("gives an unconfirmed account to a new attempt only on a reading from after the time to repeat", async () => {
    await claim(wanted(), AT);
    const next = wanted({ attemptId: "attempt-2" });
    expect(await claim(next, UNTIL + 5, AT + 1)).toMatchObject({ ok: false, error: "unconfirmed_attempt" });
    expect(await claim(next, UNTIL + 5, UNTIL)).toMatchObject({ ok: false, error: "unconfirmed_attempt" });
    expect(await claim(next, UNTIL + 5, UNTIL + 1)).toMatchObject({ ok: true, repeat: false });
  });

  it("remembers a use: its repeat asks nobody, another needs a newer reading, and an older card uses none", async () => {
    await claim(wanted(), AT);
    await settleLimitResetAttempt(wanted(), AT + 10);
    expect(await claim(wanted(), AT + 20)).toMatchObject({ ok: true, repeat: true, alreadyUsed: true });
    const next = wanted({ profileId: "example:via:router:a1", attemptId: "attempt-2" });
    expect(await claim(next, AT + 20, AT + 9)).toMatchObject({ ok: false, error: "reading_too_old" });
    expect(await claim(next, AT + 20, AT + 15, AT + 5)).toMatchObject({ ok: false, error: "used_since" });
    expect(await claim(next, AT + 20, AT + 15, AT + 12)).toMatchObject({ ok: true });
  });

  it("still remembers the use after a later attempt that used nothing", async () => {
    await claim(wanted(), AT);
    await settleLimitResetAttempt(wanted(), AT + 10);
    const second = wanted({ attemptId: "attempt-2", at: AT + 20 });
    expect(await claim(second, AT + 20, AT + 15)).toMatchObject({ ok: true });
    await settleLimitResetAttempt(second, undefined);
    // A card raised before the use is answered only now.
    const late = wanted({ attemptId: "attempt-3", at: AT + 30 });
    expect(await claim(late, AT + 30, AT + 25, AT + 5)).toMatchObject({ ok: false, error: "used_since" });
    expect(await claim(late, AT + 30, AT + 25, AT + 12)).toMatchObject({ ok: true });
  });

  it("remembers a use that only a later reading showed", async () => {
    await claim(wanted({ left: 2 }), AT);
    const second = wanted({ attemptId: "attempt-2", at: AT + 20 });
    expect(await claim(second, AT + 20, AT + 15)).toMatchObject({ ok: true });
    await settleLimitResetAttempt(second, undefined);
    const late = wanted({ attemptId: "attempt-3", at: AT + 30 });
    expect(await claim(late, AT + 30, AT + 25, AT - 5)).toMatchObject({ ok: false, error: "used_since" });
  });

  it("claims nothing for a reset that can't be used, and forgets an attempt that used none", async () => {
    const unusable = { limitResets: resets(AT), isUsable: false, now: AT };
    expect(await claimLimitResetAttempt(wanted(), unusable)).toMatchObject({ ok: false, error: "not_listed" });
    expect(readOpenLimitResetAttempts(AT).size).toBe(0);
    await claim(wanted(), AT);
    expect(readOpenLimitResetAttempts(AT).get("example:direct")).toMatchObject({ attemptId: "attempt-1" });
    expect(readOpenLimitResetAttempts(UNTIL).size).toBe(0);
    await settleLimitResetAttempt(wanted(), undefined);
    expect(readOpenLimitResetAttempts(AT).size).toBe(0);
  });
});

describe("an unconfirmed use on the account's usage", () => {
  it("shows until the time to repeat is over or a later reading shows the reset gone", () => {
    const snapshot = (limitResets?: ProviderLimitResets): ProviderUsageSnapshot => ({
      provider: "example",
      displayName: "Example",
      windows: [],
      ...(limitResets ? { limitResets } : {}),
    });
    const shown = (held: ProviderUsageSnapshot, now = AT + 1000) =>
      withUnconfirmedLimitReset(held, wanted(), now).limitResets?.unconfirmed;
    const unconfirmed = { resetId: "r1", attemptId: "attempt-1", retryUntil: UNTIL };
    expect(shown(snapshot(resets(AT + 1)))).toEqual(unconfirmed);
    expect(shown(snapshot())).toEqual(unconfirmed);
    // Fewer listed than counted doesn't say which one is gone.
    expect(shown(snapshot({ ...resets(AT + 1, 0), count: 1 }))).toEqual(unconfirmed);
    expect(shown(snapshot(resets(AT + 1, 0)))).toBeUndefined();
    expect(shown(snapshot(resets(AT)), UNTIL)).toBeUndefined();
    const untouched = snapshot(resets(AT));
    expect(withUnconfirmedLimitReset(untouched, undefined, AT)).toBe(untouched);
  });
});
