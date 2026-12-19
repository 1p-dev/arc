/**
 * Two projects on two pools, for tests of which pool a started session pays from.
 *
 * Player One keeps the Default Pool; the G1 project names the `g1` pool as its default. The pools hold different accounts,
 * so a test names the account that must serve a session and the account that must not, and asserts BOTH: a session in
 * the G1 project resolves to an order that contains the `g1` account (a vacuous "not Default" would pass for a pool that
 * resolved to nothing) and none of the Default Pool's.
 *
 * Real stores throughout: the projects and session filing in a temporary `1p.db`, the pools in a temporary routing
 * store. Call `setUp()` in `beforeEach` and `tearDown()` in `afterEach`.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recheckAuthSingleStoreEnabled } from "../../src/agents/auth-profiles/paths.js";
import { resolveActivePoolForContext } from "../../src/agents/routing/active-pool.js";
import { DEFAULT_ACCOUNT_POOL_ID, writeAccountPool } from "../../src/agents/routing/pools-store.js";
import { closeRoutingStore } from "../../src/agents/routing/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../src/player-one-db/database.js";
import { createProject, getSessionProjectId, setSystemAgentIds } from "../../src/projects/store.js";

export const DEFAULT_POOL_ACCOUNT = "anthropic:via:cliproxy:a1";
export const LOCAL_POOL_ACCOUNT = "anthropic:via:cliproxy:a2";
export const LOCAL_POOL_ID = "g1";

export type ProjectPoolFixture = {
  playerOneProjectId: string;
  pooledProjectId: string;
  /** The accounts of the pool a session in this chat's project pays from, as its turns resolve it. */
  accountsFor: (sessionKey: string, agentId?: string) => string[];
  /** The pool id a session resolves to. */
  poolFor: (sessionKey: string, agentId?: string) => string;
  setUp: () => void;
  tearDown: () => void;
};

export function createProjectPoolFixture(): ProjectPoolFixture {
  let directory = "";
  let previousStateDir: string | undefined;
  let previousSingleStore: string | undefined;
  const fixture: ProjectPoolFixture = {
    playerOneProjectId: "",
    pooledProjectId: "",
    poolFor(sessionKey, agentId = "main") {
      return resolveActivePoolForContext({ agentId, projectId: getSessionProjectId(sessionKey) }).poolId;
    },
    accountsFor(sessionKey, agentId = "main") {
      const resolved = resolveActivePoolForContext({ agentId, projectId: getSessionProjectId(sessionKey) });
      return [...(resolved.pool?.accountOrder ?? [])];
    },
    setUp() {
      previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
      previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
      directory = mkdtempSync(join(tmpdir(), "starter-project-pools-"));
      process.env.PLAYER_ONE_STATE_DIR = directory;
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
      recheckAuthSingleStoreEnabled();
      setPlayerOneDbPathForTests(join(directory, "1p.db"));
      closeRoutingStore();
      setSystemAgentIds([]);
      writeAccountPool({
        id: DEFAULT_ACCOUNT_POOL_ID,
        name: "Default Pool",
        isDefault: true,
        accountOrder: [DEFAULT_POOL_ACCOUNT],
        strategy: { kind: "inherit" },
      });
      writeAccountPool({
        id: LOCAL_POOL_ID,
        name: "G1",
        isDefault: false,
        accountOrder: [LOCAL_POOL_ACCOUNT],
        strategy: { kind: "inherit" },
      });
      fixture.playerOneProjectId = createProject({ name: "Player One" }).id;
      fixture.pooledProjectId = createProject({
        name: "G1 Project",
        defaultPoolId: LOCAL_POOL_ID,
        allowedPools: [LOCAL_POOL_ID],
      }).id;
    },
    tearDown() {
      closeRoutingStore();
      closePlayerOneDb();
      setPlayerOneDbPathForTests(null);
      setSystemAgentIds([]);
      if (previousStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
      }
      if (previousSingleStore === undefined) {
        delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
      } else {
        process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
      }
      recheckAuthSingleStoreEnabled();
      rmSync(directory, { recursive: true, force: true });
    },
  };
  return fixture;
}
