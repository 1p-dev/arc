// onboard.auth.remove of a Player One AI plan account (A-1201-11): a confirm in plain words, never a refusal; the
// references check comes first so its answer is carried; a confirmed removal is recorded so no check adds it back.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN_SCOPE } from "../method-scopes.js";
import { GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import type { GatewayClient } from "./types.js";

const remove = vi.hoisted(() => ({
  handleOnboardAuthRemove: vi.fn(async () => ({ ok: true as const })),
  readProviderConfigEntries: vi.fn(async () => ({
    entries: [] as string[],
    modelsProviderKeys: [] as string[],
    authProfileKeys: [] as string[],
    authOrderKeys: [] as string[],
  })),
  removeProviderConfigEntries: vi.fn(async () => ({
    removedEntries: [] as string[],
    skippedEntries: [] as string[],
    removedModelsProvider: false,
    failed: false,
  })),
}));
const refs = vi.hoisted(() => ({
  lastAccountProvider: vi.fn((_profileId: string): string | undefined => undefined),
  disconnectGate: vi.fn(async (_from: string, _ack: unknown): Promise<unknown> => ({ go: true })),
  leavesNoAccount: vi.fn((_going: Iterable<string>) => false),
  accountDependentsGate: vi.fn(async (_ids: readonly string[], _ack: unknown): Promise<unknown> => ({ go: true })),
}));
const plans = vi.hoisted(() => ({ recordRemovedPlayerOnePlan: vi.fn() }));

vi.mock("../../agents/auth-profiles/auth-remove.js", () => remove);
vi.mock("./disconnect-references.js", () => refs);
vi.mock("../../agents/providers/player-one-plans.js", () => plans);

const { onboardHandlers } = await import("./onboard.js");

const PLAN = "player-one-provider:plan-trial";
const CONFIRM_TEXT =
  "Player One AI is your only AI account. Once it is removed, only a local model or this computer's own cloud login, which bills per use, can still answer, if you have one. To bring it back, choose Use this plan on the Player One Provider card.";

const OPERATOR_CLIENT = {
  connect: {
    role: "operator",
    scopes: [ADMIN_SCOPE],
    client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Arc Web UI" },
  },
} as unknown as GatewayClient;

async function removeAccount(params: Record<string, unknown>) {
  const respond = vi.fn();
  await onboardHandlers["onboard.auth.remove"]({
    params,
    respond: respond as never,
    context: { logGateway: { info: vi.fn(), warn: vi.fn() }, broadcast: vi.fn() } as never,
    client: OPERATOR_CLIENT,
    req: { type: "req", id: "1", method: "onboard.auth.remove" },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as [boolean, unknown?, { code?: string; message?: string; details?: unknown }?];
}

beforeEach(() => {
  remove.handleOnboardAuthRemove.mockClear();
  plans.recordRemovedPlayerOnePlan.mockClear();
  refs.lastAccountProvider.mockReset().mockReturnValue(undefined);
  refs.disconnectGate.mockReset().mockResolvedValue({ go: true });
});

describe("onboard.auth.remove of a Player One AI plan account", () => {
  it("asks to confirm in plain words and removes nothing", async () => {
    const [ok, , error] = await removeAccount({ profileId: PLAN });
    expect(ok).toBe(false);
    expect(error).toEqual({
      code: "player_one_plan_remove_confirm",
      message: CONFIRM_TEXT,
      details: { planProfiles: [PLAN] },
    });
    expect(remove.handleOnboardAuthRemove).not.toHaveBeenCalled();
    expect(plans.recordRemovedPlayerOnePlan).not.toHaveBeenCalled();
  });

  it("removes it on the confirmed call and records the removal so it holds", async () => {
    const [ok] = await removeAccount({ profileId: PLAN, confirmPlayerOnePlanRemove: true });
    expect(ok).toBe(true);
    expect(remove.handleOnboardAuthRemove).toHaveBeenCalledTimes(1);
    expect(plans.recordRemovedPlayerOnePlan).toHaveBeenCalledWith(PLAN);
  });

  it("asks about what still names the provider first, then the plan", async () => {
    refs.lastAccountProvider.mockReturnValue("player-one-provider");
    const payload = { error: "references_left", message: "2 chats", check: { fingerprint: "fp" } };
    refs.disconnectGate.mockImplementation(async (_from, ack) =>
      ack === "fp" ? { go: true } : { go: false, payload },
    );
    expect((await removeAccount({ profileId: PLAN }))[1]).toEqual(payload);
    const [, , error] = await removeAccount({ profileId: PLAN, acknowledgeReferences: "fp" });
    expect(error?.code).toBe("player_one_plan_remove_confirm");
    const [ok] = await removeAccount({
      profileId: PLAN,
      acknowledgeReferences: "fp",
      confirmPlayerOnePlanRemove: true,
    });
    expect(ok).toBe(true);
  });

  it("asks nothing extra for any other account", async () => {
    const [ok] = await removeAccount({ profileId: "player-one-provider:default" });
    expect(ok).toBe(true);
    expect(plans.recordRemovedPlayerOnePlan).not.toHaveBeenCalled();
  });
});
