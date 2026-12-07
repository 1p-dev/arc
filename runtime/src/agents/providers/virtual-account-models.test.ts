import { afterEach, describe, expect, it, vi } from "vitest";
import { curatedRowsForProvider } from "../../catalog/curated-models.js";
import type { AuthProfileStore, VirtualAccountCredential } from "../auth-profiles/types.js";
import { clearDiscoveredModelMetadata, getDiscoveredModelMetadata } from "./discovered-model-metadata.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  type VirtualAccountAdapter,
} from "./virtual-account-adapter.js";
import {
  clearVirtualAccountModelEffortsForTests,
  registerVirtualAccountProviders,
  setVirtualAccountModelEfforts,
  synthesizeVirtualAccountModel,
  synthesizeVirtualAccountProviderModels,
} from "./virtual-account-models.js";

function stubCliProxyAdapter(): VirtualAccountAdapter {
  return {
    id: "cliproxy",
    listAccounts: async () => [],
    nameAccounts: async () => ({ ok: true, results: [] }),
    prepareRequest: () => null,
    fetchAccountUsage: async () => ({ provider: "cliproxy", displayName: "CLIProxyAPI", windows: [] }),
    classifyError: () => ({
      kind: "upstream_error",
      retryable: false,
      reason: "test",
      trace: { connectionProfileId: "cliproxy:default", status: 500 },
    }),
    connectionHealth: () => ({ healthy: true }),
  };
}

afterEach(() => {
  clearVirtualAccountAdaptersForTests();
  clearVirtualAccountModelEffortsForTests();
  clearDiscoveredModelMetadata();
});

describe("virtual-account-models synthesizer", () => {
  it("synthesizes google-antigravity models enriched from verified anthropic/google curated rows", () => {
    const anthropicRow = curatedRowsForProvider("anthropic").find((row) => row.api && row.cost);
    const googleRow = curatedRowsForProvider("google").find((row) => row.api && row.cost);
    expect(anthropicRow).toBeDefined();
    expect(googleRow).toBeDefined();

    const claudeModelId = `${anthropicRow!.id}-high`;
    const synthesizedClaude = synthesizeVirtualAccountModel({
      provider: "google-antigravity",
      modelId: claudeModelId,
      accountKind: "subscription",
      effortDefinition: { levels: ["low", "medium", "high"], zeroAllowed: true },
    });

    expect(synthesizedClaude.definition.id).toBe(claudeModelId);
    expect(synthesizedClaude.definition.name).toBe(anthropicRow!.name);
    expect(synthesizedClaude.definition.contextWindow).toBe(anthropicRow!.contextWindow);
    expect(synthesizedClaude.definition.maxTokens).toBe(anthropicRow!.maxTokens);
    // Antigravity must never use Claude's native anthropic-messages wire.
    expect(synthesizedClaude.definition.api).toBe("openai-completions");
    expect(synthesizedClaude.definition.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    expect(synthesizedClaude.canonicalRef).toBe(`anthropic/${anthropicRow!.id}`);
    expect(synthesizedClaude.effortCeiling).toBe("high");
    expect(synthesizedClaude.effortWithoutOff).toBeUndefined();
    expect(synthesizedClaude.contextWindowKnown).toBe(true);

    const claudeLow = synthesizeVirtualAccountModel({
      provider: "google-antigravity",
      modelId: `${anthropicRow!.id}-low`,
      accountKind: "subscription",
    });
    expect(claudeLow.definition.name).toBe(anthropicRow!.name);
    expect(claudeLow.canonicalRef).toBe(`anthropic/${anthropicRow!.id}`);
    expect(claudeLow.effortCeiling).toBe("low");

    const geminiModelId = `${googleRow!.id}-xhigh`;
    const synthesizedGemini = synthesizeVirtualAccountModel({
      provider: "google-antigravity",
      modelId: geminiModelId,
      accountKind: "subscription",
      effortDefinition: { levels: ["low", "medium", "high", "xhigh"], zeroAllowed: false },
    });

    expect(synthesizedGemini.definition.id).toBe(geminiModelId);
    expect(synthesizedGemini.definition.name).toBe(googleRow!.name);
    expect(synthesizedGemini.definition.contextWindow).toBe(googleRow!.contextWindow);
    expect(synthesizedGemini.canonicalRef).toBe(`google/${googleRow!.id}`);
    expect(synthesizedGemini.effortCeiling).toBe("xhigh");
    expect(synthesizedGemini.routerEffortLevels).toEqual(["low", "medium", "high", "xhigh"]);
    expect(synthesizedGemini.effortWithoutOff).toBe(true);

    const geminiTieredXhigh = synthesizeVirtualAccountModel({
      provider: "google-antigravity",
      modelId: `${googleRow!.id}-tiered-xhigh`,
      accountKind: "subscription",
    });
    expect(geminiTieredXhigh.definition.name).toBe(`${googleRow!.name} (Tiered)`);
    expect(geminiTieredXhigh.effortCeiling).toBe("xhigh");
    expect(geminiTieredXhigh.routerEffortLevels).toEqual(["xhigh"]);
    expect(geminiTieredXhigh.variant).toBe(true);
  });

  it("falls back safely for unknown models without fabricating curated capabilities", () => {
    const unknown = synthesizeVirtualAccountModel({
      provider: "google-antigravity",
      modelId: "custom-experimental-model",
      accountKind: "subscription",
    });

    expect(unknown.definition.id).toBe("custom-experimental-model");
    expect(unknown.definition.api).toBe("openai-completions");
    expect(unknown.canonicalRef).toBeUndefined();
    expect(unknown.contextWindowKnown).toBe(false);
    expect(unknown.maxTokensKnown).toBe(false);
  });

  it("registers google-antigravity models into ModelRegistry while preserving existing curated provider rows", () => {
    const anthropicRow = curatedRowsForProvider("anthropic").find((row) => row.api && row.cost)!;
    const googleRow = curatedRowsForProvider("google").find((row) => row.api && row.cost)!;

    setVirtualAccountModelEfforts("antigravity", {
      [`${googleRow.id}-xhigh`]: { levels: ["medium", "high", "xhigh"], zeroAllowed: false },
    });

    const antigravityAccount: VirtualAccountCredential = {
      type: "api_key",
      provider: "google-antigravity",
      keyRef: { source: "vault", provider: "default", id: "router-client:cliproxy" },
      accountKind: "subscription",
      servedModels: [googleRow.id, `${anthropicRow.id}-high`],
      servedKinds: ["chat", "image-description", "pdf-reading"],
      wireModelIds: { [googleRow.id]: `${googleRow.id}-xhigh` },
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a8",
        ref: "ag-ref-1",
        label: "CLIProxyAPI",
      },
    };

    const anthropicAccount: VirtualAccountCredential = {
      type: "api_key",
      provider: "anthropic",
      keyRef: { source: "vault", provider: "default", id: "router-client:cliproxy" },
      accountKind: "subscription",
      servedModels: [anthropicRow.id],
      servedKinds: ["chat", "image-description", "pdf-reading"],
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a1",
        ref: "claude-ref-1",
        label: "CLIProxyAPI",
      },
    };

    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "google-antigravity:via:cliproxy:a8": antigravityAccount,
        "anthropic:via:cliproxy:a1": anthropicAccount,
      },
    };

    const registerProvider = vi.fn();
    const fakeRegistry = {
      registerProvider,
      getAll: () => [
        {
          provider: "anthropic",
          id: anthropicRow.id,
          name: anthropicRow.name,
          api: "anthropic-messages",
          baseUrl: "https://api.anthropic.com",
          reasoning: anthropicRow.reasoning,
          input: ["text", "image"] as Array<"text" | "image">,
          cost: anthropicRow.cost!,
          contextWindow: anthropicRow.contextWindow,
          maxTokens: anthropicRow.maxTokens,
        },
      ],
    };

    registerVirtualAccountAdapter(stubCliProxyAdapter());
    registerVirtualAccountProviders(
      fakeRegistry as unknown as Parameters<typeof registerVirtualAccountProviders>[0],
      store,
    );

    // Anthropic already has its curated row, so registerProvider is called ONLY for google-antigravity.
    expect(registerProvider).toHaveBeenCalledTimes(1);
    const [registeredProvider, config] = registerProvider.mock.calls[0];
    expect(registeredProvider).toBe("google-antigravity");
    expect(config.models.map((m: { id: string }) => m.id)).toEqual([googleRow.id, `${anthropicRow.id}-high`]);

    // Effort cap from `/v8/management/routing/model-definitions/antigravity` resolved via wireModelIds!
    const geminiMeta = getDiscoveredModelMetadata("google-antigravity", googleRow.id);
    expect(geminiMeta?.canonicalRef).toBe(`google/${googleRow.id}`);
    expect(geminiMeta?.effortCeiling).toBe("xhigh");
    expect(geminiMeta?.effortWithoutOff).toBe(true);

    // Deduplicates models across multiple accounts of the same provider.
    const deduped = synthesizeVirtualAccountProviderModels({
      provider: "google-antigravity",
      accounts: [antigravityAccount, antigravityAccount],
    });
    expect(deduped).toHaveLength(2);
  });

  it("skips registering virtual-account models when the adapter itself is not registered", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "google-antigravity:via:cliproxy:a8": {
          type: "api_key",
          provider: "google-antigravity",
          key: "router-key", // secret-scan-ok: inert fixture
          accountKind: "subscription",
          servedModels: ["gemini-4-neon"],
          servedKinds: ["chat"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a8",
            ref: "ref-a8",
            label: "CLIProxyAPI",
          },
        },
      },
    };
    const registerProvider = vi.fn();
    registerVirtualAccountProviders(
      { registerProvider, getAll: () => [] } as unknown as Parameters<typeof registerVirtualAccountProviders>[0],
      store,
    );
    expect(registerProvider).not.toHaveBeenCalled();
  });
});
