import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  formatNotRoutablePinRefusal,
  resolveAgentNotRoutablePinRefusal,
  resolveAgentNotRoutableRefRefusal,
} from "./model-pin-approval.js";
import {
  closeRoutingStore,
  grantModelPin,
  setModelNotRoutable,
  setRoutingDbPathForTests,
} from "./routing/store.js";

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

  it("admits the pin the operator approved, once", () => {
    setModelNotRoutable("openai/gpt-6", true);
    grantModelPin("openai/gpt-6", Date.now() + 60_000);
    expect(resolveAgentNotRoutablePinRefusal({ provider: "openai", model: "gpt-6" })).toBeNull();
    expect(resolveAgentNotRoutablePinRefusal({ provider: "openai", model: "gpt-6" })).not.toBeNull();
  });

  it("refuses an approval that has lapsed", () => {
    setModelNotRoutable("openai/gpt-6", true);
    grantModelPin("openai/gpt-6", Date.now() - 1);
    expect(resolveAgentNotRoutablePinRefusal({ provider: "openai", model: "gpt-6" })).not.toBeNull();
  });

  it("reads a model a job names as written, level and all, and leaves a bare id to its own resolution", () => {
    setModelNotRoutable("openai/gpt-6", true);
    expect(resolveAgentNotRoutableRefRefusal("openai/gpt-6[high]")).toMatchObject({ candidate: "openai/gpt-6" });
    expect(resolveAgentNotRoutableRefRefusal("gpt-6")).toBeNull();
    expect(resolveAgentNotRoutableRefRefusal(undefined)).toBeNull();
    expect(resolveAgentNotRoutableRefRefusal("anthropic/opus")).toBeNull();
  });
});
