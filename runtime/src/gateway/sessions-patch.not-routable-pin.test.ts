import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  closeRoutingStore,
  grantModelPin,
  setAgentsMayAskOutsideRouting,
  setModelNotRoutable,
  setRoutingDbPathForTests,
} from "../agents/routing/store.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { applySessionsPatchToStore } from "./sessions-patch.js";

// Routable model lists, phase 3. A chat pinned to a model kept out of automatic
// use runs on it, the operator's pin and an agent's alike once the operator has
// said yes; an agent's own pin, or one for what it starts, asks first.

const KEY = "agent:main:main";
const CATALOG = async () => [
  { provider: "openai", id: "gpt-6", name: "gpt" },
  { provider: "anthropic", id: "claude-opus-4-8", name: "opus" },
];

function live(): Record<string, SessionEntry> {
  return { [KEY]: { sessionId: "s-main", updatedAt: 1 } };
}

function patch(model: string, agent: boolean) {
  return applySessionsPatchToStore({
    cfg: {} as PlayerOneConfig,
    store: live(),
    storeKey: KEY,
    patch: { key: KEY, model, ...(agent ? { initiatedBy: "agent" as const } : {}) },
    loadGatewayModelCatalog: CATALOG,
  });
}

describe("a pin on a model kept out of automatic use", () => {
  beforeEach(() => {
    setRoutingDbPathForTests(":memory:");
    setModelNotRoutable("openai/gpt-6", true);
    // The operator lets agents ask for models outside routing (canon/agent-model-choice.ts).
    setAgentsMayAskOutsideRouting(true);
  });
  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
  });

  test("is the operator's to make: the pin is written, with no refusal", async () => {
    const result = await patch("openai/gpt-6", false);
    expect(result.ok && result.modelRefused).toBeUndefined();
    expect(result.ok && result.entry.modelOverride).toBe("gpt-6");
  });

  test("asks an agent first: refused with the way to ask, and nothing written", async () => {
    const result = await patch("openai/gpt-6", true);
    expect(result.ok && result.modelRefused).toMatchObject({ kind: "MODEL_NOT_ROUTABLE", candidate: "openai/gpt-6" });
    expect(String((result as { modelRefused?: { message?: string } }).modelRefused?.message)).toContain("ask_pin");
    expect(result.ok && result.entry.modelOverride).toBeUndefined();
  });

  test("lets an agent pin it once the operator has approved, and once only", async () => {
    grantModelPin("openai/gpt-6", Date.now() + 60_000);
    const first = await patch("openai/gpt-6", true);
    expect(first.ok && first.modelRefused).toBeUndefined();
    expect(first.ok && first.entry.modelOverride).toBe("gpt-6");
    const second = await patch("openai/gpt-6", true);
    expect(second.ok && second.modelRefused).toMatchObject({ kind: "MODEL_NOT_ROUTABLE" });
  });

  test("does not touch an agent's pin on a model that is not kept out", async () => {
    const result = await patch("anthropic/claude-opus-4-8", true);
    expect(result.ok && result.modelRefused).toBeUndefined();
    expect(result.ok && result.entry.modelOverride).toBe("claude-opus-4-8");
  });
});
