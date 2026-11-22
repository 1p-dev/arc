import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ resolveCopilotApiBase: vi.fn(async () => ({ token: "t", baseUrl: "b" })) }));
vi.mock("./github-copilot-host.js", () => ({ resolveCopilotApiBase: mocks.resolveCopilotApiBase }));

const { endpointServesProvider, prepareProviderDispatch } = await import("./provider-dispatch-prepare.js");
const { providerNeedsDispatchSeam } = await import("./provider-dispatch.js");

/** Spellings the account lookup reads as GitHub Copilot's id (security review of lane O3, finding 1). */
const COPILOT_SPELLINGS = ["github-copilot", "GitHub-Copilot", "GITHUB-COPILOT", " github-copilot "];

beforeEach(() => vi.clearAllMocks());

describe("endpointServesProvider", () => {
  it("serves GitHub Copilot's accounts to a harness session's key alone, and every other provider to any key", () => {
    expect(endpointServesProvider("github-copilot", { harness: true })).toBe(true);
    expect(endpointServesProvider("github-copilot", { harness: false })).toBe(false);
    expect(endpointServesProvider("openai", { harness: false })).toBe(true);
    expect(endpointServesProvider("kimi", { harness: true })).toBe(true);
  });

  it("holds every spelling of Copilot's id to a harness session's key", () => {
    for (const provider of COPILOT_SPELLINGS) {
      expect(endpointServesProvider(provider, { harness: false }), provider).toBe(false);
    }
  });
});

describe("prepareProviderDispatch and the dispatch seam", () => {
  it("reads the account's host for every spelling of Copilot's id, and marks it as needing the seam", async () => {
    for (const provider of COPILOT_SPELLINGS) {
      mocks.resolveCopilotApiBase.mockClear();
      await prepareProviderDispatch({ provider, apiKey: "github_pat_fixture" }); // secret-scan-ok: inert fixture
      expect(mocks.resolveCopilotApiBase, provider).toHaveBeenCalledOnce();
      expect(providerNeedsDispatchSeam(provider), provider).toBe(true);
    }
  });

  it("reads nothing for another provider, nor for a name that only contains Copilot's", async () => {
    for (const provider of ["openai", "github-copilot-evil", "copilot", "github_copilot"]) {
      await prepareProviderDispatch({ provider, apiKey: "sk-fixture" }); // secret-scan-ok: inert fixture
      expect(providerNeedsDispatchSeam(provider), provider).toBe(false);
    }
    expect(mocks.resolveCopilotApiBase).not.toHaveBeenCalled();
  });
});
