import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles.js";
import type { PlayerOneConfig } from "../../config/config.js";

let mockStore: AuthProfileStore;
let mockOrder: string[];
const githubCopilotTokenRefProfile: AuthProfileStore["profiles"][string] = {
  type: "token",
  provider: "github-copilot",
  tokenRef: { source: "env", provider: "default", id: "GITHUB_TOKEN" },
};

vi.mock("../../agents/auth-health.js", () => ({
  formatRemainingShort: () => "1h",
}));

vi.mock("../../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles.js")>()),
  isProfileInCooldown: () => false,
  resolveAuthProfileDisplayLabel: ({ profileId }: { profileId: string }) => profileId,
  resolveAuthStorePathForDisplay: () => "/tmp/auth-profiles.json",
}));

vi.mock("../../agents/model-selection.js", () => ({
  findNormalizedProviderValue: (values: Record<string, unknown> | undefined, provider: string): unknown => {
    if (!values) {
      return undefined;
    }
    return Object.entries(values).find(([key]) => key.toLowerCase() === provider.toLowerCase())?.[1];
  },
  normalizeProviderId: (provider: string) => provider.trim().toLowerCase(),
}));

vi.mock("../../agents/model-auth.js", () => ({
  ensureAuthProfileStore: () => mockStore,
  resolveUsableCustomProviderApiKey: () => null,
  resolveAuthProfileOrder: () => mockOrder,
  resolveEnvApiKey: () => null,
}));

const { formatAuthLabel, resolveAuthLabel } = await import("./directive-handling.auth.js");

async function resolveRefOnlyAuthLabel(params: {
  provider: string;
  profileId: string;
  profile:
    | (AuthProfileStore["profiles"][string] & { type: "api_key" })
    | (AuthProfileStore["profiles"][string] & { type: "token" });
  mode: "compact" | "verbose";
}) {
  mockStore.profiles = {
    [params.profileId]: params.profile,
  };
  mockOrder = [params.profileId];

  return resolveAuthLabel(params.provider, {} as PlayerOneConfig, "/tmp/models.json", undefined, params.mode);
}

describe("resolveAuthLabel ref-aware labels", () => {
  beforeEach(() => {
    mockStore = {
      version: 1,
      profiles: {},
    };
    mockOrder = [];
  });

  it("shows api-key (ref) for keyRef-only profiles in compact mode", async () => {
    const result = await resolveRefOnlyAuthLabel({
      provider: "openai",
      profileId: "openai:default",
      profile: {
        type: "api_key",
        provider: "openai",
        keyRef: { source: "env", provider: "default", id: "OPENAI_API_KEY" },
      },
      mode: "compact",
    });

    expect(result.label).toBe("openai:default api-key (ref)");
  });

  it("shows token (ref) for tokenRef-only profiles in compact mode", async () => {
    const result = await resolveRefOnlyAuthLabel({
      provider: "github-copilot",
      profileId: "github-copilot:default",
      profile: githubCopilotTokenRefProfile,
      mode: "compact",
    });

    expect(result.label).toBe("github-copilot:default token (ref)");
  });

  it("uses token:ref instead of token:missing in verbose mode", async () => {
    const result = await resolveRefOnlyAuthLabel({
      provider: "github-copilot",
      profileId: "github-copilot:default",
      profile: githubCopilotTokenRefProfile,
      mode: "verbose",
    });

    expect(result.label).toContain("github-copilot:default=token:ref");
    expect(result.label).not.toContain("token:missing");
  });

  it("omits host store paths, slot counts, ordering flags, machine status, and expiries when hideAccounts is true", async () => {
    const future = Date.now() + 3_600_000;
    const past = Date.now() - 60_000;
    mockStore = {
      version: 1,
      lastGood: { anthropic: "anthropic:two" },
      profiles: {
        "anthropic:one": {
          type: "oauth",
          provider: "anthropic",
          access: "a1", // secret-scan-ok: test fixture
          refresh: "r1", // secret-scan-ok: test fixture
          expires: future,
        },
        "anthropic:two": {
          type: "oauth",
          provider: "anthropic",
          access: "a2", // secret-scan-ok: test fixture
          refresh: "r2", // secret-scan-ok: test fixture
          expires: past,
        },
        "anthropic:key1": {
          type: "api_key",
          provider: "anthropic",
          key: "sk-test-1", // secret-scan-ok: test fixture
        },
        "anthropic:key2": {
          type: "api_key",
          provider: "anthropic",
          key: "sk-test-2", // secret-scan-ok: test fixture
        },
        "anthropic:computer": {
          type: "machine",
          provider: "anthropic",
          nodeId: "node-1",
          home: "/tmp/test-machine-home/.claude",
          status: "signed-in",
          statusAt: 1,
        },
      },
    };
    mockOrder = ["anthropic:one", "anthropic:two", "anthropic:key1", "anthropic:key2", "anthropic:computer"];

    const hidden = await resolveAuthLabel(
      "anthropic",
      {} as PlayerOneConfig,
      "/tmp/models.json",
      undefined,
      "verbose",
      true,
    );
    expect(hidden).toEqual({
      label: "OAuth, api-key, sign-in on a computer",
      source: "",
      hasStoredAccounts: true,
    });
    const formattedHidden = formatAuthLabel(hidden);
    expect(formattedHidden).toBe("OAuth, api-key, sign-in on a computer");
    expect(formattedHidden).not.toContain("auth-profiles.json");
    expect(formattedHidden).not.toContain("/tmp/");
    expect(formattedHidden).not.toContain("next");
    expect(formattedHidden).not.toContain("lastGood");
    expect(formattedHidden).not.toContain("exp");
    expect(formattedHidden).not.toContain("machine:");
    expect(formattedHidden).not.toContain("signed-in");

    const owner = await resolveAuthLabel(
      "anthropic",
      {} as PlayerOneConfig,
      "/tmp/models.json",
      undefined,
      "verbose",
      false,
    );
    expect(owner.source).toContain("auth-profiles.json:");
    expect(owner.label).toContain("anthropic:one=OAuth");
    expect(owner.label).toContain("next");
    expect(owner.label).toContain("lastGood");
    expect(owner.label).toContain("machine:signed-in");
  });
});
