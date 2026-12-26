/** Who is told that a chat stays on the account it moved to, which accounts can bill then, and the words. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { AccountPool } from "../../agents/routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { credentialIdentity } from "../harness-pool/credential-identity.js";
import { writeHarnessPoolRecord } from "../harness-pool/list-store.js";
import { chatStaysText, staysPartOf } from "./stays-part.js";

const oneAccountProvider = vi.hoisted(() => ({ id: undefined as string | undefined }));
vi.mock("../../catalog/curated-models.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../catalog/curated-models.js")>();
  return {
    ...actual,
    curatedProviderAccount: (provider: string) => {
      const account = actual.curatedProviderAccount(provider);
      return provider === oneAccountProvider.id ? { ...account, noAccountRotation: true as const } : account;
    },
  };
});

const KEY = "anthropic:key";
const PLAN = "anthropic:plan";
const PLAN_2 = "anthropic:plan-2";
const CODEX = "openai-codex:plan";
const signIn = (provider: string) => ({
  type: "oauth" as const,
  provider,
  access: "a",
  refresh: "r",
  expires: Date.now() + 3_600_000,
});
/** Plans on for chat, and a key that bills per use and is off for chat. */
const store: AuthProfileStore = {
  version: 1,
  accountYesSince: 1,
  profiles: {
    [KEY]: { type: "api_key", provider: "anthropic", key: "k" }, // secret-scan-ok -- a test fixture
    [PLAN]: signIn("anthropic"),
    [PLAN_2]: signIn("anthropic"),
    [CODEX]: signIn("openai-codex"),
  },
  accountPlace: { [KEY]: "not_routable", [PLAN]: "routable", [PLAN_2]: "routable", [CODEX]: "routable" },
};
const FILL = { auth: { placement: { strategy: "fill" } } } as PlayerOneConfig;
const pool = (accountOrder: string[], over: Partial<AccountPool> = {}): AccountPool => ({
  id: "main",
  name: "Main",
  isDefault: false,
  accountOrder,
  strategy: { kind: "inherit" },
  ...over,
});

describe("staysPartOf", () => {
  let root = "";

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "stays-part-"));
    setRoutingDbPathForTests(path.join(root, "routing.db"));
  });

  afterEach(() => {
    oneAccountProvider.id = undefined;
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** The accounts named as able to bill; undefined where nothing is told. */
  const told = (pools: AccountPool[], over: Partial<AuthProfileStore> = {}, cfg: PlayerOneConfig = {}) =>
    staysPartOf(pools, { cfg, store: { ...store, ...over } }, "28 Dec 2026")?.payers?.billing;

  /** Claude Code's own yes to the key. */
  function claudeMayUseKey(): void {
    const yes = {
      at: 1,
      via: "page" as const,
      phrase: "pay_per_use" as const,
      fingerprint: credentialIdentity(store, KEY),
    };
    writeHarnessPoolRecord("claude", { accounts: [{ profileId: KEY, yes }] });
  }

  it("tells where two accounts of one provider serve chat", () => {
    expect(told([pool([PLAN, PLAN_2])])).toEqual([]);
  });

  it("stays silent on one account for each provider, also where two pools have one each", () => {
    expect(told([pool([PLAN, CODEX])])).toBeUndefined();
    expect(told([pool([PLAN]), pool([PLAN_2], { id: "other" })])).toBeUndefined();
  });

  it("stays silent on a pool with chat off, and on a provider that allows no move between its accounts", () => {
    expect(told([pool([PLAN, PLAN_2], { disabledKinds: { chat: true } })])).toBeUndefined();
    oneAccountProvider.id = "anthropic";
    expect(told([pool([PLAN, PLAN_2])])).toBeUndefined();
  });

  it("counts an account paused until a time, and none that is paused for good", () => {
    const paused = (until?: number) => ({ operatorDisabled: { [PLAN_2]: { setAt: 1, ...(until ? { until } : {}) } } });
    expect(told([pool([PLAN, PLAN_2])], paused(Date.now() + 60_000))).toEqual([]);
    expect(told([pool([PLAN, PLAN_2])], paused())).toBeUndefined();
  });

  it("names a key off for chat that a coding harness may use", () => {
    expect(told([pool([PLAN, PLAN_2, KEY])])).toEqual([]);
    claudeMayUseKey();
    expect(told([pool([PLAN, PLAN_2, KEY])])).toEqual([KEY]);
  });

  it("tells where only a coding harness can go from a key to a plan", () => {
    expect(told([pool([PLAN, KEY])])).toBeUndefined();
    claudeMayUseKey();
    expect(told([pool([PLAN, KEY])])).toEqual([KEY]);
  });

  it("stays silent where the pool doesn't allow the harness that may use the key", () => {
    claudeMayUseKey();
    expect(told([pool([PLAN, KEY], { allowedHarnesses: ["arc", "codex"] })])).toBeUndefined();
    expect(told([pool([PLAN, KEY], { allowedHarnesses: ["claude"] })])).toEqual([KEY]);
  });

  it("stays silent on two plans that only coding harnesses use, whose chats stayed already", () => {
    expect(told([pool([PLAN, PLAN_2], { allowedHarnesses: ["claude"] })])).toBeUndefined();
  });

  it("stays silent where the pool fills in order and the key stands before the plan", () => {
    claudeMayUseKey();
    expect(told([pool([KEY, PLAN])], {}, FILL)).toBeUndefined();
    expect(told([pool([PLAN, KEY])], {}, FILL)).toEqual([KEY]);
    expect(told([pool([KEY, PLAN])])).toEqual([KEY]);
  });
});

describe("chatStaysText", () => {
  it("says who pays, when a plan takes the chat, and what a picked account does", () => {
    const entry = chatStaysText("28 Dec 2026", [KEY]);
    expect(entry.context).toBe(
      "**When a chat's account can't answer**\n\n" +
        "- When a chat's account can't answer, another account in its pool can take over. Since the update on 28 Dec 2026, the chat then stays on that account while it can answer and has room, so that account pays. Before, a chat on Arc could go back by itself; coding-harness chats already stayed.\n" +
        "- If, after the update, a chat starts on or moves to an account that bills per use only because no plan could answer, it can go to a plan of the same provider in its pool once one can answer. A chat that was on such an account before the update may stay on it.\n" +
        "- To avoid going back and forth, a plan that has taken a chat back once takes it again only after its limit has reset. If Arc doesn't know when that is, it tries the plan at most every 5 hours while the chat is in use.\n" +
        "- An account you picked for a chat stays that chat's account. When it can't answer, another account may pay for that turn.",
    );
    expect(entry.step).toBe(
      "To keep an account from stepping in, open Admin, **Accounts & Pools**, and have it used only when you pick it. If it is also in another pool, you can take it out of this one instead; taking it out of its only pool disconnects it. A coding harness you allowed to use an account that bills can still use it.",
    );
    expect(entry.payers).toEqual({ billing: [KEY] });
  });
});
