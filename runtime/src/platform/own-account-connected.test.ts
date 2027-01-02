import { beforeEach, describe, expect, it, vi } from "vitest";
import { isOnboardingGreetingPromptTurn } from "../agents/prompt/onboarding-greeting-prompt.js";
import type { PlayerOnePlanDeps } from "../agents/providers/player-one-plans.js";
import type { ProviderRecord } from "../agents/providers/store.js";
import type { DeliverSessionInputParams, DeliverSessionInputResult } from "../agents/session-input/types.js";
import { PLAYER_ONE_PLAN_MARKER_PROVIDER_ID } from "../canon/player-one-plans.js";
import { ONBOARDING_SESSION_KEY } from "./onboarding-constants.js";
import { startOwnAccountTurn } from "./own-account-connected.js";

describe("the message after an account was connected from a chat", () => {
  let row: ProviderRecord;
  let plans: Partial<PlayerOnePlanDeps>;
  const deliver = vi.fn(
    async (_params: DeliverSessionInputParams): Promise<DeliverSessionInputResult> => ({
      deliveryId: "d1",
      status: "queued",
    }),
  );

  const connected = (outcome?: "trial-ended" | "trial-goes-on") => {
    row = {
      id: PLAYER_ONE_PLAN_MARKER_PROVIDER_ID,
      type: PLAYER_ONE_PLAN_MARKER_PROVIDER_ID,
      enabled: true,
      updatedBy: "plan-check",
      meta: {
        planCheck: {
          at: 1,
          outcome: "ok",
          trigger: "claim",
          ownAccountNews: { sessionKey: ONBOARDING_SESSION_KEY, ...(outcome ? { outcome } : {}) },
        },
      },
    } as unknown as ProviderRecord;
  };

  beforeEach(() => {
    deliver.mockClear();
    plans = {
      getProvider: () => row,
      upsertProvider: (record) => {
        row = { ...row, ...record } as ProviderRecord;
      },
      applyPlanModel: () => false,
    };
  });

  it.each([
    ["trial-ended", "Own AI account connected in the Add account window. The free trial has ended."],
    [
      "trial-goes-on",
      "Own AI account connected in the Add account window. Arc doesn't use it for chat by itself, so the free trial goes on.",
    ],
  ] as const)("starts one turn that says only what happened: %s", async (outcome, text) => {
    connected(outcome);
    await startOwnAccountTurn(ONBOARDING_SESSION_KEY, { deliver, plans });
    await startOwnAccountTurn(ONBOARDING_SESSION_KEY, { deliver, plans });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0][0]).toMatchObject({
      sessionKey: ONBOARDING_SESSION_KEY,
      // Waits for the reply that is being written, as while the names are being asked.
      steerMode: "defer",
      // The whole text: nothing in it skips the names or finishes the setup.
      input: { kind: "system", type: "connection-status", text, data: { status: "connected" } },
    });
  });

  it("asks again when the queue did not take the message, and not when it has it already", async () => {
    connected("trial-ended");
    deliver.mockResolvedValueOnce({ deliveryId: "d1", status: "dropped" });
    deliver.mockResolvedValueOnce({ deliveryId: "d1", status: "duplicate" });
    for (let asked = 0; asked < 3; asked += 1) {
      await startOwnAccountTurn(ONBOARDING_SESSION_KEY, { deliver, plans });
    }
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  it("starts nothing when no account was connected", async () => {
    connected();
    await startOwnAccountTurn(ONBOARDING_SESSION_KEY, { deliver, plans });
    expect(deliver).not.toHaveBeenCalled();
  });

  it("gets the full first-run prompt, with the setup in it, not the greeting's", () => {
    expect(
      isOnboardingGreetingPromptTurn({
        sessionKey: ONBOARDING_SESSION_KEY,
        inputSystemEntryType: "connection-status",
        workspaceDir: "/nonexistent",
      }),
    ).toBe(false);
  });
});
