import { describe, expect, it } from "vitest";
import {
  accountsMovedOff,
  noteFastModeAccount,
  noteFastModeAccountGone,
  setChatFastMode,
} from "./fast-mode-account.js";
import type { SessionEntry } from "./types.js";

type Row = Partial<SessionEntry>;

const ON = { fastMode: true, fastModeCostShown: true } as const;
/** On `to`, where Arc put the chat at 5 after it left `from`. */
const moved = (from: string, to: string, over: Row = {}): Row => ({
  authProfileOverride: to,
  authProfileOverrideSource: "auto",
  authProfileMove: { from, to, at: 5, cause: "limit" },
  ...over,
});
const turnedOn = (row: Row, pickedAt?: number): Row => {
  setChatFastMode(row, true, pickedAt);
  return row;
};

describe("the accounts a chat's fast mode is for", () => {
  it("is the one the chat has when it is turned on, and the record of Arc's moves stays", () => {
    const row = turnedOn(moved("plan", "key"));
    expect(row).toMatchObject({ ...ON, fastModeFor: { accounts: ["key"] } });
    expect(row.authProfileMove).toEqual({ from: "plan", to: "key", at: 5, cause: "limit" });
  });

  it("are the one the chat left while the change waited and the one it is on", () => {
    expect(turnedOn(moved("plan", "key"), 4).fastModeFor).toEqual({ accounts: ["plan", "key"], at: 4 });
    expect(turnedOn(moved("plan", "key"), 5).fastModeFor).toEqual({ accounts: ["plan", "key"], at: 5 });
    expect(turnedOn(moved("plan", "key"), 6).fastModeFor).toEqual({ accounts: ["key"], at: 6 });
  });

  it("are with the one that was taken off the row while the change waited", () => {
    const row: Row = { authProfileOverride: "plan", authProfileOverrideSource: "auto" };
    noteFastModeAccountGone(row, "plan", 5);
    Object.assign(row, { authProfileOverride: "key" });
    expect(turnedOn({ ...row }, 4).fastModeFor?.accounts).toEqual(["plan", "key"]);
    expect(turnedOn({ ...row }, 6).fastModeFor?.accounts).toEqual(["key"]);
  });

  it("stands when an older change is applied after it was turned on again", () => {
    const row: Row = { ...ON, authProfileOverride: "key", fastModeFor: { accounts: ["key"], at: 9 } };
    expect(turnedOn(row, 4).fastModeFor).toEqual({ accounts: ["key"], at: 9 });
  });

  it("goes when it is turned off or cleared", () => {
    const row = turnedOn(moved("plan", "key"));
    setChatFastMode(row, false);
    expect(row).toMatchObject({ fastMode: false, fastModeFor: undefined });
    expect(row).not.toHaveProperty("fastModeCostShown");
    turnedOn(row);
    setChatFastMode(row, undefined);
    expect(row).not.toHaveProperty("fastMode");
    expect(row.fastModeFor).toBeUndefined();
  });

  it("is settled by the chat's first account when the chat had none, and only once", () => {
    const row = turnedOn({});
    expect(row.fastModeFor).toBeUndefined();
    noteFastModeAccount(row, "plan", 3);
    noteFastModeAccount(row, "key", 4);
    expect(row.fastModeFor).toEqual({ accounts: ["plan"], at: 3 });
  });

  it("are read from the moves for a switch turned on before they were kept", () => {
    const row: Row = { ...ON, ...moved("key", "key2") };
    row.authProfileMove!.leftBefore = ["plan"];
    noteFastModeAccount(row, "key2", 7);
    expect(row.fastModeFor).toEqual({ accounts: ["key", "plan", "key2"], at: 7 });
  });

  it("are with the account the chat came back to, which its moves leave out", () => {
    const back = (over: Row = {}): Row => {
      const row = moved("key", "plan", over);
      row.authProfileMove!.cause = "back_to_plan";
      return row;
    };
    const before = back(ON);
    noteFastModeAccount(before, "plan", 7);
    expect(before.fastModeFor?.accounts).toEqual(["key", "plan"]);
    expect(turnedOn(back(), 0).fastModeFor?.accounts).toEqual(["key", "plan"]);
  });

  it("isn't written for a switch that doesn't count", () => {
    const row: Row = { fastMode: true, authProfileOverride: "plan" };
    noteFastModeAccount(row, "plan", 3);
    expect(row).not.toHaveProperty("fastModeFor");
  });
});

describe("accountsMovedOff", () => {
  it("leaves out a start on an account that bills per use, and an account a person picked", () => {
    expect(accountsMovedOff(moved("plan", "key"))).toEqual(["plan"]);
    const started = moved("plan", "key");
    started.authProfileMove!.cause = "started_in_place";
    expect(accountsMovedOff(started)).toEqual([]);
    expect(accountsMovedOff(moved("plan", "key", { authProfileOverrideSource: "user" }))).toEqual([]);
  });
});
