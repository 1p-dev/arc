import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { resolveAgentModelPrimaryValue } from "../config/model-input.js";
import type { SecretRef } from "../config/types.secrets.js";
import { resolveSecretRefString } from "../secrets/resolve.js";
import { createVaultSecretRefResolver } from "../vault/runtime.js";
import type { WizardPrompter } from "../wizard/prompts.js";
import { applyAuthChoice } from "./auth-choice.js";
import {
  createAuthTestLifecycle,
  createExitThrowingRuntime,
  createWizardPrompter,
  readAuthProfilesForAgent,
  requireOpenClawAgentDir,
  setupAuthTestEnv,
} from "./test-wizard-helpers.js";

// This fixture asserts the PER-AGENT auth store under its temp state dir; the
// system default now resolves the one canonical HOME-relative store
// (src/agents/auth-profiles/paths.ts). Opt out at module scope -- the decision
// is memoised on the first resolveAuthStorePath call.
const previousSingleStore = process.env.OPENCLAW_AUTH_SINGLE_STORE;
process.env.OPENCLAW_AUTH_SINGLE_STORE = "0";

afterAll(() => {
  if (previousSingleStore === undefined) {
    delete process.env.OPENCLAW_AUTH_SINGLE_STORE;
  } else {
    process.env.OPENCLAW_AUTH_SINGLE_STORE = previousSingleStore;
  }
});

type StoredProfile = { key?: string; keyRef?: SecretRef; provider?: string };

/**
 * API keys are captured into the encrypted vault, so the profile on disk keeps
 * only a native VaultRef. Resolve it the way the runtime would.
 */
async function resolveStoredApiKey(profile: StoredProfile | undefined) {
  if (!profile) {
    return undefined;
  }
  if (typeof profile.key === "string") {
    return profile.key;
  }
  const ref = profile.keyRef;
  if (!ref || ref.source !== "vault") {
    return undefined;
  }
  const integrationId = `provider:${(profile.provider ?? "").trim().toLowerCase()}`;
  return await resolveSecretRefString(ref, {
    config: {} as OpenClawConfig,
    env: process.env,
    vaultResolver: createVaultSecretRefResolver({
      principalType: "integration",
      principalId: integrationId,
      consumer: integrationId,
      purpose: "auth wizard test read-back",
    }),
  });
}

function createPrompter(overrides: Partial<WizardPrompter>): WizardPrompter {
  return createWizardPrompter(overrides, { defaultSelect: "" });
}

describe("applyAuthChoice (moonshot)", () => {
  const lifecycle = createAuthTestLifecycle([
    "OPENCLAW_STATE_DIR",
    "OPENCLAW_AGENT_DIR",
    "PI_CODING_AGENT_DIR",
    "MOONSHOT_API_KEY",
  ]);

  async function setupTempState() {
    const env = await setupAuthTestEnv("openclaw-auth-");
    lifecycle.setStateDir(env.stateDir);
    delete process.env.MOONSHOT_API_KEY;
  }

  async function readAuthProfiles() {
    return await readAuthProfilesForAgent<{
      profiles?: Record<string, StoredProfile>;
    }>(requireOpenClawAgentDir());
  }

  async function runMoonshotCnFlow(params: {
    config: Record<string, unknown>;
    setDefaultModel: boolean;
  }) {
    const text = vi.fn().mockResolvedValue("sk-moonshot-cn-test");
    const prompter = createPrompter({ text: text as unknown as WizardPrompter["text"] });
    const runtime = createExitThrowingRuntime();
    const result = await applyAuthChoice({
      authChoice: "moonshot-api-key-cn",
      config: params.config,
      prompter,
      runtime,
      setDefaultModel: params.setDefaultModel,
    });
    return { result, text };
  }

  afterEach(async () => {
    await lifecycle.cleanup();
  });

  it("keeps the .cn baseUrl when setDefaultModel is false", async () => {
    await setupTempState();

    const { result, text } = await runMoonshotCnFlow({
      config: {
        agents: {
          defaults: {
            model: { primary: "anthropic/claude-opus-4-5" },
          },
        },
      },
      setDefaultModel: false,
    });

    expect(text).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Enter Kimi API key (.cn)" }),
    );
    expect(resolveAgentModelPrimaryValue(result.config.agents?.defaults?.model)).toBe(
      "anthropic/claude-opus-4-5",
    );
    expect(result.config.models?.providers?.moonshot?.baseUrl).toBe("https://api.moonshot.cn/v1");
    expect(result.config.models?.providers?.moonshot?.models?.[0]?.input).toContain("image");
    expect(result.agentModelOverride).toBe("moonshot/kimi-k3");

    const parsed = await readAuthProfiles();
    expect(await resolveStoredApiKey(parsed.profiles?.["moonshot:default"])).toBe(
      "sk-moonshot-cn-test",
    );
  });

  it("sets the default model when setDefaultModel is true", async () => {
    await setupTempState();

    const { result } = await runMoonshotCnFlow({
      config: {},
      setDefaultModel: true,
    });

    expect(resolveAgentModelPrimaryValue(result.config.agents?.defaults?.model)).toBe(
      "moonshot/kimi-k3",
    );
    expect(result.config.models?.providers?.moonshot?.baseUrl).toBe("https://api.moonshot.cn/v1");
    expect(result.config.models?.providers?.moonshot?.models?.[0]?.input).toContain("image");
    expect(result.agentModelOverride).toBeUndefined();

    const parsed = await readAuthProfiles();
    expect(await resolveStoredApiKey(parsed.profiles?.["moonshot:default"])).toBe(
      "sk-moonshot-cn-test",
    );
  });
});
