/**
 * What is handed on for a chat whose account pools cannot be read: never the Default Pool's id, which would let it pay,
 * but the id that refuses every stored account, or a refusal. Real project and routing stores.
 */
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProjectPoolFixture, LOCAL_POOL_ID } from "../../../test/helpers/project-pools.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { readProjectPoolPolicyStrict } from "../../projects/pool-read.js";
import { setSessionProjectId } from "../../projects/store.js";
import { withTurnPool } from "../turn-use-context-of-run.js";
import { effectiveTurnUseContext } from "../turn-use-scope.js";
import { createHelperModelChooser, resolveHelperPoolScope, withHelperPoolScope } from "./helper-model.runtime.js";
import { resolveLiveSessionPoolId } from "./live-session-pool.js";
import { ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL } from "./pool-fence-seen.js";
import { DEFAULT_ACCOUNT_POOL_ID, UNREADABLE_ACCOUNT_POOL_ID } from "./pools-store.js";
import { resolveTurnPoolIdOfSession } from "./session-pool-scope.js";
import { resolveSessionPoolIdForSideRun } from "./session-side-run-pool.js";

const CHAT = "agent:main:chat";
const pools = createProjectPoolFixture();
let config: PlayerOneConfig;

const storeAllowedPools = (raw: string) =>
  getPlayerOneDb().prepare("UPDATE projects SET allowed_pools_json = ? WHERE id = ?").run(raw, pools.pooledProjectId);

beforeEach(() => {
  pools.setUp();
  const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? "";
  setSessionsDbPathForTests(join(stateDir, "sessions.db"));
  config = { session: { store: join(stateDir, "sessions.json") } } as PlayerOneConfig;
  setSessionProjectId(CHAT, pools.pooledProjectId);
});

afterEach(() => {
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  pools.tearDown();
});

describe("a project's stored allowed pools", () => {
  it.each(["[", "{}", '"g1"', "7", "null", "[1]", '["g1", 1]', '["g1", ""]', '["../g1"]'])(
    "read as unavailable, not as no list, when they are %s",
    (raw) => {
      storeAllowedPools(raw);
      expect(readProjectPoolPolicyStrict(pools.pooledProjectId).status).toBe("unavailable");
    },
  );

  it("read as saved when they are a list of pool ids", () => {
    storeAllowedPools('["G1", "default", "g1"]');
    expect(readProjectPoolPolicyStrict(pools.pooledProjectId)).toEqual({
      status: "present",
      defaultPoolId: LOCAL_POOL_ID,
      allowedPools: [LOCAL_POOL_ID, DEFAULT_ACCOUNT_POOL_ID],
    });
  });
});

describe("a chat whose pools can be read", () => {
  it("hands its own pool on", () => {
    expect(resolveTurnPoolIdOfSession({ sessionKey: CHAT, config })).toBe(LOCAL_POOL_ID);
    expect(resolveHelperPoolScope({ agentId: "main", sessionKey: CHAT, config }).poolId).toBe(LOCAL_POOL_ID);
  });

  it("hands on the Default Pool where the project has no pool settings", () => {
    setSessionProjectId(CHAT, pools.playerOneProjectId);
    expect(resolveTurnPoolIdOfSession({ sessionKey: CHAT, config })).toBe(DEFAULT_ACCOUNT_POOL_ID);
    expect(resolveHelperPoolScope({ agentId: "main", sessionKey: CHAT, config }).poolId).toBeUndefined();
  });
});

describe.each([
  ["the project's allowed pools are damaged", () => void storeAllowedPools("[")],
  ["the project's allowed pools are not a list", () => void storeAllowedPools("{}")],
  ["the chat's project cannot be read", () => getPlayerOneDb().exec("DROP TABLE session_projects")],
])("while %s", (_label, damage) => {
  beforeEach(() => damage());

  it("a turn's side calls carry the id that refuses every stored account", () => {
    expect(resolveTurnPoolIdOfSession({ sessionKey: CHAT, config })).toBe(UNREADABLE_ACCOUNT_POOL_ID);
    expect(withTurnPool({ unattended: false, outside: false }, CHAT).poolId).toBe(UNREADABLE_ACCOUNT_POOL_ID);
  });

  it("a tool's own model run is refused", () => {
    expect(() =>
      resolveSessionPoolIdForSideRun({ sessionKey: CHAT, agentId: "main" }, { readSessionPool: () => undefined }),
    ).toThrow(ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL);
  });

  it("a helper job has no model, and says why", () => {
    const ctx = { agentId: "main", sessionKey: CHAT, config, modelProvider: "anthropic", modelId: "claude-opus-5-5" };
    const chooser = createHelperModelChooser(ctx, { scope: "search-ranking", label: "search ranking" });
    expect(chooser.choose()).toBeNull();
    expect(chooser.chooseChatFallback?.()).toBeNull();
    expect(chooser.noModelReason()).toBe(ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL);
    withHelperPoolScope(ctx, () => {
      expect(effectiveTurnUseContext(undefined).poolId).toBe(UNREADABLE_ACCOUNT_POOL_ID);
    });
  });

  it("an agent's own model switch does not move the turn to the Default Pool", () => {
    const entry = { sessionId: "s-1", updatedAt: 1, poolId: LOCAL_POOL_ID, poolAssignedBy: "agent" as const };
    expect(
      resolveLiveSessionPoolId(
        { storePath: "unused", sessionKey: CHAT, agentId: "main", fallbackPoolId: LOCAL_POOL_ID },
        { readSessionEntry: () => entry },
      ),
    ).toBe(UNREADABLE_ACCOUNT_POOL_ID);
  });
});
