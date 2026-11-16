import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { saveAuthProfileStore } from "./auth-profiles.js";
import {
  formatNotRoutablePinRefusal,
  resolveAgentNotRoutablePinRefusal,
  resolveAgentNotRoutableRefRefusal,
  spendAgentNotRoutablePinGrant,
  spendAgentNotRoutableRefGrant,
} from "./model-pin-approval.js";
import {
  closeRoutingStore,
  grantModelPin,
  setAgentsMayAskOutsideRouting,
  setModelNotRoutable,
  setModelSwitch,
  setRoutingDbPathForTests,
} from "./routing/store.js";

// An agent's pin to a model the operator keeps out of automatic use is the
// operator's to allow: refused with the way to ask until a grant is held, then
// admitted once. A model that is not kept out never meets the arm.

describe("an agent's pin to a model kept out of automatic use", () => {
  beforeEach(() => {
    setRoutingDbPathForTests(":memory:");
    // The operator lets agents ask; the switch's off state is its own case.
    setAgentsMayAskOutsideRouting(true);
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

  it("refuses with the switch off, a grant made before included, and names no card", () => {
    setModelNotRoutable("openai/gpt-6", true);
    grantModelPin("openai/gpt-6", Date.now() + 60_000);
    setAgentsMayAskOutsideRouting(false);
    const refusal = resolveAgentNotRoutablePinRefusal({ provider: "openai", model: "gpt-6" });
    expect(refusal?.message).toBe(formatNotRoutablePinRefusal("openai/gpt-6", "model", false));
    expect(refusal?.message).toContain("has not allowed agents to ask for it");
    expect(refusal?.message).not.toContain("ask_pin");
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

// The routing experience, lane 2: the gate asks the one rule, so a model on an
// account kept out of chat is kept out too, unless the operator allowed it.
describe("an agent's pin to a model of an account kept out of chat", () => {
  let restoreEnv: (() => void) | undefined;

  beforeEach(() => {
    setRoutingDbPathForTests(":memory:");
    setAgentsMayAskOutsideRouting(true);
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "pin-approval-account-"));
    const previous = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    restoreEnv = () => {
      if (previous === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = previous;
      }
    };
    saveAuthProfileStore({
      version: 1,
      profiles: {
        "openai:key": { type: "api_key", provider: "openai", key: "sk-o" }, // secret-scan-ok
        "anthropic:key": { type: "api_key", provider: "anthropic", key: "sk-a" }, // secret-scan-ok
      },
      accountPlace: { "openai:key": "not_routable" },
    });
  });
  afterEach(() => {
    restoreEnv?.();
    closeRoutingStore();
    setRoutingDbPathForTests(null);
  });

  it("asks first, naming the account as the reason", () => {
    const refusal = resolveAgentNotRoutablePinRefusal({ provider: "openai", model: "gpt-6" });
    expect(refusal).toMatchObject({ kind: "MODEL_NOT_ROUTABLE", candidate: "openai/gpt-6" });
    expect(refusal?.message).toBe(formatNotRoutablePinRefusal("openai/gpt-6", "account"));
    expect(refusal?.message).toContain("its account's Chat switch is off in its Used for panel on Accounts");
    expect(refusal?.message).toContain("ask_pin");
    // A model of an account the rule lets serve meets no card.
    expect(resolveAgentNotRoutablePinRefusal({ provider: "anthropic", model: "opus" })).toBeNull();
  });

  // Frank, 2026-11-16: nothing that can bill is used automatically until the operator said yes for that use. An
  // allowed model on a key that bills and was never allowed for chat waits for that yes, so an agent's pin asks.
  it("asks for a model the operator allowed while its key bills and was never allowed for chat", () => {
    setModelSwitch("chat", "openai/gpt-6", "always");
    const refusal = resolveAgentNotRoutablePinRefusal({ provider: "openai", model: "gpt-6" });
    expect(refusal).toMatchObject({ kind: "MODEL_NOT_ROUTABLE", candidate: "openai/gpt-6" });
    // The way to the yes is the account's, never a pin card (the coordinator's ruling, 2026-11-16).
    expect(refusal?.message).toContain('providers(action=use_for, provider="openai", kinds=["chat"])');
    expect(refusal?.message).not.toContain("ask_pin");
  });

  it("admits a model the operator allowed once its key is allowed for chat, with no grant to spend", () => {
    setModelSwitch("chat", "openai/gpt-6", "always");
    saveAuthProfileStore({
      version: 1,
      profiles: { "openai:key": { type: "api_key", provider: "openai", key: "sk-o" } }, // secret-scan-ok
      accountPlace: { "openai:key": "routable" },
    });
    expect(resolveAgentNotRoutablePinRefusal({ provider: "openai", model: "gpt-6" })).toBeNull();
    expect(spendAgentNotRoutablePinGrant({ provider: "openai", model: "gpt-6" })).toBe(true);
  });

  it("admits the pin once the operator approves it, and spends the yes once", () => {
    grantModelPin("openai/gpt-6", Date.now() + 60_000);
    const pin = { provider: "openai", model: "gpt-6" };
    expect(resolveAgentNotRoutablePinRefusal(pin)).toBeNull();
    expect(spendAgentNotRoutablePinGrant(pin)).toBe(true);
    expect(spendAgentNotRoutablePinGrant(pin)).toBe(false);
  });
});
