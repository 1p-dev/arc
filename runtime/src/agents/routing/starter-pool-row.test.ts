import { afterEach, describe, expect, it } from "vitest";
import { holdPhoneLineCall } from "../../voice/phone-line-calls.js";
import { starterPoolRow } from "./starter-pool-row.js";

const CALLER = "voice:15550001111";
const own = { poolId: "studio", poolAssignedBy: "operator" as const, poolCoversChildren: false };
const lines = { poolId: "reception", poolAssignedBy: "inherited", poolInheritedFromOperator: true };
const releases: Array<() => void> = [];
const hold = (key: string) => {
  const release = holdPhoneLineCall(key, " Reception ");
  releases.push(release);
  return release;
};

afterEach(() => {
  for (const release of releases.splice(0)) {
    release();
  }
});

describe("starterPoolRow", () => {
  it.each([CALLER, "voice:call:call-1"])("is the line's pool while a reply runs on the call (%s)", (sessionKey) => {
    hold(sessionKey);
    expect(starterPoolRow({ sessionKey, row: own })).toEqual(lines);
    expect(starterPoolRow({ sessionKey, row: undefined })).toEqual(lines);
  });

  it("is the chat's own row before the reply and once every reply has ended", () => {
    expect(starterPoolRow({ sessionKey: CALLER, row: own })).toBe(own);
    const first = hold(CALLER);
    const second = hold(CALLER);
    first();
    first();
    expect(starterPoolRow({ sessionKey: CALLER, row: own })).toEqual(lines);
    second();
    expect(starterPoolRow({ sessionKey: CALLER, row: own })).toBe(own);
  });

  it.each([
    "voice:0",
    "agent:main:voice:1",
    "agent:other:voice:15550001111",
    "agent:main:voice:15550001111",
    "agent:main:main",
  ])("is any other chat's own row, whatever its key looks like (%s)", (sessionKey) => {
    hold(CALLER);
    expect(starterPoolRow({ sessionKey, row: own })).toBe(own);
    expect(starterPoolRow({ sessionKey, row: null })).toBeUndefined();
  });
});
