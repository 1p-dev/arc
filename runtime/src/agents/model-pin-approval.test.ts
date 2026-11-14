import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  formatNotRoutablePinRefusal,
  resolveAgentNotRoutablePinRefusal,
  resolveAgentNotRoutableRefRefusal,
  spendAgentNotRoutablePinGrant,
  spendAgentNotRoutableRefGrant,
} from "./model-pin-approval.js";
import { closeRoutingStore, grantModelPin, setModelNotRoutable, setRoutingDbPathForTests } from "./routing/store.js";

// An agent's pin to a model the operator keeps out of automatic use is the
// operator's to allow: refused with the way to ask until a grant is held, then
// admitted once. A model that is not kept out never meets the arm.

describe("an agent's pin to a model kept out of automatic use", () => {
  beforeEach(() => {
    setRoutingDbPathForTests(":memory:");
  });
  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
  });

  it("admits a model that is not kept out, with no card", () => {
    expect(resolveAgentNotRoutablePinRefusal({ provider: "openai", model: "gpt-6" })).toBeNull();
  });

  it("refuses one that is kept out, names ask_pin, and does not spend anything", () => {
    setModelNotRoutable("openai/gpt-6", true);
    const refusal = resolveAgentNotRoutablePinRefusal({ provider: "openai", model: "gpt-6" });
    expect(refusal).toMatchObject({ kind: "MODEL_NOT_ROUTABLE", candidate: "openai/gpt-6" });
    expect(refusal?.message).toBe(formatNotRoutablePinRefusal("openai/gpt-6"));
    expect(refusal?.message).toContain("ask_pin");
    expect(refusal?.message).toContain("one image");
  });

  it("admits the pin the operator approved, and spends the yes only when the pin is written", () => {
    setModelNotRoutable("openai/gpt-6", true);
    grantModelPin("openai/gpt-6", Date.now() + 60_000);
    const pin = { provider: "openai", model: "gpt-6" };
    // Asking never costs the grant: a later refusal (the fit guard) leaves it.
    expect(resolveAgentNotRoutablePinRefusal(pin)).toBeNull();
    expect(resolveAgentNotRoutablePinRefusal(pin)).toBeNull();
    expect(spendAgentNotRoutablePinGrant(pin)).toBe(true);
    expect(resolveAgentNotRoutablePinRefusal(pin)).not.toBeNull();
    // Another pin got there first.
    expect(spendAgentNotRoutablePinGrant(pin)).toBe(false);
    // A model that is not kept out has no grant to spend.
    expect(spendAgentNotRoutablePinGrant({ provider: "anthropic", model: "opus" })).toBe(true);
  });

  it("refuses an approval that has lapsed", () => {
    setModelNotRoutable("openai/gpt-6", true);
    grantModelPin("openai/gpt-6", Date.now() - 1);
    expect(resolveAgentNotRoutablePinRefusal({ provider: "openai", model: "gpt-6" })).not.toBeNull();
  });

  it("reads a model a tool names as written: a level on it, an alias, a mixed-case provider", () => {
    setModelNotRoutable("openai/gpt-6", true);
    const cfg = { agents: { defaults: { models: { "openai/gpt-6": { alias: "sol" } } } } } as never;
    expect(resolveAgentNotRoutableRefRefusal("openai/gpt-6[high]")).toMatchObject({ candidate: "openai/gpt-6" });
    expect(resolveAgentNotRoutableRefRefusal("OpenAI/gpt-6")).toMatchObject({ candidate: "openai/gpt-6" });
    expect(resolveAgentNotRoutableRefRefusal("sol", cfg)).toMatchObject({ candidate: "openai/gpt-6" });
    expect(resolveAgentNotRoutableRefRefusal(undefined)).toBeNull();
    expect(resolveAgentNotRoutableRefRefusal("anthropic/opus")).toBeNull();
    spendAgentNotRoutableRefGrant("openai/gpt-6");
    grantModelPin("openai/gpt-6", Date.now() + 60_000);
    expect(resolveAgentNotRoutableRefRefusal("openai/gpt-6")).toBeNull();
    spendAgentNotRoutableRefGrant("openai/gpt-6");
    expect(resolveAgentNotRoutableRefRefusal("openai/gpt-6")).not.toBeNull();
  });
});
