// The gateway's hook after a connect or a place change (A-1201-11, plan section 6): it removes Player One AI for an
// own account newly routable for chat, in the background, writes the operator's one line, and never fails or blocks
// its caller. The removal itself is tested in agents/providers/player-one-plans-own-account.test.ts.
import { describe, expect, it, vi } from "vitest";
import type { OwnAccountPlanRemoval } from "../agents/providers/player-one-plans-own-account.js";
import { PLAYER_ONE_PLANS_REMOVED_TEXT } from "../canon/player-one-plans.js";
import {
  afterChatUseMayHaveStarted,
  type OwnAccountHookDeps,
  removePlansAfterChatUse,
} from "./player-one-plans-own-account.js";

function hookDeps(remove: OwnAccountHookDeps["remove"]) {
  return {
    remove: vi.fn(remove),
    append: vi.fn(async () => ({ ok: true })),
    resolveSessionKey: () => "agent:main:main",
    noteTrialGoesOn: vi.fn(async () => {}),
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("afterChatUseMayHaveStarted", () => {
  it("writes one connection-status line on the main session when the plans were removed", async () => {
    const deps = hookDeps(async () => ({ status: "removed", planIds: ["pro", "trial"], notified: true }));
    await removePlansAfterChatUse("openai:default", deps);
    expect(deps.append).toHaveBeenCalledTimes(1);
    expect(deps.append).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:main",
        type: "connection-status",
        severity: "info",
        text: PLAYER_ONE_PLANS_REMOVED_TEXT,
        data: expect.objectContaining({ status: "removed", provider: "Player One AI", planIds: ["pro", "trial"] }),
      }),
    );
    expect(PLAYER_ONE_PLANS_REMOVED_TEXT).toBe("Player One AI removed: you're using your own AI now.");
  });

  it("says nothing when nothing was removed", async () => {
    for (const status of ["no-plans", "not-routable-own-chat-account"] as const) {
      const deps = hookDeps(async () => ({ status }) as OwnAccountPlanRemoval);
      await removePlansAfterChatUse("openai:default", deps);
      expect(deps.append).not.toHaveBeenCalled();
    }
  });

  it("runs only for an account not already routable for chat (new or newly routable), not a reconnect", async () => {
    const deps = hookDeps(async () => ({ status: "no-plans" }));
    afterChatUseMayHaveStarted({ profileId: "openai:default", wasRoutableForChat: true }, deps);
    await settle();
    expect(deps.remove).not.toHaveBeenCalled();
    expect(deps.noteTrialGoesOn).not.toHaveBeenCalled();
    afterChatUseMayHaveStarted({ profileId: "openai:default", wasRoutableForChat: false }, deps);
    await settle();
    expect(deps.remove).toHaveBeenCalledWith("openai:default");
  });

  it("returns at once and never throws, whether the removal throws, rejects or the line cannot be written", async () => {
    let finish: (value: OwnAccountPlanRemoval) => void = () => {};
    const slow = hookDeps(() => new Promise<OwnAccountPlanRemoval>((resolve) => (finish = resolve)));
    expect(
      afterChatUseMayHaveStarted({ profileId: "openai:default", wasRoutableForChat: false }, slow),
    ).toBeUndefined();
    expect(slow.append).not.toHaveBeenCalled();
    finish({ status: "removed", planIds: ["trial"], notified: false });
    await settle();
    expect(slow.append).toHaveBeenCalledTimes(1);

    const throwing = hookDeps(() => {
      throw new Error("vault locked");
    });
    expect(() =>
      afterChatUseMayHaveStarted({ profileId: "openai:default", wasRoutableForChat: false }, throwing),
    ).not.toThrow();
    const rejecting = hookDeps(async () => {
      throw new Error("store unreadable");
    });
    expect(() =>
      afterChatUseMayHaveStarted({ profileId: "openai:default", wasRoutableForChat: false }, rejecting),
    ).not.toThrow();
    const lineFails = hookDeps(async () => ({ status: "removed", planIds: ["trial"], notified: true }));
    lineFails.append.mockRejectedValueOnce(new Error("no main session"));
    expect(() =>
      afterChatUseMayHaveStarted({ profileId: "openai:default", wasRoutableForChat: false }, lineFails),
    ).not.toThrow();
    await settle();
    expect(lineFails.append).toHaveBeenCalledTimes(1);
  });
});
