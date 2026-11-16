import { describe, expect, it, vi } from "vitest";
import { ADMIN_SCOPE } from "./method-scopes.js";
import { type CallOwnerAuthorityDeps, stampCallOwnerAuthority } from "./voice-call-owner-authority.js";

function deps(overrides: Partial<CallOwnerAuthorityDeps> = {}) {
  const stamp = vi.fn(async (_params: { storePath: string; sessionKey: string }) => true);
  return {
    stamp,
    deps: {
      isHostedChat: () => false,
      storePathFor: () => "/state/agents/wanda/sessions.json",
      stamp,
      ...overrides,
    } satisfies CallOwnerAuthorityDeps,
  };
}

const sessionKey = "agent:wanda:voice:7443a7de";

describe("stampCallOwnerAuthority", () => {
  it("stamps the chat of a call the operator started on their own connection", async () => {
    const { stamp, deps: given } = deps();
    await expect(stampCallOwnerAuthority({ sessionKey, scopes: [ADMIN_SCOPE] }, given)).resolves.toBe(true);
    expect(stamp).toHaveBeenCalledWith({ storePath: "/state/agents/wanda/sessions.json", sessionKey });
  });

  it("never mints the stamp for a connection without the owner's scope", async () => {
    const { stamp, deps: given } = deps();
    await expect(stampCallOwnerAuthority({ sessionKey, scopes: ["operator.write"] }, given)).resolves.toBe(false);
    await expect(stampCallOwnerAuthority({ sessionKey, scopes: undefined }, given)).resolves.toBe(false);
    expect(stamp).not.toHaveBeenCalled();
  });

  it("leaves a chat another installation opened alone, since a guest writes there too", async () => {
    const { stamp, deps: given } = deps({ isHostedChat: () => true });
    await expect(stampCallOwnerAuthority({ sessionKey, scopes: [ADMIN_SCOPE] }, given)).resolves.toBe(false);
    expect(stamp).not.toHaveBeenCalled();
  });

  it("does nothing for a chat with no store yet", async () => {
    const { stamp, deps: given } = deps({ storePathFor: () => undefined });
    await expect(stampCallOwnerAuthority({ sessionKey, scopes: [ADMIN_SCOPE] }, given)).resolves.toBe(false);
    expect(stamp).not.toHaveBeenCalled();
  });
});
