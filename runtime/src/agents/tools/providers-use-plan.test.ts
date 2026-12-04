// `providers` action=use_plan (A-1201-11): the agent's "Use this plan". The operator removed the plan on purpose, so
// the first call asks to confirm and changes nothing; only the confirmed call, bound to that plan id, calls
// `providers.plans.use`. A token for another plan, or one already spent, is refused.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfirmTokensForTest } from "../confirm/tokens.js";

const record = vi.hoisted(() => ({ recordConfirmedCall: vi.fn(async () => {}) }));
vi.mock("../confirm/record.js", () => record);

const { executeUsePlan } = await import("./providers-use-plan.js");
const { createProvidersTool } = await import("./providers.js");

const CTX = { sessionKey: "agent:main:main", runId: "run-1" };

function gateway() {
  const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === "providers.plans.use") {
      return {
        status: "ok",
        plans: [{ id: params.planId, account: "connected" }],
        added: [params.planId],
        removed: [],
        rotated: [],
      };
    }
    return {};
  });
  return {
    client: { request } as never,
    uses: () => request.mock.calls.filter(([method]) => method === "providers.plans.use"),
  };
}

type Answer = Record<string, unknown>;
const tokenOf = (answer: Answer) => /confirm: "(confirm-[^"]+)"/.exec(String(answer.message))?.[1];

beforeEach(() => {
  clearConfirmTokensForTest();
  record.recordConfirmedCall.mockClear();
});

describe("providers action=use_plan", () => {
  it("asks first, saying it brings Player One AI back on that plan, then calls on the confirmed call", async () => {
    const gw = gateway();
    const params = { action: "use_plan", planId: "trial" };
    const asked = (await executeUsePlan(params, CTX, gw.client)) as Answer;
    expect(asked.error).toBe("confirm_required");
    expect(String(asked.message)).toContain("bring Player One AI back on the plan trial");
    expect(gw.uses()).toHaveLength(0);

    const done = (await executeUsePlan(
      { ...params, confirm: tokenOf(asked), reason: "the operator wants the trial back" },
      CTX,
      gw.client,
    )) as Answer;
    expect(done.status).toBe("ok");
    expect(done.check).toMatchObject({ status: "ok", added: ["trial"] });
    expect(gw.uses()).toEqual([["providers.plans.use", { planId: "trial" }]]);
    expect(record.recordConfirmedCall).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "providers:use-plan", reason: "the operator wants the trial back" }),
    );
  });

  it("refuses another plan's token and a spent one, calling nothing", async () => {
    const gw = gateway();
    const asked = (await executeUsePlan({ action: "use_plan", planId: "trial" }, CTX, gw.client)) as Answer;
    const issued = tokenOf(asked);

    const other = (await executeUsePlan(
      { action: "use_plan", planId: "pro", confirm: issued, reason: "x" },
      CTX,
      gw.client,
    )) as Answer;
    expect(other.error).toBe("confirm_required");
    expect(gw.uses()).toHaveLength(0);

    const params = { action: "use_plan", planId: "trial" };
    const fresh = tokenOf((await executeUsePlan(params, CTX, gw.client)) as Answer);
    await executeUsePlan({ ...params, confirm: fresh, reason: "x" }, CTX, gw.client);
    expect(gw.uses()).toHaveLength(1);
    const again = (await executeUsePlan({ ...params, confirm: fresh, reason: "x" }, CTX, gw.client)) as Answer;
    expect(again.error).toBe("confirm_required");
    expect(gw.uses()).toHaveLength(1);
  });

  it("needs a plan id it can use", async () => {
    const gw = gateway();
    for (const planId of [undefined, "", "../../etc"]) {
      const answer = (await executeUsePlan({ action: "use_plan", planId }, CTX, gw.client)) as Answer;
      expect(answer.error).toBe("invalid_params");
    }
    expect(gw.uses()).toHaveLength(0);
  });

  it("refuses a sandboxed session without issuing a confirm token or calling the gateway", async () => {
    const gw = gateway();
    const answer = (await executeUsePlan(
      { action: "use_plan", planId: "trial" },
      { ...CTX, sandboxed: true } as Parameters<typeof executeUsePlan>[1],
      gw.client,
    )) as Answer;
    expect(answer).toEqual({
      status: "error",
      error: "sandboxed",
      message: "providers action=use_plan is not available to a sandboxed session.",
    });
    expect(tokenOf(answer)).toBeUndefined();
    expect(gw.uses()).toHaveLength(0);
  });

  it("the providers tool passes a sandboxed session through, so use_plan is refused there too", async () => {
    const answer = (await createProvidersTool({
      agentId: "main",
      sessionKey: "agent:main:main",
      sandboxed: true,
    }).execute("call", { action: "use_plan", planId: "trial" })) as Answer;
    expect(answer).toEqual({
      status: "error",
      error: "sandboxed",
      message: "providers action=use_plan is not available to a sandboxed session.",
    });
  });
});
