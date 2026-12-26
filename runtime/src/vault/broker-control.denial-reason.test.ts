import { describe, expect, it } from "vitest";
import { authorizationDenialReason } from "./broker-control.js";
import { VaultAccessDeniedError } from "./service.js";
import { VaultUseSessionStore } from "./use-sessions.js";

const CALLER = {
  principalId: "agent-a",
  sessionKey: "agent:a:main",
  runtimeIdentity: "uid:1000",
  consumer: "exec",
  purpose: "run a command",
};

function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a refusal");
}

describe("the reason logged for a refused broker authorization", () => {
  it("names what the use session refused", () => {
    let now = 1_000;
    const store = new VaultUseSessionStore({ now: () => now });
    const open = () =>
      store.open({
        ...CALLER,
        bindingId: "binding-1",
        itemId: "item-1",
        itemVersion: 1,
        policyEpoch: 1,
        bindingRevision: 1,
        absoluteTimeoutMs: 60_000,
        idleTimeoutMs: 10_000,
      });
    const reasonFor = (capability: string, caller = CALLER) =>
      authorizationDenialReason(thrownBy(() => store.authorize(capability, caller)));

    const { capability } = open();
    expect(reasonFor(capability, { ...CALLER, consumer: "other" })).toBe("session_mismatch");
    now += 10_000;
    expect(reasonFor(capability)).toBe("session_expired");
    expect(reasonFor(capability)).toBe("session_released");
  });

  it("gives the service's own code, and never an unknown error's message", () => {
    expect(authorizationDenialReason(new VaultAccessDeniedError("binding_unavailable"))).toBe("binding_unavailable");
    expect(authorizationDenialReason(new SyntaxError("Unexpected token in material-text"))).toBe("SyntaxError");
    expect(authorizationDenialReason("material-text")).toBe("unknown");
  });
});
