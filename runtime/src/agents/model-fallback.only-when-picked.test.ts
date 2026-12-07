import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import { onlyWhenPickedRefusal, partitionRoutableProfiles } from "./auth-profiles/routability.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { FailoverError } from "./failover-error.js";
import { resolveApiKeyForProvider } from "./model-auth.js";
import { runWithModelFallback } from "./model-fallback.js";
import { makeModelFallbackCfg, resetModelFallbackFixture } from "./test-helpers/model-fallback-config-fixture.js";

// T-1207, Frank 7 Dec 12:55: "when i used xai subscription, it shouldnt have fallen back to xai api - because that is
// set to 'not automatically' right? i would assume that includes as a fallback". An account that is "only when you
// pick it" for chat is never a fallback; picking a model is not picking that account.

const HOUR = 60 * 60 * 1000;
const SIGN_IN = "xai:default";
const KEY = "xai:api-key";
const MODEL = "grok-4.7";

/** Frank's store on mai at 12:52, ids only: the sign-in off in Arc, the pay-per-use key only when picked for chat. */
function franksStore(extra: Partial<AuthProfileStore> = {}): AuthProfileStore {
  const now = Date.now();
  return {
    version: 1,
    profiles: {
      [SIGN_IN]: {
        type: "oauth",
        provider: "xai",
        access: "a",
        refresh: "r",
        expires: now + HOUR,
        metadata: { displayName: "me@" },
      },
      [KEY]: {
        type: "api_key",
        provider: "xai",
        key: "xai-test", // secret-scan-ok
        metadata: { displayName: "API key" },
      },
    },
    order: { xai: [SIGN_IN, KEY] },
    accountPlace: { [KEY]: "not_routable" },
    arcUse: { [SIGN_IN]: { allowed: false, by: "operator", at: new Date(now - HOUR).toISOString() } },
    ...extra,
  };
}

/** A provider whose only account is only when picked for chat: the pick is its only way in (14 Nov). */
function keyOnlyStore(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "openrouter:default": { type: "api_key", provider: "openrouter", key: "or-test" }, // secret-scan-ok
    },
    accountPlace: { "openrouter:default": "not_routable" },
  };
}

async function walk(
  accounts: AuthProfileStore,
  provider: string,
  model: string,
  run: (provider: string, model: string) => Promise<string>,
  namedProfileId?: string,
) {
  return withStateDirEnv("only-when-picked-", async ({ stateDir }) => {
    const agentDir = path.join(stateDir, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    saveAuthProfileStore(accounts, agentDir);
    const cfg = makeModelFallbackCfg({
      agents: { defaults: { model: { primary: `${provider}/${model}` } } },
    } as never);
    return runWithModelFallback({
      cfg,
      provider,
      model,
      agentDir,
      pickedModel: true,
      ...(namedProfileId ? { namedProfileId } : {}),
      run,
    });
  });
}

describe("a model pick never falls back to an account that is only when picked (T-1207)", () => {
  afterEach(() => {
    resetModelFallbackFixture();
  });

  it("Frank's case: the sign-in off in Arc, the key only when picked: refused, the provider never called", async () => {
    const run = vi.fn(async () => "served");
    const failure = await walk(franksStore(), "xai", MODEL, run).then(
      () => undefined,
      (error: unknown) => error as { message?: string; attempts?: Array<{ code?: string; error: string }> },
    );
    expect(run).not.toHaveBeenCalled();
    expect(failure).toBeDefined();
    const text = JSON.stringify(failure?.attempts ?? failure?.message);
    expect(text).toContain("only_when_picked");
    expect(text).toContain("is switched off in Arc");
    expect(text).toContain("only when you pick it");
    expect(text).toContain(`/model xai/${MODEL}@${KEY}`);
  });

  it("the key-only path (no account candidates in the run) refuses before any key is handed out", async () => {
    const store = franksStore();
    const refused = await resolveApiKeyForProvider({
      provider: "xai",
      modelId: MODEL,
      routableFor: "chat",
      store,
      cfg: {} as never,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(FailoverError);
    expect((refused as FailoverError).code).toBe("only_when_picked");
    expect((refused as FailoverError).message).not.toContain("xai-test");
  });

  it("the same refusal when the placed account is cooling rather than off", async () => {
    const now = Date.now();
    const store = franksStore({
      arcUse: {},
      usageStats: { [SIGN_IN]: { usageCooldownUntil: now + 3 * HOUR, usageCooldownReason: "rate-limit-burst" } },
    });
    const partition = partitionRoutableProfiles({
      store,
      provider: "xai",
      kind: "chat",
      modelId: MODEL,
      order: [KEY],
    });
    expect(partition.routable).toEqual([]);
    expect(partition.onlyWhenPicked?.placed).toEqual([SIGN_IN]);
  });

  it("an allowed model chosen automatically is not served by a free kept-out sibling either", () => {
    const store = franksStore();
    expect(
      onlyWhenPickedRefusal({ store, provider: "xai", kind: "chat", modelId: MODEL, keptOut: [KEY] })?.keptOut,
    ).toEqual([KEY]);
    const partition = partitionRoutableProfiles({
      store,
      provider: "xai",
      kind: "chat",
      modelId: MODEL,
      order: [KEY],
      use: "allowed",
    });
    expect(partition.routable).toEqual([]);
  });

  it("the explicit @profile pin of the key is served by the key", async () => {
    const tried: string[] = [];
    const result = await walk(
      franksStore(),
      "xai",
      MODEL,
      async (provider, model) => {
        tried.push(`${provider}/${model}`);
        return "served";
      },
      KEY,
    );
    expect(result.result).toBe("served");
    expect(tried).toEqual([`xai/${MODEL}`]);
  });

  it("the provider's only way in: a model picked on a provider whose only account is only when picked is served", async () => {
    const tried: string[] = [];
    const result = await walk(keyOnlyStore(), "openrouter", "anthropic/claude-sonnet-5.5", async (provider, model) => {
      tried.push(`${provider}/${model}`);
      return "served";
    });
    expect(result.result).toBe("served");
    expect(tried).toEqual(["openrouter/anthropic/claude-sonnet-5.5"]);
    expect(
      partitionRoutableProfiles({
        store: keyOnlyStore(),
        provider: "openrouter",
        kind: "chat",
        order: ["openrouter:default"],
      }).routable,
    ).toEqual(["openrouter:default"]);
  });

  it("a key the operator said yes to for chat is placed, not only when picked: it serves", () => {
    const store = franksStore({ accountPlace: { [KEY]: "routable" } });
    expect(
      partitionRoutableProfiles({ store, provider: "xai", kind: "chat", modelId: MODEL, order: [KEY] }).routable,
    ).toEqual([KEY]);
  });
});
