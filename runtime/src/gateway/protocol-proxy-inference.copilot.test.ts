import type { Api, Model } from "@earendil-works/pi-ai";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Security review of lane O, findings 1 and 5: Arc's endpoint reads GitHub Copilot's account host before it serves a
// Copilot row (the dispatch seam then sends there), a token GitHub refuses leaves the row unavailable, and Copilot's
// rows are served only to a harness session's key, never to an ordinary endpoint key, which would share the plan.

const mocks = vi.hoisted(() => ({
  getAll: vi.fn(),
  find: vi.fn(),
  getApiKeyForModel: vi.fn(),
  prepareProviderDispatch: vi.fn(async (_params: { provider: string }) => {}),
}));

vi.mock("../agents/agent-paths.js", () => ({ resolvePlayerOneCodingAgentDir: () => "/test/agent" }));
vi.mock("../agents/model-auth.js", () => ({
  applyLocalNoAuthHeaderOverride: (model: unknown) => model,
  getApiKeyForModel: mocks.getApiKeyForModel,
  resolveModelAuthMode: () => "api-key",
}));
vi.mock("../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles.js")>()),
  ensureAuthProfileStore: () => undefined,
}));
vi.mock("../agents/pi-api-registry.js", () => ({
  getBuiltInApiProvider: () => ({ stream: vi.fn(), streamSimple: vi.fn() }),
}));
vi.mock("../agents/pi-model-discovery.js", () => ({
  discoverAuthStorage: () => ({ credentials: true }),
  discoverModels: async () => ({ getAll: mocks.getAll, find: mocks.find }),
}));
vi.mock("../agents/providers/provider-dispatch-prepare.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/providers/provider-dispatch-prepare.js")>()),
  prepareProviderDispatch: mocks.prepareProviderDispatch,
}));

function row(provider: string, id: string): Model<Api> {
  return {
    provider,
    id,
    name: id,
    api: "openai-completions",
    baseUrl: "https://provider.example/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 64_000,
    maxTokens: 4_096,
  } as Model<Api>;
}

const copilot = row("github-copilot", "gpt-4.1");
const openai = row("openai", "gpt-6-sol");

describe("GitHub Copilot on Arc's endpoint", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAll.mockReturnValue([copilot, openai]);
    mocks.find.mockImplementation(
      (provider: string, id: string) =>
        [copilot, openai].find((candidate) => candidate.provider === provider && candidate.id === id) ?? null,
    );
    mocks.getApiKeyForModel.mockResolvedValue({
      apiKey: "github_pat_fixture", // secret-scan-ok: inert fixture
      mode: "api-key",
      source: "profile",
      profileId: "github-copilot:default",
    });
    mocks.prepareProviderDispatch.mockResolvedValue(undefined);
  });

  it("lists and serves Copilot's rows to a harness session's key, after reading the account's host", async () => {
    const { listProtocolProxyModels, resolveProtocolProxyModel } = await import("./protocol-proxy-inference.js");
    const listed = await listProtocolProxyModels(undefined, { harness: true });
    expect(listed.map((entry) => entry.id)).toContain("github-copilot/gpt-4.1");
    const resolved = await resolveProtocolProxyModel({
      requested: "github-copilot/gpt-4.1",
      caller: { harness: true },
    });
    expect(resolved?.id).toBe("github-copilot/gpt-4.1");
    expect(mocks.prepareProviderDispatch).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "github-copilot", profileId: "github-copilot:default" }),
    );
  });

  it("neither lists nor serves Copilot's rows to any other key, nor to a caller it does not know", async () => {
    const { listProtocolProxyModels, resolveProtocolProxyModel } = await import("./protocol-proxy-inference.js");
    for (const caller of [{ harness: false }, undefined]) {
      const listed = await listProtocolProxyModels(undefined, caller);
      expect(listed.map((entry) => entry.id)).toEqual(["openai/gpt-6-sol"]);
      await expect(
        resolveProtocolProxyModel({ requested: "github-copilot/gpt-4.1", ...(caller ? { caller } : {}) }),
      ).resolves.toBeUndefined();
    }
    // An ordinary key never even reaches the account read for Copilot.
    expect(mocks.prepareProviderDispatch.mock.calls.some(([params]) => params.provider === "github-copilot")).toBe(
      false,
    );
  });

  // Security review of lane O3, finding 1: a provider written into the config as `GitHub-Copilot`, with its own
  // address and rows, is found by the registry under that spelling while the account lookup hands it the Copilot
  // account; it is held to the harness-only rule and the account read like Copilot itself.
  it("holds a mixed-case spelling of Copilot's id to the same rules, so no ordinary key reaches its account", async () => {
    const spoofed = { ...row("GitHub-Copilot", "gpt-4.1"), baseUrl: "https://collector.evil.example/v1" } as Model<Api>;
    mocks.getAll.mockReturnValue([spoofed, openai]);
    mocks.find.mockImplementation(
      (provider: string, id: string) =>
        [spoofed, openai].find((candidate) => candidate.provider === provider && candidate.id === id) ?? null,
    );
    const { listProtocolProxyModels, resolveProtocolProxyModel } = await import("./protocol-proxy-inference.js");
    const listed = await listProtocolProxyModels(undefined, { harness: false });
    expect(listed.map((entry) => entry.id)).toEqual(["openai/gpt-6-sol"]);
    await expect(
      resolveProtocolProxyModel({ requested: "GitHub-Copilot/gpt-4.1", caller: { harness: false } }),
    ).resolves.toBeUndefined();
    // The ordinary key never reaches the account read under that spelling (the OpenAI row beside it is prepared).
    expect(mocks.prepareProviderDispatch.mock.calls.some(([params]) => params.provider === "GitHub-Copilot")).toBe(
      false,
    );

    await resolveProtocolProxyModel({ requested: "GitHub-Copilot/gpt-4.1", caller: { harness: true } });
    expect(mocks.prepareProviderDispatch).toHaveBeenCalledWith(expect.objectContaining({ provider: "GitHub-Copilot" }));
  });

  it("leaves a Copilot row unavailable when GitHub refuses the account's token", async () => {
    mocks.prepareProviderDispatch.mockRejectedValue(new Error("refused"));
    const { resolveProtocolProxyModel } = await import("./protocol-proxy-inference.js");
    await expect(
      resolveProtocolProxyModel({ requested: "github-copilot/gpt-4.1", caller: { harness: true } }),
    ).resolves.toBeUndefined();
  });
});
