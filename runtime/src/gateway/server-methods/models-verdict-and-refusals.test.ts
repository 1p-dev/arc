import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { saveAuthProfileStore } from "../../agents/auth-profiles.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { resolveAgentNotRoutablePinRefusal } from "../../agents/model-pin-approval.js";
import { setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import { setAgentsMayAskOutsideRouting, setModelSwitch, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { applySessionsPatchToStore } from "../sessions-patch.js";
import { clearModelsListCacheForTests, modelsHandlers } from "./models.js";
import type { GatewayRequestContext } from "./types.js";

let tempDir: string;
let prevAgentDir: string | undefined;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "p2-2-models-verdict-"));
  prevAgentDir = process.env.PLAYER_ONE_AGENT_DIR;
  process.env.PLAYER_ONE_AGENT_DIR = tempDir;
  setRoutingDbPathForTests(path.join(tempDir, "routing.db"));
  setProvidersDbPathForTests(path.join(tempDir, "providers.db"));
  clearModelsListCacheForTests();
});

afterEach(() => {
  clearModelsListCacheForTests();
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  if (prevAgentDir === undefined) {
    delete process.env.PLAYER_ONE_AGENT_DIR;
  } else {
    process.env.PLAYER_ONE_AGENT_DIR = prevAgentDir;
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function seedAnthropicSubscriptionAndOpenAiApi(): void {
  upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
  upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
  const store: AuthProfileStore = {
    version: 1,
    profiles: {
      "anthropic:sub": {
        type: "oauth",
        provider: "anthropic",
        access: "tok-sub", // secret-scan-ok
        refresh: "ref-sub", // secret-scan-ok
        expires: Date.now() + 3_600_000,
      },
      "openai:api": {
        type: "api_key",
        provider: "openai",
        key: "sk-test-api", // secret-scan-ok
      },
    },
    accountPlace: {
      "anthropic:sub": "routable",
      "openai:api": "not_routable",
    },
    usageStats: {},
  };
  saveAuthProfileStore(store, tempDir);
}

describe("models.list verdict & off annotations + truthful refusals (D-1203)", () => {
  it("annotates models.list entries with evaluateAvailability verdict and off = !verdict.enabled", async () => {
    seedAnthropicSubscriptionAndOpenAiApi();
    setModelSwitch("chat", "anthropic/claude-opus-5-5", "off");

    let respondedPayload: { models?: Array<{ provider: string; id: string; [key: string]: unknown }> } | undefined;
    const ctx = {
      loadGatewayModelCatalog: async () => [
        { id: "claude-opus-5-5", name: "Claude Opus 5.5", provider: "anthropic" },
        { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", provider: "anthropic" },
        { id: "gpt-6-sol", name: "GPT-6 Sol", provider: "openai" },
      ],
    } as unknown as GatewayRequestContext;

    await modelsHandlers["models.list"]({
      params: {},
      context: ctx,
      respond: (ok, payload) => {
        expect(ok).toBe(true);
        respondedPayload = payload as {
          models?: Array<{ provider: string; id: string; [key: string]: unknown }>;
        };
      },
    } as Parameters<(typeof modelsHandlers)["models.list"]>[0]);

    const byId = new Map((respondedPayload?.models ?? []).map((m) => [`${m.provider}/${m.id}`, m]));

    // Switched-off in-plan model: enabled=false, off=true, canBill=false, truthful reason.
    const opus = byId.get("anthropic/claude-opus-5-5");
    expect(opus?.off).toBe(true);
    expect(opus?.verdict).toMatchObject({
      automatic: false,
      pickable: false,
      enabled: false,
      canBill: false,
      reason: "disabled_model_for_kind",
    });
    expect(String((opus?.verdict as { explanation?: string })?.explanation)).not.toMatch(/may bill per use/i);

    // Active in-plan model: ready, off=false, canBill=false.
    const sonnet = byId.get("anthropic/claude-sonnet-5-5");
    expect(sonnet?.off).toBe(false);
    expect(sonnet?.verdict).toMatchObject({
      automatic: true,
      pickable: true,
      enabled: true,
      canBill: false,
      billingPhrase: "in_your_plan",
      reason: "ready",
    });

    // Only-when-picked pay-per-use model: operator pickable=true, enabled=true, off=false, canBill=true.
    const gpt = byId.get("openai/gpt-6-sol");
    expect(gpt?.off).toBe(false);
    expect(gpt?.verdict).toMatchObject({
      automatic: false,
      pickable: true,
      enabled: true,
      canBill: true,
      billingPhrase: "pay_per_use",
    });
  });

  it("allows operator picks of Only when picked models in sessions.patch and returns truthful canBill=false refusal for switched-off in-plan models", async () => {
    seedAnthropicSubscriptionAndOpenAiApi();
    setModelSwitch("chat", "anthropic/claude-opus-5-5", "off");
    setAgentsMayAskOutsideRouting(false);

    const cfg: PlayerOneConfig = {};
    const store: Record<string, SessionEntry> = {
      "agent:main:aa:test": {
        sessionId: "s-1",
        updatedAt: 1,
      } as SessionEntry,
    };
    const loadCatalog = async () => [
      { id: "claude-opus-5-5", name: "Claude Opus 5.5", provider: "anthropic" },
      { id: "gpt-6-sol", name: "GPT-6 Sol", provider: "openai" },
    ];

    // 1. Operator picking an Only-when-picked model SUCCEEDS.
    const opPick = await applySessionsPatchToStore({
      cfg,
      store,
      storeKey: "agent:main:aa:test",
      patch: { key: "agent:main:aa:test", model: "openai/gpt-6-sol" },
      loadGatewayModelCatalog: loadCatalog,
    });
    expect(opPick.ok).toBe(true);
    if (opPick.ok) {
      expect(opPick.modelRefused).toBeUndefined();
      expect(opPick.entry.providerOverride).toBe("openai");
      expect(opPick.entry.modelOverride).toBe("gpt-6-sol");
    }

    // 2. Picking an in-plan model switched off for chat returns truthful disabled_model_for_kind with canBill: false.
    const disabledPick = await applySessionsPatchToStore({
      cfg,
      store,
      storeKey: "agent:main:aa:test",
      patch: { key: "agent:main:aa:test", model: "anthropic/claude-opus-5-5", initiatedBy: "agent" },
      loadGatewayModelCatalog: loadCatalog,
    });
    expect(disabledPick.ok).toBe(true);
    if (disabledPick.ok) {
      expect(disabledPick.modelRefused).toMatchObject({
        reason: "disabled_model_for_kind",
        canBill: false,
      });
      if (disabledPick.modelRefused && disabledPick.modelRefused.kind !== "MODEL_TOO_SMALL") {
        expect(disabledPick.modelRefused.message).toMatch(/switched off for chat/i);
        expect(disabledPick.modelRefused.message).not.toMatch(/may bill per use/i);
      }
    }

    // 3. Direct agent pin refusal helper also returns truthful disabled_model_for_kind with canBill: false.
    const directRefusal = resolveAgentNotRoutablePinRefusal({
      provider: "anthropic",
      model: "claude-opus-5-5",
    });
    expect(directRefusal).toMatchObject({
      reason: "disabled_model_for_kind",
      canBill: false,
    });
    expect(directRefusal?.message).not.toMatch(/may bill per use/i);
  });
});
