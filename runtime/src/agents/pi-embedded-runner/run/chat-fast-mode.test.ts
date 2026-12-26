import { describe, expect, it } from "vitest";
import type { AccountKind } from "../../../canon/account-kind.js";
import { resolveRunFastMode } from "./chat-fast-mode.js";

const KINDS: Record<string, AccountKind> = { plan: "subscription", plan2: "subscription", key: "api", key2: "api" };
type Params = Parameters<typeof resolveRunFastMode>[0];

function ask(overrides: Partial<Params> = {}): boolean | undefined {
  return resolveRunFastMode({
    chatFastMode: true,
    row: { fastMode: true, fastModeCostShown: true },
    onHandedModel: true,
    handedAccount: "plan",
    startedOn: "plan",
    account: "plan",
    kindOf: (profileId) => KINDS[profileId],
    ...overrides,
  });
}

const movedTo = (from: string, to: string): Partial<Params> => ({
  row: {
    fastMode: true,
    fastModeCostShown: true,
    authProfileOverride: to,
    authProfileOverrideSource: "auto",
    authProfileMove: { from, to, at: 1, cause: "limit" },
  },
  handedAccount: to,
  startedOn: to,
  account: to,
});

describe("resolveRunFastMode", () => {
  it("asks for fast on the chat's own model and account", () => {
    expect(ask()).toBe(true);
    expect(ask({ handedAccount: undefined, startedOn: undefined, account: undefined })).toBe(true);
  });

  it("follows the switch as the chat's row has it when the run starts", () => {
    expect(ask({ row: { fastMode: false } })).toBe(false);
    expect(ask({ row: { fastMode: true } })).toBeUndefined();
    expect(ask({ row: {} })).toBeUndefined();
    expect(ask({ row: undefined })).toBeUndefined();
  });

  it("leaves another model or account what its configuration gives", () => {
    expect(ask({ onHandedModel: false })).toBeUndefined();
    expect(ask({ account: "key" })).toBeUndefined();
    expect(ask({ startedOn: "key", account: "key" })).toBeUndefined();
  });

  it("leaves out an account the chat's own row doesn't name", () => {
    const row = { fastMode: true, fastModeCostShown: true as const };
    const onKey = { handedAccount: undefined, startedOn: "key", account: "key" };
    expect(ask({ ...onKey, row: { ...row, authProfileOverride: "plan" } })).toBeUndefined();
    expect(ask({ ...onKey, row: { ...row, authProfileOverride: "key" } })).toBe(true);
  });

  it("does not follow a chat Arc moved from a plan onto a key that bills per use", () => {
    expect(ask(movedTo("plan", "key"))).toBeUndefined();
    expect(ask(movedTo("gone", "key"))).toBeUndefined();
    expect(ask(movedTo("plan", "plan2"))).toBe(true);
    expect(ask(movedTo("key", "key2"))).toBe(true);
    const twice = movedTo("key", "key2");
    twice.row!.authProfileMove!.leftBefore = ["plan"];
    expect(ask(twice)).toBeUndefined();
  });

  it("follows a chat that started on a key that bills per use", () => {
    const started = movedTo("plan", "key");
    started.row!.authProfileMove!.cause = "started_in_place";
    expect(ask(started)).toBe(true);
  });

  it("goes by the accounts it was turned on for, whatever moves are on record", () => {
    const { row, ...onKey } = movedTo("plan", "key");
    const turnedOnFor = (...accounts: string[]) => ask({ ...onKey, row: { ...row, fastModeFor: { accounts, at: 1 } } });
    expect(turnedOnFor("key")).toBe(true);
    expect(turnedOnFor("key2")).toBe(true);
    expect(turnedOnFor("plan")).toBeUndefined();
    expect(turnedOnFor("key2", "plan")).toBeUndefined();
    expect(turnedOnFor("gone")).toBeUndefined();
  });

  it("does not follow a chat onto a key its row doesn't name yet", () => {
    const row = { fastMode: true, fastModeCostShown: true as const, fastModeFor: { accounts: ["plan"], at: 1 } };
    const on = (account: string) => ask({ row, handedAccount: account, startedOn: account, account });
    expect(on("key")).toBeUndefined();
    expect(on("plan2")).toBe(true);
  });

  it("follows a chat a person moved onto a key", () => {
    const { row, ...onKey } = movedTo("plan", "key");
    const fastModeFor = { accounts: ["plan"], at: 1 };
    expect(ask({ ...onKey, row: { ...row, fastModeFor, authProfileOverrideSource: "user" } })).toBe(true);
  });

  it("passes on what the caller resolved when the chat's switch is not in play", () => {
    expect(ask({ chatFastMode: undefined, fastMode: true, account: "key" })).toBe(true);
    expect(ask({ chatFastMode: undefined, fastMode: false })).toBe(false);
  });
});
