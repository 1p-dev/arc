import { describe, expect, it, vi } from "vitest";
import { bindSignInIdentityRecheck, recheckBoundSignInIdentity } from "./sign-in-identity-recheck.js";

const TARGET = { harness: "antigravity", machineName: "dev-wsl", nodeId: "node-wsl" };

describe("the start's identity recheck slot", () => {
  it("is unreachable while nothing is bound, so an unchecked account never runs", async () => {
    expect(await recheckBoundSignInIdentity(TARGET)).toBe("unreachable");
  });

  it("asks the bound probe, and stops asking once unbound", async () => {
    const probe = vi.fn(async () => "checked" as const);
    const unbind = bindSignInIdentityRecheck(probe);
    expect(await recheckBoundSignInIdentity(TARGET)).toBe("checked");
    expect(probe).toHaveBeenCalledWith(TARGET);
    unbind();
    expect(await recheckBoundSignInIdentity(TARGET)).toBe("unreachable");
  });

  it("answers unreachable when the bound probe throws", async () => {
    const unbind = bindSignInIdentityRecheck(async () => {
      throw new Error("offline");
    });
    expect(await recheckBoundSignInIdentity(TARGET)).toBe("unreachable");
    unbind();
  });
});
