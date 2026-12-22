/**
 * The pool a one-shot model run made for a chat pays from is the chat's own.
 *
 * Real project and routing stores. A chat in the G1 project resolves to the `g1` pool, a chat in Player One or in no project
 * to no pool (the fenced Default). The project's pools are the fence (D-1219, rule 3 in `session-pool-rule.ts`): an
 * agent's own pool wins over the project's default only when it is among the project's allowed pools, and applies as
 * it is in a project with no pool settings.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProjectPoolFixture, LOCAL_POOL_ID } from "../../../test/helpers/project-pools.js";
import { createProject, setSessionProjectId } from "../../projects/store.js";
import { DEFAULT_ACCOUNT_POOL_ID, writeAgentPool } from "./pools-store.js";
import { resolveSessionPoolIdForSideRun } from "./session-side-run-pool.js";

const pools = createProjectPoolFixture();
beforeEach(() => pools.setUp());
afterEach(() => pools.tearDown());

const none = () => undefined;
const deps = { readSessionPool: none };

describe("resolveSessionPoolIdForSideRun", () => {
  it("is the Local pool for a G1-project chat", () => {
    setSessionProjectId("agent:main:chat", pools.pooledProjectId);
    expect(resolveSessionPoolIdForSideRun({ sessionKey: "agent:main:chat", agentId: "main" }, deps)).toBe(
      LOCAL_POOL_ID,
    );
  });

  it("is no pool for a Player One chat and for a chat in no project", () => {
    setSessionProjectId("agent:main:chat", pools.playerOneProjectId);
    expect(resolveSessionPoolIdForSideRun({ sessionKey: "agent:main:chat", agentId: "main" }, deps)).toBeUndefined();
    expect(resolveSessionPoolIdForSideRun({ sessionKey: "agent:main:unfiled", agentId: "main" }, deps)).toBeUndefined();
  });

  it("is no pool when no chat is named", () => {
    expect(resolveSessionPoolIdForSideRun({}, deps)).toBeUndefined();
  });

  it("honours a pool pinned on the chat itself over its project's", () => {
    setSessionProjectId("agent:main:chat", pools.pooledProjectId);
    const pinned = { readSessionPool: () => ({ poolId: "default", poolAssignedBy: "operator" as const }) };
    expect(resolveSessionPoolIdForSideRun({ sessionKey: "agent:main:chat", agentId: "main" }, pinned)).toBe("default");
  });

  it("ignores an agent's own pool outside its chat's project's allowed pools: the project's pool pays", () => {
    writeAgentPool("pinned", DEFAULT_ACCOUNT_POOL_ID);
    setSessionProjectId("agent:pinned:chat", pools.pooledProjectId);
    expect(resolveSessionPoolIdForSideRun({ sessionKey: "agent:pinned:chat", agentId: "pinned" }, deps)).toBe(
      LOCAL_POOL_ID,
    );
  });

  it("keeps an agent's own pool over its project's default when the project allows it", () => {
    const both = createProject({
      name: "Both pools",
      defaultPoolId: LOCAL_POOL_ID,
      allowedPools: [LOCAL_POOL_ID, DEFAULT_ACCOUNT_POOL_ID],
    }).id;
    writeAgentPool("pinned", DEFAULT_ACCOUNT_POOL_ID);
    setSessionProjectId("agent:pinned:chat", both);
    // The agent's own Default Pool wins over the project's `g1` default, so the run carries it.
    expect(resolveSessionPoolIdForSideRun({ sessionKey: "agent:pinned:chat", agentId: "pinned" }, deps)).toBe(
      DEFAULT_ACCOUNT_POOL_ID,
    );
    writeAgentPool("local", LOCAL_POOL_ID);
    setSessionProjectId("agent:local:chat", both);
    expect(resolveSessionPoolIdForSideRun({ sessionKey: "agent:local:chat", agentId: "local" }, deps)).toBe(
      LOCAL_POOL_ID,
    );
  });

  it("keeps an agent's own pool in a project with no pool settings", () => {
    writeAgentPool("local", LOCAL_POOL_ID);
    setSessionProjectId("agent:local:chat", pools.playerOneProjectId);
    expect(resolveSessionPoolIdForSideRun({ sessionKey: "agent:local:chat", agentId: "local" }, deps)).toBe(
      LOCAL_POOL_ID,
    );
  });
});
