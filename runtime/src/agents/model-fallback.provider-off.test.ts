import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setProviderExtensionInstalledResolver } from "../canon/provider-extension-installed.js";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { runWithModelFallback } from "./model-fallback.js";
import { upsertProvider } from "./providers/store.js";
import {
  makeConnectedModelFallbackCfg,
  resetModelFallbackFixture,
} from "./test-helpers/model-fallback-config-fixture.js";

// The walk every chat, queued message, scheduled job and agent run goes through, with the provider's switch.

const HOUR = 60 * 60 * 1000;
const MODEL = "claude-opus-5-5";
const OTHER = "openai/gpt-4.1-mini";
const KEY = { type: "api_key", provider: "anthropic", key: "fixture" }; // secret-scan-ok: test fixture
const SIGN_IN = { type: "oauth", provider: "anthropic", access: "a", refresh: "r", expires: Date.now() + HOUR };
const ROUTED = {
  ...KEY,
  accountKind: "subscription",
  servedModels: [MODEL],
  servedKinds: ["chat"],
  via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: "a1", ref: "a1", label: "Router" },
};
const OPENAI = { type: "api_key", provider: "openai", key: "fixture" }; // secret-scan-ok: test fixture

type Transition = { cause?: string; detail?: string; why?: string } | undefined;

async function walk(params: {
  profiles: Record<string, unknown>;
  off?: string;
  store?: Partial<AuthProfileStore>;
  extra?: Partial<Parameters<typeof runWithModelFallback>[0]>;
}) {
  let card: Transition;
  const run = vi.fn(async (provider: string, model: string, options?: { fallbackTransition?: Transition }) => {
    card = options?.fallbackTransition;
    return `${provider}/${model}`;
  });
  const outcome = await withStateDirEnv("provider-off-", async ({ stateDir }) => {
    const agentDir = path.join(stateDir, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    saveAuthProfileStore(
      { version: 1, profiles: params.profiles, ...params.store } as unknown as AuthProfileStore,
      agentDir,
    );
    const cfg = makeConnectedModelFallbackCfg({
      agents: { defaults: { model: { primary: `anthropic/${MODEL}`, fallbacks: [OTHER] } } },
    } as never);
    if (params.off) {
      upsertProvider({ id: params.off, type: params.off, enabled: false, discovery: false }, "operator");
    }
    return await runWithModelFallback({
      cfg,
      provider: "anthropic",
      model: MODEL,
      agentDir,
      fallbacksOverride: [OTHER],
      includeFallbackTransition: true,
      turnContext: { outside: false, unattended: false },
      pickedModel: true,
      ...params.extra,
      run,
    }).then(
      (served) => ({ served: served.result }),
      (error: unknown) => ({ error }),
    );
  });
  return { run, outcome, card };
}

const VIA = "anthropic:via:cliproxy:a1";
const ROUTER = { "cliproxy:default": { ...KEY, provider: "cliproxy" }, [VIA]: ROUTED };

describe("a turn whose provider is switched off", () => {
  beforeEach(() => setProviderExtensionInstalledResolver(() => true));
  afterEach(() => {
    setProviderExtensionInstalledResolver(undefined);
    resetModelFallbackFixture();
  });

  it.each([
    ["a pay-per-use key", { "anthropic:key": KEY }],
    ["a sign-in", { "anthropic:default": SIGN_IN }],
  ])("goes round a picked model on %s to the next one, and the card says so", async (_name, accounts) => {
    const { run, outcome, card } = await walk({ profiles: { ...accounts, "openai:key": OPENAI }, off: "anthropic" });
    expect(outcome).toEqual({ served: OTHER });
    expect(run).toHaveBeenCalledTimes(1);
    expect(card).toMatchObject({
      cause: "operator_intent",
      detail: `You've switched off the provider of anthropic/${MODEL}`,
      why: expect.stringContaining(`You pinned anthropic/${MODEL}.`),
    });
  });

  it("stops with the reason and the fix when nothing is left", async () => {
    const { run, outcome } = await walk({
      profiles: { "anthropic:key": KEY },
      off: "anthropic",
      extra: { fallbacksOverride: [] },
    });
    expect(run).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({
      error: {
        status: 403,
        presentation: {
          title: "The provider is switched off",
          message: expect.stringMatching(
            new RegExp(
              `^Provider "anthropic" is switched off\\. Re-enable it under Admin → .+ to use "anthropic/${MODEL}"\\.$`,
              "u",
            ),
          ),
        },
      },
    });
  });

  it("tells a sandboxed chat that the provider is off, and not which router", async () => {
    const { run, outcome } = await walk({
      profiles: ROUTER,
      off: "cliproxy",
      extra: { fallbacksOverride: [], sandboxed: true },
    });
    expect(run).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({
      error: {
        presentation: {
          title: "The provider is switched off",
          message: "This model's provider is switched off.",
        },
      },
    });
    const { error } = outcome as { error: Error & { presentation: unknown } };
    expect(`${error.message} ${JSON.stringify(error.presentation)}`).not.toMatch(/cliproxy|The request to/iu);
  });

  it("goes round a switched-off router in a sandboxed chat without naming it on the card", async () => {
    const { outcome, card } = await walk({
      profiles: { ...ROUTER, "openai:key": OPENAI },
      off: "cliproxy",
      extra: { sandboxed: true },
    });
    expect(outcome).toEqual({ served: OTHER });
    expect(card).toMatchObject({ cause: "operator_intent", detail: "This model's provider is switched off" });
    expect(JSON.stringify(card)).not.toMatch(/cliproxy/iu);
  });

  it("never asks an account kept for when it is picked, and stops with the reason", async () => {
    const { run, outcome } = await walk({
      profiles: { "anthropic:key": KEY, "openai:key": OPENAI },
      store: { accountPlace: { "openai:key": "not_routable" } },
      off: "anthropic",
    });
    expect(run).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ error: { presentation: { title: "The provider is switched off" } } });
  });

  it("says Auto's choice once, and never as a pin", async () => {
    const profiles = { "anthropic:key": KEY, "openai:key": OPENAI };
    const first = await walk({ profiles, off: "anthropic", extra: { autoPick: {} } });
    expect(first.outcome).toEqual({ served: OTHER });
    expect(first.card?.detail).toContain("You've switched off the provider");
    expect(first.card?.why).not.toContain("You pinned");
    const told = { from: `anthropic/${MODEL}`, to: OTHER };
    const second = await walk({ profiles, off: "anthropic", extra: { autoPick: { told } } });
    expect(second.outcome).toEqual({ served: OTHER });
    expect(second.card).toBeUndefined();
  });

  describe("with only a router off", () => {
    it("stays on the model when a direct account is on for Chat", async () => {
      const { outcome } = await walk({
        profiles: { ...ROUTER, "anthropic:key": KEY, "openai:key": OPENAI },
        store: { accountPlace: { "anthropic:key": "routable" } },
        off: "cliproxy",
      });
      expect(outcome).toEqual({ served: `anthropic/${MODEL}` });
    });

    it.each([
      ["there is no other account", {}, {}],
      [
        "the direct one is only used when picked",
        { "anthropic:key": KEY },
        { accountPlace: { "anthropic:key": "not_routable" } },
      ],
    ])("goes to the next model when %s, naming the router", async (_name, direct, store) => {
      const { outcome, card } = await walk({
        profiles: { ...ROUTER, ...direct, "openai:key": OPENAI },
        store: store as Partial<AuthProfileStore>,
        off: "cliproxy",
      });
      expect(outcome).toEqual({ served: OTHER });
      expect(card?.detail).toContain('Provider "cliproxy" is switched off');
    });
  });

  it("is served by its own model while the switch is on", async () => {
    const { outcome } = await walk({ profiles: { "anthropic:key": KEY } });
    expect(outcome).toEqual({ served: `anthropic/${MODEL}` });
  });
});
