/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearVaultAgainMemory,
  dropVaultAgain,
  readStoredVaultAgain,
  readVaultAgain,
  rememberVaultAgain,
  subscribeVaultAgain,
  VAULT_AGAIN_PREFIX,
} from "./vault-again";

const CARD = "ui_market";

afterEach(() => {
  sessionStorage.clear();
  clearVaultAgainMemory();
  vi.restoreAllMocks();
});

describe("refused secret field names kept per card", () => {
  it("stores only field names by round and revision, merges duplicates, and returns stable snapshots", () => {
    let calls = 0;
    const off = subscribeVaultAgain(CARD, () => (calls += 1));

    rememberVaultAgain(CARD, 1, 1, ["deploy_pw"]);
    const first = readVaultAgain(CARD, 1, 1);
    expect(first).toEqual(["deploy_pw"]);
    expect(readVaultAgain(CARD, 1, 1)).toBe(first);
    expect(calls).toBe(1);

    // Repeating the same field name is a no-op; adding a second merges both.
    rememberVaultAgain(CARD, 1, 1, ["deploy_pw"]);
    expect(calls).toBe(1);
    rememberVaultAgain(CARD, 1, 1, ["deploy_pw", "api_key"]);
    expect(readVaultAgain(CARD, 1, 1)).toEqual(["deploy_pw", "api_key"]);
    expect(readStoredVaultAgain(CARD)).toEqual({ round: 1, revision: 1, names: ["deploy_pw", "api_key"] });
    expect(calls).toBe(2);
    expect(Object.keys({ ...sessionStorage })).toEqual([`${VAULT_AGAIN_PREFIX}${CARD}:1`]);
    off();
  });

  it("ignores and prunes entries once the card's round or revision changes, or when dropped", () => {
    rememberVaultAgain(CARD, 1, 1, ["deploy_pw"]);
    expect(readVaultAgain(CARD, 1, 2)).toEqual([]);
    expect(readVaultAgain(CARD, 2, 1)).toEqual([]);

    // Keeping the matching round and revision leaves it untouched; a newer revision drops it.
    dropVaultAgain(CARD, { round: 1, revision: 1 });
    expect(readVaultAgain(CARD, 1, 1)).toEqual(["deploy_pw"]);
    dropVaultAgain(CARD, { round: 1, revision: 2 });
    expect(readStoredVaultAgain(CARD)).toBeNull();
    expect({ ...sessionStorage }).toEqual({});

    rememberVaultAgain(CARD, 2, 3, ["reader_key"]);
    dropVaultAgain(CARD);
    expect(readVaultAgain(CARD, 2, 3)).toEqual([]);
    expect({ ...sessionStorage }).toEqual({});
  });

  it("never lets an older round or revision overwrite or drop a newer entry", () => {
    rememberVaultAgain(CARD, 1, 2, ["reader_key"]);
    // Late writes at an older revision or older round are ignored.
    rememberVaultAgain(CARD, 1, 1, ["stale_key"]);
    expect(readVaultAgain(CARD, 1, 2)).toEqual(["reader_key"]);
    expect(readVaultAgain(CARD, 1, 1)).toEqual([]);

    // Keeping an older open version preserves a newer entry; keeping a newer version drops older ones.
    dropVaultAgain(CARD, { round: 1, revision: 1 });
    expect(readVaultAgain(CARD, 1, 2)).toEqual(["reader_key"]);

    // Settling at an older (round, revision) preserves a newer reopened round, while settling at-or-past drops it.
    rememberVaultAgain(CARD, 2, 2, ["reopened_key"]);
    rememberVaultAgain(CARD, 1, 5, ["old_round_key"]);
    expect(readStoredVaultAgain(CARD)).toEqual({ round: 2, revision: 2, names: ["reopened_key"] });

    dropVaultAgain(CARD, { round: 1, revision: 1, settled: true });
    expect(readVaultAgain(CARD, 2, 2)).toEqual(["reopened_key"]);

    dropVaultAgain(CARD, { round: 2, revision: 2, settled: true });
    expect(readVaultAgain(CARD, 2, 2)).toEqual([]);
    expect({ ...sessionStorage }).toEqual({});
  });

  it("falls back to memory when sessionStorage is blocked", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });

    rememberVaultAgain(CARD, 1, 1, ["reader_key"]);
    expect(readVaultAgain(CARD, 1, 1)).toEqual(["reader_key"]);
    expect(readStoredVaultAgain(CARD)).toEqual({ round: 1, revision: 1, names: ["reader_key"] });
    dropVaultAgain(CARD);
    expect(readVaultAgain(CARD, 1, 1)).toEqual([]);
  });
});
