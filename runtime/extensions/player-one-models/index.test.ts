import { beforeEach, describe, expect, it, vi } from "vitest";
import { bedrockGlobalProfileIdFor } from "../../src/agents/amazon-bedrock-region.js";
import { normalizeProviderIdForAuth } from "../../src/agents/provider-id.js";
import { getProviderEnvVars } from "../../src/secrets/provider-env-vars.js";
import { fixtureModel, realCatalogue, useFixtureCatalogue } from "../../test/helpers/models.js";
import type { AuthState } from "./auth-state.js";

// The hooks read the credential from the auth store on disk; the test decides
// it instead, so no case depends on the machine's own store.
const authState = vi.hoisted(() => ({
  value: "present" as AuthState,
  calls: [] as Array<[string[], string[]]>,
  normalizers: [] as Array<((id: string) => string) | undefined>,
}));
vi.mock("./auth-state.js", () => ({
  providerAuthState: (
    providerIds: readonly string[],
    envVars: readonly string[] = [],
    normalizeId?: (id: string) => string,
  ) => {
    authState.calls.push([[...providerIds], [...envVars]]);
    authState.normalizers.push(normalizeId);
    return authState.value;
  },
}));

import playerOneModelsPlugin from "./index.js";

type SuppressHook = (ctx: { provider: string; modelId: string }) => { suppress: true } | undefined;

function registeredHooks(): Map<string, SuppressHook> {
  const hooks = new Map<string, SuppressHook>();
  playerOneModelsPlugin.register({
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    registerProvider: (provider: { id: string; suppressBuiltInModel: SuppressHook }) => {
      hooks.set(provider.id, provider.suppressBuiltInModel);
    },
  } as never);
  return hooks;
}

describe("player-one-models generic hook: curated providers with no hook of their own", () => {
  useFixtureCatalogue();

  beforeEach(() => {
    authState.value = "present";
    authState.calls.length = 0;
    authState.normalizers.length = 0;
  });

  const hook = (): SuppressHook => {
    const found = registeredHooks().get("player-one-curated-catalogue");
    if (!found) {
      throw new Error("the generic hook is not registered");
    }
    return found;
  };

  it("keeps the catalogue's models, and the other names they answer to", () => {
    const flagship = fixtureModel("api-flagship");
    expect(hook()({ provider: flagship.provider, modelId: flagship.id })).toBeUndefined();
    // The suppression resolver lowercases the id before any hook sees it.
    expect(hook()({ provider: flagship.provider, modelId: flagship.id.toUpperCase() })).toBeUndefined();
  });

  it("suppresses a model the catalogue does not carry for that provider", () => {
    const flagship = fixtureModel("api-flagship");
    expect(hook()({ provider: flagship.provider, modelId: `${flagship.id}-not-in-the-catalogue` })).toEqual({
      suppress: true,
    });
  });

  it("suppresses everything when the provider has no credential, asking with its id and env vars", () => {
    const flagship = fixtureModel("api-flagship");
    authState.value = "absent";
    expect(hook()({ provider: flagship.provider, modelId: flagship.id })).toEqual({ suppress: true });
    expect(authState.calls).toContainEqual([[flagship.provider], getProviderEnvVars(flagship.provider)]);
  });

  it("compares credential ids through the auth-id normaliser, so a plan shares its base provider's key", () => {
    const flagship = fixtureModel("api-flagship");
    authState.value = "present";
    authState.normalizers.length = 0;
    hook()({ provider: flagship.provider, modelId: flagship.id });
    expect(authState.normalizers.at(-1)).toBe(normalizeProviderIdForAuth);
  });

  it("fails open when the credential cannot be read", () => {
    const flagship = fixtureModel("api-flagship");
    authState.value = "unknown";
    expect(hook()({ provider: flagship.provider, modelId: flagship.id })).toBeUndefined();
  });

  it("leaves a provider with no dispatchable row alone", () => {
    const media = fixtureModel("media-image");
    authState.value = "absent";
    expect(hook()({ provider: media.provider, modelId: `${media.id}-not-in-the-catalogue` })).toBeUndefined();
  });

  it("has no opinion on a provider the catalogue does not curate", () => {
    authState.value = "absent";
    expect(hook()({ provider: "player-one-uncurated-provider", modelId: "any-model" })).toBeUndefined();
  });
});

describe("player-one-models generic hook on the shipped catalogue", () => {
  beforeEach(() => {
    authState.value = "absent";
    authState.calls.length = 0;
  });

  it("leaves the providers with their own hook to that hook", () => {
    const hooks = registeredHooks();
    const generic = hooks.get("player-one-curated-catalogue");
    // anthropic is curated and dispatchable here, and its own hook is
    // deliberately credential-independent: the generic hook must not add a
    // credential gate on top of it.
    const anthropic = realCatalogue.recommended("anthropic");
    expect(generic?.({ provider: anthropic.provider, modelId: anthropic.id })).toBeUndefined();
    expect(
      hooks.get("player-one-curated-anthropic")?.({ provider: anthropic.provider, modelId: anthropic.id }),
    ).toBeUndefined();
  });
});

describe("player-one-models hand-written hooks keep what the routing check keeps", () => {
  beforeEach(() => {
    authState.value = "present";
    authState.calls.length = 0;
  });

  it("keeps a row's id, other id and dated snapshots, and suppresses a sibling tier", () => {
    const hooks = registeredHooks();
    const handle = realCatalogue.where(
      "a row with other ids on a provider that has its own hook",
      (row) => (row.otherIds?.length ?? 0) > 0 && hooks.has(`player-one-curated-${row.provider}`),
    );
    const hook = hooks.get(`player-one-curated-${handle.provider}`);
    const otherId = handle.row.otherIds?.[0];
    if (!hook || !otherId) {
      throw new Error("no hand-hooked row with an other id");
    }
    // The suppression resolver lowercases an id before any hook sees it.
    const ask = (modelId: string) => hook({ provider: handle.provider, modelId: modelId.toLowerCase() });
    expect(ask(handle.id)).toBeUndefined();
    expect(ask(otherId)).toBeUndefined();
    expect(ask(`${handle.id}-20260630`)).toBeUndefined();
    expect(ask(`${otherId}-2026-06-30`)).toBeUndefined();
    // Only a date suffix is a snapshot: any other suffix names another model.
    expect(ask(`${handle.id}-sibling-tier`)).toEqual({ suppress: true });
  });
});

describe("player-one-models Amazon Bedrock hook", () => {
  const ask = (modelId: string) =>
    registeredHooks().get("player-one-curated-amazon-bedrock")?.({ provider: "amazon-bedrock", modelId }) as
      | { suppress: true; errorMessage?: string }
      | undefined;

  it("keeps the catalogue's rows", () => {
    expect(ask("global.anthropic.claude-opus-5-5")).toBeUndefined();
    expect(ask("deepseek.v3.2")).toBeUndefined();
    // A Geo profile row the catalogue lists is kept like any other.
    const geo = realCatalogue.where(
      "an Amazon Bedrock Geo profile row",
      (row) => row.provider === "amazon-bedrock" && bedrockGlobalProfileIdFor(row.id) !== undefined,
    );
    expect(ask(geo.id)).toBeUndefined();
  });

  it("refuses a regional pin with the Global row for the same model, and says the choice is never moved for you", () => {
    const refused = ask("eu.anthropic.claude-sonnet-4-5-20250929-v1:0");
    expect(refused?.suppress).toBe(true);
    expect(refused?.errorMessage).toContain("amazon-bedrock/global.anthropic.claude-sonnet-5-5");
    expect(refused?.errorMessage).toContain("never moved");
    // A Geo row (Kimi K3 (US)) is served too, so the refusal names what the catalogue lists, not "Global only".
    expect(refused?.errorMessage).toContain("the inference profiles and models its catalogue lists");
    expect(refused?.errorMessage).not.toContain("Global inference profile only");
    // An In-Region id names no Global twin, so the recommended row is offered.
    expect(ask("mistral.mistral-large-2407-v1:0")?.errorMessage).toContain(
      `amazon-bedrock/${realCatalogue.recommended("amazon-bedrock").id}`,
    );
  });

  it("refuses an unknown Global id with the recommended row", () => {
    expect(ask("global.example.unknown-model")?.errorMessage).toContain("is not a model Player One serves");
  });
});
