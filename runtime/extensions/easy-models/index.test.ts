import { beforeEach, describe, expect, it, vi } from "vitest";
import { getProviderEnvVars } from "../../src/secrets/provider-env-vars.js";
import { fixtureModel, realCatalogue, useFixtureCatalogue } from "../../test/helpers/models.js";
import type { AuthState } from "./auth-state.js";

// The hooks read the credential from the auth store on disk; the test decides
// it instead, so no case depends on the machine's own store.
const authState = vi.hoisted(() => ({ value: "present" as AuthState, calls: [] as Array<[string[], string[]]> }));
vi.mock("./auth-state.js", () => ({
  providerAuthState: (providerIds: readonly string[], envVars: readonly string[] = []) => {
    authState.calls.push([[...providerIds], [...envVars]]);
    return authState.value;
  },
}));

import easyModelsPlugin from "./index.js";

type SuppressHook = (ctx: { provider: string; modelId: string }) => { suppress: true } | undefined;

function registeredHooks(): Map<string, SuppressHook> {
  const hooks = new Map<string, SuppressHook>();
  easyModelsPlugin.register({
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    registerProvider: (provider: { id: string; suppressBuiltInModel: SuppressHook }) => {
      hooks.set(provider.id, provider.suppressBuiltInModel);
    },
  } as never);
  return hooks;
}

describe("easy-models generic hook: curated providers with no hook of their own", () => {
  useFixtureCatalogue();

  beforeEach(() => {
    authState.value = "present";
    authState.calls.length = 0;
  });

  const hook = (): SuppressHook => {
    const found = registeredHooks().get("easy-curated-catalogue");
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
    expect(hook()({ provider: "easy-uncurated-provider", modelId: "any-model" })).toBeUndefined();
  });
});

describe("easy-models generic hook on the shipped catalogue", () => {
  beforeEach(() => {
    authState.value = "absent";
    authState.calls.length = 0;
  });

  it("leaves the providers with their own hook to that hook", () => {
    const hooks = registeredHooks();
    const generic = hooks.get("easy-curated-catalogue");
    // anthropic is curated and dispatchable here, and its own hook is
    // deliberately credential-independent: the generic hook must not add a
    // credential gate on top of it.
    const anthropic = realCatalogue.recommended("anthropic");
    expect(generic?.({ provider: anthropic.provider, modelId: anthropic.id })).toBeUndefined();
    expect(
      hooks.get("easy-curated-anthropic")?.({ provider: anthropic.provider, modelId: anthropic.id }),
    ).toBeUndefined();
  });
});
