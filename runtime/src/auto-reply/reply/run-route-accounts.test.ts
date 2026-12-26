import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const route = vi.hoisted(() => ({ now: {} as Record<string, unknown>, asked: [] as Array<Record<string, unknown>> }));

vi.mock("../../agents/agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/agent-scope.js")>()),
  resolveRunRoute: (params: Record<string, unknown>) => {
    route.asked.push(params);
    return route.now;
  },
}));
vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/store.js")>()),
  ensureAuthProfileStore: () => ({
    version: 1,
    profiles: Object.fromEntries(
      ["anthropic:a", "anthropic:b", "anthropic:c"].map((id) => [
        id,
        { type: "api_key", provider: "anthropic", key: "test" }, // secret-scan-ok -- inert test fixture
      ]),
    ),
  }),
}));

import { recheckAuthSingleStoreEnabled } from "../../agents/auth-profiles/paths.js";
import { writeAccountPool } from "../../agents/routing/pools-store.js";
import { REMOVED_ACCOUNT_ERROR_CODE } from "../../agents/routing/removed-account-refusal.js";
import { recordRemovedAccounts } from "../../agents/routing/removed-accounts.js";
import { setRoutingDbPathForTests } from "../../agents/routing/store.js";
import type { FollowupRun } from "./queue/types.js";
import { resolveRunAccounts } from "./run-route-accounts.js";

const run = (extra: Partial<FollowupRun["run"]> = {}) =>
  ({
    config: {},
    agentDir: "/tmp/agent",
    agentId: "main",
    sessionKey: "agent:main:telegram:direct:7",
    provider: "anthropic",
    model: "asked",
    primaryAllowedProfileIds: ["anthropic:queued"],
    routeAccount: { named: "anthropic:b" },
    routedAs: { messageChannel: "telegram", surface: "messaging" },
    ...extra,
  }) as FollowupRun["run"];

describe("the accounts of a run whose route names one", () => {
  let dir = "";

  beforeEach(() => {
    vi.stubEnv("PLAYER_ONE_AUTH_SINGLE_STORE", "1");
    recheckAuthSingleStoreEnabled();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "run-route-accounts-"));
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    for (const [id, accountOrder] of [
      ["before", ["anthropic:a", "anthropic:b"]],
      ["now", ["anthropic:c", "anthropic:b", "anthropic:a"]],
    ] as const) {
      writeAccountPool({
        id,
        name: id,
        isDefault: false,
        accountOrder: [...accountOrder],
        strategy: { kind: "inherit" },
      });
    }
    route.asked = [];
    route.now = {
      source: "default",
      primary: { provider: "anthropic", model: "asked" },
      primaryProfileId: "anthropic:b",
      fallbacks: ["openai/now"],
      poolId: "now",
    };
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    recheckAuthSingleStoreEnabled();
    setRoutingDbPathForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("are read from the route and the pool as they are when a queued message starts", () => {
    const pool = { poolId: "now", source: "session_explicit" } as const;
    expect(resolveRunAccounts(run({ poolId: "before" }), { resolvedPool: pool, poolId: "now" })).toEqual({
      primaryAllowedProfileIds: ["anthropic:b", "anthropic:c", "anthropic:a"],
      primaryAllowedInOrder: true,
      primaryRouteProfileId: "anthropic:b",
      fallbacks: ["openai/now"],
    });
    expect(route.asked[0]).toMatchObject({ resolvedPool: pool, routedAs: { messageChannel: "telegram" } });
  });

  it("don't tie a run on its channel's own model to the account the route names", () => {
    expect(resolveRunAccounts(run({ configuredModel: {} }))).not.toHaveProperty("primaryRouteProfileId");
  });

  it("start with the chat's own", () => {
    expect(
      resolveRunAccounts(run({ routeAccount: { named: "anthropic:b", own: "anthropic:a" } })).primaryAllowedProfileIds,
    ).toEqual(["anthropic:a", "anthropic:b", "anthropic:c"]);
  });

  it("leave out an own account the pool lost while the message waited", () => {
    writeAccountPool({
      id: "now",
      name: "now",
      isDefault: false,
      accountOrder: ["anthropic:c", "anthropic:b"],
      strategy: { kind: "inherit" },
    });
    expect(
      resolveRunAccounts(run({ routeAccount: { named: "anthropic:b", own: "anthropic:a" } })).primaryAllowedProfileIds,
    ).toEqual(["anthropic:b", "anthropic:c"]);
  });

  it("stay as they were queued once the route leads with another model, and for a run without one", () => {
    route.now = { ...route.now, primary: { provider: "openai", model: "other" } };
    expect(resolveRunAccounts(run())).toEqual({ primaryAllowedProfileIds: ["anthropic:queued"] });
    expect(resolveRunAccounts(run({ routeAccount: undefined }))).toEqual({
      primaryAllowedProfileIds: ["anthropic:queued"],
    });
  });

  it("are none, with the route's own reason, once the route stops on a removed account", () => {
    route.now = { source: "none", fallbacks: [], removedAccountRefused: true, reason: "Edit the default chain." };
    for (const routeAccount of [{ named: "anthropic:b" }, { named: "anthropic:b", own: "anthropic:a" }]) {
      expect(() => resolveRunAccounts(run({ routeAccount }))).toThrow(
        expect.objectContaining({ message: "Edit the default chain.", code: REMOVED_ACCOUNT_ERROR_CODE }),
      );
    }
  });

  it("are none once the route left the run's model and the account it named was removed in Arc", () => {
    route.now = { ...route.now, primary: { provider: "openai", model: "other" } };
    const queued = { primaryAllowedProfileIds: ["anthropic:queued"] };
    const waiting = (own?: string) => run({ routeAccount: { named: "anthropic:gone", ...(own ? { own } : {}) } });
    recordRemovedAccounts(["anthropic:gone"], "router-dropped");
    expect(resolveRunAccounts(waiting())).toEqual(queued);

    recordRemovedAccounts(["anthropic:gone"], "operator");
    for (const own of [undefined, "anthropic:gone"]) {
      expect(() => resolveRunAccounts(waiting(own))).toThrow(
        expect.objectContaining({ code: REMOVED_ACCOUNT_ERROR_CODE }),
      );
    }
    // The chat's own account answers alone: no other account or model does when it can't.
    expect(resolveRunAccounts(waiting("anthropic:a"))).toEqual({
      primaryAllowedProfileIds: ["anthropic:a"],
      primaryRouteProfileId: "anthropic:gone",
      fallbacks: [],
    });
  });

  it("are none once the route lists the run's model without an account and the one it named was removed in Arc", () => {
    route.now = { ...route.now, primaryProfileId: undefined };
    const waiting = run({ routeAccount: { named: "anthropic:gone" } });
    expect(resolveRunAccounts(waiting)).toEqual({ primaryAllowedProfileIds: ["anthropic:queued"] });

    recordRemovedAccounts(["anthropic:gone"], "operator");
    expect(() => resolveRunAccounts(waiting)).toThrow(expect.objectContaining({ code: REMOVED_ACCOUNT_ERROR_CODE }));
  });

  it("don't go on with an own account outside the run's pool when the one the route named was removed", () => {
    route.now = { ...route.now, primary: { provider: "openai", model: "other" } };
    recordRemovedAccounts(["anthropic:gone"], "operator");
    const waiting = run({ routeAccount: { named: "anthropic:gone", own: "anthropic:c" } });
    const inPoolOf = (poolId: string) => ({ poolId, resolvedPool: { poolId, source: "session_explicit" } }) as const;

    expect(resolveRunAccounts(waiting, inPoolOf("now"))).toEqual({
      primaryAllowedProfileIds: ["anthropic:c"],
      primaryRouteProfileId: "anthropic:gone",
      fallbacks: [],
    });
    expect(() => resolveRunAccounts(waiting, inPoolOf("before"))).toThrow(
      expect.objectContaining({ code: REMOVED_ACCOUNT_ERROR_CODE }),
    );
  });

  it.each(["now", undefined])(
    "are the ones the route names now when it replaced the removed one, in pool %s",
    (poolId) => {
      route.now = { ...route.now, poolId };
      recordRemovedAccounts(["anthropic:gone"], "operator");
      for (const own of [undefined, "anthropic:gone"]) {
        const accounts = resolveRunAccounts(
          run({ routeAccount: { named: "anthropic:gone", ...(own ? { own } : {}) } }),
        ).primaryAllowedProfileIds;
        expect(accounts?.[0]).toBe("anthropic:b");
        expect(accounts).not.toContain("anthropic:gone");
      }
    },
  );

  it("don't stop a run on its channel's own model, or on a route with no model for another reason", () => {
    const queued = { primaryAllowedProfileIds: ["anthropic:queued"] };
    route.now = { source: "none", fallbacks: [], removedAccountRefused: true, reason: "Edit the default chain." };
    expect(resolveRunAccounts(run({ configuredModel: {} }))).toEqual(queued);
    route.now = { source: "none", fallbacks: [], reason: "No model." };
    expect(resolveRunAccounts(run())).toEqual(queued);
  });
});
