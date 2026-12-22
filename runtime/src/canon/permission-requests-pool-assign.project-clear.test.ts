/**
 * The approval card's question when an agent asks to clear a project's pools
 * says what then happens under the pool rule (`effectiveAllowedPoolsForProject`,
 * Rule 4 in `agents/routing/session-pool-rule.ts`), not the old "inherit Default
 * Pool".
 */
import { describe, expect, it } from "vitest";
import { describePoolAssignChangeAsked, type PoolAssignRequestChange } from "./permission-requests-pool-assign.js";

function projectChange(fields: Partial<PoolAssignRequestChange>): PoolAssignRequestChange {
  return {
    kind: "pool-assign",
    poolId: "default",
    poolName: "Default Pool",
    payerSummary: "Default Pool (instance default accounts)",
    targetKind: "project",
    targetId: "proj-studio",
    projectId: "proj-studio",
    projectName: "Studio Work",
    coversChildren: false,
    ...fields,
  };
}

describe("the card for clearing a project's pools", () => {
  it("says the project's chats then use the first allowed pool, or the Default Pool with no list", () => {
    expect(describePoolAssignChangeAsked(projectChange({ defaultPoolId: null }))).toBe(
      "clear project Studio Work's default account pool (its chats then use the first allowed pool, or the Default Pool if there is no list)",
    );
  });

  it("says only the project's default pool is then allowed, or the Default Pool if it has none", () => {
    expect(describePoolAssignChangeAsked(projectChange({ allowedPools: null }))).toBe(
      "clear project Studio Work's allowed account pools (only the project's default pool is then allowed, or the Default Pool if it has none)",
    );
  });

  it("says both when both are cleared in one request", () => {
    expect(describePoolAssignChangeAsked(projectChange({ defaultPoolId: null, allowedPools: null }))).toBe(
      "clear project Studio Work's default account pool (its chats then use the first allowed pool, or the Default Pool if there is no list) " +
        "and clear allowed pools (only the project's default pool is then allowed, or the Default Pool if it has none)",
    );
  });
});
