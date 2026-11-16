import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import {
  activateSecretsRuntimeSnapshot,
  clearSecretsRuntimeSnapshot,
  prepareSecretsRuntimeSnapshot,
} from "../secrets/runtime.js";
import { withFetchPreconnect } from "../test-utils/fetch-mock.js";
import { createPlayerOneTools } from "./player-one-tools.js";

vi.mock("../plugins/tools.js", () => ({
  resolvePluginTools: () => [],
}));

// The provider access seam: only the providers a test connects can serve.
// Web search and web fetch's Firecrawl step read it when they run; the runtime
// snapshot resolves no search key (plan one-provider-connection, phase 4).
const access = vi.hoisted(() => ({ connected: new Set<string>() }));

vi.mock("./providers/provider-access.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./providers/provider-access.js")>();
  return {
    ...actual,
    providerAccessStatus: ({ provider }: { provider: string }) =>
      access.connected.has(provider)
        ? { ok: true, provider, profileId: `${provider}:default` }
        : { ok: false, provider, reason: "not-connected" },
    resolveProviderAccess: async ({ provider }: { provider: string }) =>
      access.connected.has(provider)
        ? {
            ok: true,
            provider,
            apiKey: `fixture-${provider}-connection-key`, // secret-scan-ok: inert fixture
            profileId: `${provider}:default`,
          }
        : { ok: false, provider, reason: "not-connected" },
  };
});

function asConfig(value: unknown): PlayerOneConfig {
  return value as PlayerOneConfig;
}

function findTool(name: string, config: PlayerOneConfig) {
  const allTools = createPlayerOneTools({ config, sandboxed: true });
  const tool = allTools.find((candidate) => candidate.name === name);
  expect(tool).toBeDefined();
  if (!tool) {
    throw new Error(`missing ${name} tool`);
  }
  return tool;
}

function makeHeaders(map: Record<string, string>): { get: (key: string) => string | null } {
  return {
    get: (key) => map[key.toLowerCase()] ?? null,
  };
}

async function prepareAndActivate(params: { config: PlayerOneConfig; env?: NodeJS.ProcessEnv }) {
  const snapshot = await prepareSecretsRuntimeSnapshot({
    config: params.config,
    env: params.env,
    agentDirs: ["/tmp/player-one-agent-main"],
    loadAuthStore: () => ({ version: 1, profiles: {} }),
  });
  activateSecretsRuntimeSnapshot(snapshot);
  return snapshot;
}

describe("1p tools runtime web metadata wiring", () => {
  const priorFetch = global.fetch;

  afterEach(() => {
    global.fetch = priorFetch;
    access.connected.clear();
    clearSecretsRuntimeSnapshot();
  });

  it("auto searches on Gemini when Google's connection is the first that serves", async () => {
    access.connected.add("google");
    const snapshot = await prepareAndActivate({ config: asConfig({ tools: { web: { search: {} } } }) });

    expect(snapshot.webTools.search.providerSource).toBe("auto-detect");
    expect(snapshot.webTools.search.diagnostics).toEqual([]);

    const mockFetch = vi.fn((_input?: unknown, _init?: unknown) =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            candidates: [
              {
                content: { parts: [{ text: "runtime gemini ok" }] },
                groundingMetadata: { groundingChunks: [] },
              },
            ],
          }),
      } as Response),
    );
    global.fetch = withFetchPreconnect(mockFetch);

    const webSearch = findTool("web_search", snapshot.config);
    const result = await webSearch.execute("call-runtime-search", { query: "runtime search" });

    expect(mockFetch).toHaveBeenCalled();
    expect(String(mockFetch.mock.calls[0]?.[0])).toContain("generativelanguage.googleapis.com");
    const headers = new Headers((mockFetch.mock.calls[0]?.[1] as RequestInit | undefined)?.headers);
    expect(headers.get("x-goog-api-key")).toBe("fixture-google-connection-key"); // secret-scan-ok: inert fixture
    expect((result.details as { provider?: string }).provider).toBe("gemini");
  });

  it("skips Firecrawl when web fetch's Firecrawl step is switched off, even with Firecrawl connected", async () => {
    access.connected.add("firecrawl");
    const snapshot = await prepareAndActivate({
      config: asConfig({ tools: { web: { fetch: { firecrawl: { enabled: false } } } } }),
    });

    expect(snapshot.webTools.fetch.firecrawl.active).toBe(false);

    const mockFetch = vi.fn((_input?: unknown, _init?: unknown) =>
      Promise.resolve({
        ok: true,
        status: 200,
        headers: makeHeaders({ "content-type": "text/html; charset=utf-8" }),
        text: () =>
          Promise.resolve("<html><body><article><h1>Runtime Off</h1><p>Use direct fetch.</p></article></body></html>"),
      } as Response),
    );
    global.fetch = withFetchPreconnect(mockFetch);

    const webFetch = findTool("web_fetch", snapshot.config);
    await webFetch.execute("call-runtime-fetch", { url: "https://example.com/runtime-off" });

    expect(mockFetch).toHaveBeenCalled();
    expect(mockFetch.mock.calls[0]?.[0]).toBe("https://example.com/runtime-off");
    expect(mockFetch.mock.calls.map((call) => String(call[0])).join(" ")).not.toContain("api.firecrawl.dev");
  });
});
