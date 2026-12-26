/**
 * What a harness's running chat says when no account serves it, state by state: what pays, as the real stores have it,
 * and the way on that works there. The pool is the real one (`openHarnessPool`), the answer the route's.
 */
import type { Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { createProjectPoolFixture, LOCAL_POOL_ID } from "../../../test/helpers/project-pools.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../../agents/agent-harness/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import {
  type AccountPoolWrite,
  deleteAccountPool,
  writeAccountPool,
  writeAgentPool,
} from "../../agents/routing/pools-store.js";
import { openRoutingStoreHandle, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { CHAT_PAYER_UNREAD } from "../../canon/account-pools-unreadable.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { resolveProxyCallerPolicy } from "./api-key-policy.js";
import type { HarnessCaller } from "./caller.js";
import { writeHarnessPoolRecord } from "./list-store.js";
import { openHarnessPool } from "./pool.js";
import { servedFromHarnessList } from "./translated.js";

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin]);
const session = vi.hoisted(() => ({ origin: "operator" }));
vi.mock("../../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/session-origin.js")>()),
  readSessionOrigin: () => session.origin,
}));

const AGENT = "wren";
const STORE: AuthProfileStore = { version: 1, profiles: {} };
const SANDBOXED = { agents: { defaults: { sandbox: { mode: "all" } } } } as PlayerOneConfig;
const NEUTRAL = "This chat can't be answered right now. Try again later.";
const NEUTRAL_STAYS = "This chat can't be answered right now. Please contact the person who runs it.";
const GONE = "This chat's account pool no longer exists, so nothing was sent.";
const pools = createProjectPoolFixture();

const callerOf = (over: Partial<HarnessCaller> = {}): HarnessCaller => ({
  keyId: "ak_wren",
  sessionKey: `agent:${AGENT}:acp:11111111-2222-4333-8444-555555555555`,
  harness: "claude",
  agentId: AGENT,
  projectId: pools.pooledProjectId,
  ...over,
});

/** What the chat, on Claude Code, is told when it asks for a Claude model. */
async function said(
  over: Partial<HarnessCaller> = {},
  cfg: PlayerOneConfig = {},
  store = () => STORE,
): Promise<string> {
  const caller = callerOf(over);
  const pool = openHarnessPool({ apiKeyId: caller.keyId, provider: "anthropic", caller, cfg, store });
  expect(pool.walkOptions.listed).toEqual([]);
  return await servedFromHarnessList({
    resolved: {
      id: "anthropic/claude-sonnet-5-5",
      model: {
        provider: "anthropic",
        id: "claude-sonnet-5-5",
        api: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
      } as Model<"anthropic-messages">,
      apiKey: "unused", // secret-scan-ok: a test fixture
      stream: vi.fn() as never,
    },
    apiKeyId: caller.keyId,
    pool,
    cfg,
  }).then(
    () => "served",
    (error: Error) => error.message,
  );
}

const changePool = (over: Partial<AccountPoolWrite>) =>
  writeAccountPool({
    id: LOCAL_POOL_ID,
    name: "G1",
    isDefault: false,
    accountOrder: ["anthropic:gone"],
    strategy: { kind: "inherit" },
    ...over,
  });
function damagePool(column: "account_order_json" | "allowed_harnesses_json"): void {
  const handle = openRoutingStoreHandle();
  handle?.db.prepare(`UPDATE account_pools SET ${column} = ? WHERE id = ?`).run("{bad", LOCAL_POOL_ID);
  handle?.bump();
}
/** A project with no pools of its own, so the agent's pool, else its harness's, is the one that pays. */
const noProjectPool = () => ({ projectId: pools.playerOneProjectId });

beforeEach(async () => {
  session.origin = "operator";
  pools.setUp();
  await setAgentHarness(defaultAgentHarnessRow(AGENT, "claude"));
});
afterEach(() => {
  setRoutingDbPathForTests(null);
  pools.tearDown();
});

describe("a harness's chat whose pool as a whole lets no account serve", () => {
  it("names the pool, and the harnesses it allows, when it doesn't allow this one", async () => {
    changePool({ allowedHarnesses: ["codex"] });
    expect(await said()).toBe(
      'Account pool "G1" does not allow Claude Code (it allows Codex). Update the pool\'s Allowed harnesses setting or choose another pool.',
    );
  });

  it("says that the pool's Allowed harnesses setting is damaged, not that what pays can't be read", async () => {
    damagePool("allowed_harnesses_json");
    expect(await said()).toBe(
      'Account pool "G1" has an invalid allowed harnesses setting. Update the pool\'s Allowed harnesses setting or choose another pool.',
    );
  });

  it("says that Chat is switched off for the pool, and where to switch it on", async () => {
    changePool({ disabledKinds: { chat: true } });
    expect(await said()).toBe(
      'Chat is switched off for account pool "G1": switch it on in the pool\'s Advanced section (Admin, Accounts & Pools), or choose another pool.',
    );
  });

  it("says that the pool's account list can't be read, and only then", async () => {
    expect(await said()).toContain("No account in this chat's account pool can serve Claude models now.");
    damagePool("account_order_json");
    expect(await said()).toBe(
      'Could not read which accounts are in account pool "G1", so chats can\'t use it. Open the pool under Admin → Accounts & Pools to repair it and add its accounts again, or choose another pool.',
    );
  });

  it("says that what pays can't be read when the accounts or the pools can't be opened", async () => {
    const unread = () => {
      throw new Error("accounts");
    };
    expect(await said({}, {}, unread)).toBe(CHAT_PAYER_UNREAD);
    setRoutingDbPathForTests(process.env.PLAYER_ONE_STATE_DIR ?? "");
    expect(await said({ sessionPoolId: LOCAL_POOL_ID, sessionPoolAssignedBy: "operator" })).toBe(CHAT_PAYER_UNREAD);
  });
});

describe("a harness's chat whose pool was deleted", () => {
  it("sends a person to where that pool was set", async () => {
    deleteAccountPool(LOCAL_POOL_ID);
    expect(await said()).toBe(`${GONE} Open this chat's project, choose its pools again under Account pools and save.`);
    expect(await said({ sessionPoolId: "gone", sessionPoolAssignedBy: "operator" })).toBe(`${GONE} Start a new chat.`);
    // The harness its agent is set up on is the one whose pool pays, whichever the chat runs on.
    await setAgentHarness(defaultAgentHarnessRow(AGENT, "codex"));
    writeHarnessPoolRecord("codex", { accounts: [], poolId: "gone" });
    expect(await said(noProjectPool())).toBe(`${GONE} Choose another one for Codex on Admin, Harnesses.`);
    writeAgentPool(AGENT, "gone");
    expect(await said(noProjectPool())).toBe(`${GONE} Choose another one in the agent's settings (Account pool).`);
  });

  it("sends an agent on a harness with its own sign-in to a new chat, since it has no pool to choose", async () => {
    await setAgentHarness(defaultAgentHarnessRow(AGENT, "antigravity"));
    writeAgentPool(AGENT, "gone");
    expect(await said(noProjectPool())).toBe(
      `${GONE} In a new chat, choose Arc under Run on, pick another pool beside the model, then choose Claude Code.`,
    );
  });

  it("offers an ordinary agent's chat another pool, wherever the deleted one was set", async () => {
    deleteAccountPool(LOCAL_POOL_ID);
    expect(await said({ ordinaryAgentHarnessSession: true })).toBe(`${GONE} Pick another pool for this chat.`);
  });

  it("says so too in a chat set to an account a person named, which no pool holds now", async () => {
    deleteAccountPool(LOCAL_POOL_ID);
    const picked = { profileId: "anthropic:named", provider: "anthropic" };
    await expect(said({ picked })).rejects.toMatchObject({ status: 403, message: expect.stringContaining(GONE) });
    session.origin = "direct";
    await expect(said({ picked })).rejects.toMatchObject({ status: 403, message: NEUTRAL_STAYS });
  });
});

describe("a harness's chat with no pool set, on another harness than its agent's own", () => {
  it("names the list that pays, and how to get a pool", async () => {
    await setAgentHarness(defaultAgentHarnessRow(AGENT, "antigravity"));
    const answer = await said(noProjectPool());
    expect(answer).toContain(
      "No account in Antigravity CLI's account list or among Claude Code's own sign-ins in Default Pool can serve Claude models now. No account pool is set: in a new chat, choose Arc under Run on",
    );
  });
});

describe("a harness's chat whose reader may not see the accounts", () => {
  it.each([
    { who: "someone from outside", origin: "direct", cfg: {} },
    { who: "a sandboxed session with no turn held", origin: "operator", cfg: SANDBOXED },
  ])("tells $who neither the pool nor a page", async ({ origin, cfg }) => {
    session.origin = origin;
    expect(await said({}, cfg)).toBe(NEUTRAL);
    changePool({ disabledKinds: { chat: true } });
    expect(await said({}, cfg)).toBe(NEUTRAL);
    changePool({ disabledKinds: {}, allowedHarnesses: ["codex"] });
    expect(await said({}, cfg)).toBe(NEUTRAL);
    deleteAccountPool(LOCAL_POOL_ID);
    expect(await said({}, cfg)).toBe(NEUTRAL);
    getPlayerOneDb().exec("ALTER TABLE projects RENAME TO projects_away");
    expect(await said({}, cfg)).toBe(NEUTRAL);
    // The endpoint's own check, before any pool is opened, gives no reason either.
    const policy = resolveProxyCallerPolicy({ apiKeyId: "ak_wren", cfg, caller: callerOf() });
    expect(policy.unreadable).toBe(true);
    expect(policy.inferenceBlockReason).toBe(NEUTRAL);
  });
});
