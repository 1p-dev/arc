/**
 * The routing tool's Simulate names the deciding level (the routing experience,
 * lane 8a): each model of the chain carries how it bills and the level that
 * decided its place, and a row the router passed over for the rule names the
 * level that kept it out. Both are the runtime's answers (`routing.test` and
 * `models.list`), joined by the row's key; a row passed over for a reason of its
 * own (not connected) is left as the router said it. The loopback gateway is
 * faked.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useFixtureCatalogue } from "../../../test/helpers/models.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createProject } from "../../projects/store.js";

const mockSimulateAnswer = vi.hoisted(() => ({
  lastRoutingTestParams: undefined as Record<string, unknown> | undefined,
  current: {
    route: { primary: { provider: "fx-route", model: "alpha" }, fallbacks: ["fx-route/beta[high]"] } as {
      primary?: { provider: string; model: string };
      primaryProfileId?: string;
      fallbacks?: string[];
    },
    effort: [] as Array<Record<string, unknown>>,
    passedOver: [
      { ref: "fx-route/gamma", reason: "account_not_routable", why: "kept out" },
      { ref: "fx-route/delta", reason: "model_not_routable", why: "blocked" },
      { ref: "fx-route/omega", reason: "operator_ignored", why: "ignored" },
      { ref: "fx-elsewhere/eta", reason: "provider_not_connected", why: "not connected" },
      { ref: "fx-route/theta", reason: "provider_not_connected", why: "not connected" },
    ],
  },
}));

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({
      request: async (method: string, params?: Record<string, unknown>) => {
        if (method === "routing.test") {
          mockSimulateAnswer.lastRoutingTestParams = params;
          return mockSimulateAnswer.current;
        }
        if (method === "models.list") {
          return {
            models: [
              { provider: "fx-route", id: "alpha", billing: "in_your_plan", decidedBy: "nothing" },
              { provider: "fx-route", id: "beta", billing: "pay_per_use", decidedBy: "allowed" },
              { provider: "fx-route", id: "gamma", billing: "pay_per_use", decidedBy: "account" },
              { provider: "fx-route", id: "delta", billing: "pay_per_use", decidedBy: "blocked" },
              { provider: "fx-route", id: "omega", billing: "pay_per_use", decidedBy: "off" },
              { provider: "fx-elsewhere", id: "eta", billing: "pay_per_use", decidedBy: "nothing" },
              { provider: "fx-route", id: "theta", billing: "pay_per_use", decidedBy: "account" },
            ],
          };
        }
        return {};
      },
    }),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));

useFixtureCatalogue();

const { createRoutingTool } = await import("./routing.js");

async function simulate(extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  return await (
    createRoutingTool({ sessionKey: "agent:main:chat-1" }).execute as (
      id: string,
      params: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>
  )("call", { action: "simulate", surface: "ui", ...extra });
}

describe("routing simulate: the deciding level", () => {
  it("gives each model of the chain its phrase and the level that decided its place", async () => {
    const result = await simulate();
    expect(result.rows).toEqual([
      {
        model: "fx-route/alpha",
        decidedBy: "nothing",
        decided: "used automatically: it follows its account",
        billing: "In your plan",
      },
      {
        model: "fx-route/beta[high]",
        decidedBy: "allowed",
        decided: "used automatically: the operator switched this one model on for the kind",
        billing: "Pay per use",
      },
    ]);
  });

  it("names the level that kept each passed-over row out, from the router's own reason, and leaves a row passed over for its own reason as it was", async () => {
    const passed = (await simulate()).passedOver as Array<Record<string, unknown>>;
    expect(passed.map((row) => [row.ref, row.reason, row.decidedBy, row.billing])).toEqual([
      ["fx-route/gamma", "account_not_routable", "account", "Pay per use"],
      ["fx-route/delta", "model_not_routable", "blocked", "Pay per use"],
      ["fx-route/omega", "operator_ignored", "off", "Pay per use"],
      ["fx-elsewhere/eta", "provider_not_connected", undefined, undefined],
      // Kept out by its account as well, but passed over for not being connected: the router's reason is the one said.
      ["fx-route/theta", "provider_not_connected", undefined, undefined],
    ]);
    expect(passed[3]).toEqual({ ref: "fx-elsewhere/eta", reason: "provider_not_connected", why: "not connected" });
  });

  it("preserves @profileId on chainRows and resolves deciding level + billing cleanly for @profile entries", async () => {
    const prev = mockSimulateAnswer.current;
    try {
      const profileA8 = "fx-route:via:cliproxy:a8";
      const profileA2 = "fx-route:via:cliproxy:a2";
      mockSimulateAnswer.current = {
        route: {
          primary: { provider: "fx-route", model: "alpha" },
          primaryProfileId: profileA8,
          fallbacks: [`fx-route/alpha@${profileA2}`, `fx-route/beta@${profileA8}`],
        },
        effort: [
          { model: `fx-route/alpha@${profileA8}`, level: "high", source: "entry" },
          { model: `fx-route/alpha@${profileA2}`, level: "high", source: "entry" },
          { model: `fx-route/beta@${profileA8}`, level: "medium", source: "entry" },
        ],
        passedOver: [],
      };
      const result = await simulate();
      expect(result.rows).toEqual([
        {
          model: `fx-route/alpha@${profileA8}`,
          decidedBy: "nothing",
          decided: "used automatically: it follows its account",
          billing: "In your plan",
        },
        {
          model: `fx-route/alpha@${profileA2}`,
          decidedBy: "nothing",
          decided: "used automatically: it follows its account",
          billing: "In your plan",
        },
        {
          model: `fx-route/beta@${profileA8}`,
          decidedBy: "allowed",
          decided: "used automatically: the operator switched this one model on for the kind",
          billing: "Pay per use",
        },
      ]);
      expect(result.effort).toEqual(mockSimulateAnswer.current.effort);
    } finally {
      mockSimulateAnswer.current = prev;
    }
  });

  describe("projectId resolution on simulate", () => {
    const tempDirs: string[] = [];

    afterEach(() => {
      closePlayerOneDb();
      setPlayerOneDbPathForTests(null);
      for (const dir of tempDirs.splice(0)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("resolves projectId by exact name or id and forwards it into routing.test context", async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "routing-simulate-project-"));
      tempDirs.push(tmp);
      setPlayerOneDbPathForTests(path.join(tmp, "1p.db"));

      const project = createProject({ name: "Example Org" });

      mockSimulateAnswer.lastRoutingTestParams = undefined;
      const byName = await simulate({ agentId: "local-lead", projectId: "Example Org" });
      expect(byName.status).toBe("ok");
      expect(mockSimulateAnswer.lastRoutingTestParams).toEqual({
        context: expect.objectContaining({ agentId: "local-lead", projectId: project.id }),
      });

      mockSimulateAnswer.lastRoutingTestParams = undefined;
      const byId = await simulate({ agentId: "local-lead", projectId: project.id });
      expect(byId.status).toBe("ok");
      expect(mockSimulateAnswer.lastRoutingTestParams).toEqual({
        context: expect.objectContaining({ agentId: "local-lead", projectId: project.id }),
      });

      const missing = await simulate({ agentId: "local-lead", projectId: "Does Not Exist" });
      expect(missing).toMatchObject({ status: "error", error: "not_found" });
    });

    it("drops caller-supplied poolId, resolvedPool, and session pool provenance before calling routing.test", async () => {
      mockSimulateAnswer.lastRoutingTestParams = undefined;
      const res = await simulate({
        agentId: "local-lead",
        poolId: "pool-outside",
        resolvedPool: { poolId: "pool-outside", source: "session_explicit" },
        sessionPoolAssignedBy: "operator",
        sessionPoolInheritedFromOperator: true,
      });
      expect(res.status).toBe("ok");
      const sentContext = (
        mockSimulateAnswer.lastRoutingTestParams as { context?: Record<string, unknown> } | undefined
      )?.context;
      expect(sentContext).toBeDefined();
      expect(sentContext?.poolId).toBeUndefined();
      expect(sentContext?.resolvedPool).toBeUndefined();
      expect(sentContext?.sessionPoolAssignedBy).toBeUndefined();
      expect(sentContext?.sessionPoolInheritedFromOperator).toBeUndefined();
    });
  });
});
