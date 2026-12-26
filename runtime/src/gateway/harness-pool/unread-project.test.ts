/**
 * A coding-harness chat whose project cannot be read: every door that asks which pool pays for it is told that nobody
 * knows, and none takes the Default Project's pool in its place. Real project, routing and session stores.
 */
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProjectPoolFixture, LOCAL_POOL_ID } from "../../../test/helpers/project-pools.js";
import { checkHarnessSessionPoolAllowed } from "../../acp/control-plane/harness-endpoint.runtime.js";
import { openHarnessAgentChat } from "../../agents/agent-harness/open-chat.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../../agents/agent-harness/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { CHAT_PAYER_UNREAD, HARNESS_POOLS_UNREADABLE_REFUSAL } from "../../canon/account-pools-unreadable.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { readSessionProjectId } from "../../projects/pool-read.js";
import { setSessionProjectId } from "../../projects/store.js";
import { resolveHarnessCaller } from "./caller.js";
import { resolveEffectiveHarnessPool, resolveHarnessScopeForSession } from "./effective-pool.js";
import { readEffectiveHarnessPoolForSession } from "./overview.js";
import { harnessPoolRoutingAccount } from "./plan-account.js";
import { openHarnessPool } from "./pool.js";

const AGENT = "wren";
const CHAT = `agent:${AGENT}:acp:11111111-2222-4333-8444-555555555555`;
const STORE: AuthProfileStore = { version: 1, profiles: {} };
const pools = createProjectPoolFixture();

const loseProjects = () => getPlayerOneDb().exec("DROP TABLE session_projects");

/** The pool a request of the chat is served from. Its key was made while the chat was in another project. */
function poolOfRequest() {
  const caller = resolveHarnessCaller("ak_wren", {
    seatOf: () => ({
      keyId: "ak_wren",
      claimId: `harness-session:${CHAT}`,
      resource: "harness:claude",
      sessionKey: CHAT,
      agentId: AGENT,
      projectId: pools.playerOneProjectId,
      vaultItemId: "",
      createdAt: 1,
      expiresAt: 9e12,
    }),
    entryOf: () => ({ sessionId: "s-1", updatedAt: 1, acp: { agent: "claude" } as never }),
    projectOf: readSessionProjectId,
  });
  return openHarnessPool({ apiKeyId: "ak_wren", provider: "anthropic", caller, store: () => STORE });
}

const planAccount = () =>
  harnessPoolRoutingAccount({
    harness: "claude",
    sessionKey: CHAT,
    store: STORE,
    readProviders: () => ["anthropic"],
    familyHarnessesOf: () => ["claude"],
  });

beforeEach(async () => {
  pools.setUp();
  setSessionsDbPathForTests(join(process.env.PLAYER_ONE_STATE_DIR ?? "", "sessions.db"));
  await setAgentHarness(defaultAgentHarnessRow(AGENT, "claude"));
  setSessionProjectId(CHAT, pools.pooledProjectId);
});

afterEach(() => {
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  pools.tearDown();
});

describe("a harness chat whose project can be read", () => {
  it("is on its project's pool at every door", async () => {
    expect(readEffectiveHarnessPoolForSession({ sessionKey: CHAT, harness: "claude", store: STORE })).toMatchObject({
      projectId: pools.pooledProjectId,
      source: "project",
      poolId: LOCAL_POOL_ID,
      unreadable: false,
    });
    expect(await checkHarnessSessionPoolAllowed({ harness: "claude", cfg: {}, sessionKey: CHAT })).toEqual({
      ok: true,
    });
    expect(planAccount()).toBe("no-account");
    expect(poolOfRequest()).toMatchObject({ walkOptions: { poolId: LOCAL_POOL_ID } });
    expect(poolOfRequest().noAccountWhy).toBeUndefined();
  });
});

describe("a harness chat whose project cannot be read", () => {
  beforeEach(() => {
    loseProjects();
  });

  it("is shown with no pool and no project, as unreadable", () => {
    expect(readEffectiveHarnessPoolForSession({ sessionKey: CHAT, harness: "claude", store: STORE })).toEqual({
      sessionKey: CHAT,
      harness: "claude",
      projectId: null,
      source: "project",
      poolId: null,
      poolName: null,
      unreadable: true,
    });
  });

  it("starts nothing, and says why", async () => {
    const initialize = vi.fn(async () => {});
    expect(
      await openHarnessAgentChat(
        { cfg: {}, sessionKey: CHAT, readEntry: () => undefined, byPerson: true },
        { initialize, store: STORE },
      ),
    ).toMatchObject({ kind: "refused", message: HARNESS_POOLS_UNREADABLE_REFUSAL });
    expect(initialize).not.toHaveBeenCalled();
  });

  it.each(["claude", "antigravity"])(
    "is refused by the check before a %s session starts or resumes",
    async (harness) => {
      expect(await checkHarnessSessionPoolAllowed({ harness, cfg: {}, sessionKey: CHAT })).toMatchObject({
        ok: false,
        code: "pool_unreadable",
      });
    },
  );

  it("has no account planned for it", () => {
    expect(planAccount).toThrow(/unreadable/u);
  });

  it("has no request served, not from the project its key was made in either", () => {
    const { noAccountWhy, walkOptions } = poolOfRequest();
    const { poolId, listed } = walkOptions;
    expect(noAccountWhy).toBe(CHAT_PAYER_UNREAD);
    expect(listed).toEqual([]);
    expect([LOCAL_POOL_ID, "default"]).not.toContain(poolId);
  });

  it("stays on a pool the operator picked for it, which no project decides", () => {
    const scope = resolveHarnessScopeForSession({
      sessionKey: CHAT,
      sessionPoolId: LOCAL_POOL_ID,
      sessionPoolAssignedBy: "operator",
    });
    expect(resolveEffectiveHarnessPool({ harness: "claude", scope, store: STORE })).toMatchObject({
      unreadable: false,
      source: "session",
      poolId: LOCAL_POOL_ID,
    });
  });
});
