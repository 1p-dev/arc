import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearDiscoveredModelMetadata,
  discoveredRowsServingCanonical,
  setDiscoveredModelMetadata,
} from "../../agents/providers/discovered-model-metadata.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import { providersHandlers } from "./providers.js";

const discoveryCache = await vi.importActual<typeof import("../../agents/providers/discovery-cache.js")>(
  "../../agents/providers/discovery-cache.js",
);

// A router removed, switched off, taken off discovery or moved to another address keeps no row for routing from the
// moment the operator does it, not from the next discovery pass (#758 review P1-4). The store is real (a temp file).

vi.mock("../../agents/model-provider-cache.js", () => ({
  flushModelProviderCaches: vi.fn(() => ({ cleared: [], failed: [] })),
}));
vi.mock("./disconnect-references.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./disconnect-references.js")>()),
  disconnectGate: vi.fn(async () => ({ go: true })),
}));
vi.mock("../../vault/provider-credentials.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../vault/provider-credentials.js")>()),
  deleteProviderVaultCredentials: async () => [],
}));
vi.mock("../../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles.js")>()),
  deleteAuthProfilesForProvider: vi.fn(async () => ({ status: "updated", removedProfiles: [] })),
}));
// A discovery save asks the router again; these tests never reach a network.
vi.mock("../../agents/providers/discovery-cache.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/providers/discovery-cache.js")>()),
  refreshProviderDiscovery: vi.fn(async () => {}),
}));

const OPUS = "anthropic/claude-opus-5-5";

async function call(method: string, params: Record<string, unknown>): Promise<boolean | undefined> {
  const respond = vi.fn();
  await providersHandlers[method]({
    params,
    respond: respond as never,
    context: {} as never,
    client: null,
    req: { type: "req", id: "req-1", method },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0]?.[0] as boolean | undefined;
}

const serving = () => discoveredRowsServingCanonical(OPUS).map((row) => `${row.provider}/${row.id}`);

describe("provider writes drop a router's rows for routing", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "providers-router-rows-"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
    for (const id of ["router-a", "router-b"]) {
      upsertProvider(
        { id, type: "openai_compat", baseUrl: `http://${id}/v1`, enabled: true, discovery: true },
        "operator",
      );
    }
    clearDiscoveredModelMetadata();
    setDiscoveredModelMetadata("router-a", "claude-opus-5-5", { canonicalRef: OPUS });
    setDiscoveredModelMetadata("router-b", "claude-opus-5-5", { canonicalRef: OPUS });
  });

  afterEach(() => {
    discoveryCache.resetDiscoveryCacheForTests();
    clearDiscoveredModelMetadata();
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** What router-a's last discovery listed, as the real refresh records it (the handlers' own refresh is stubbed). */
  async function seedListed(): Promise<void> {
    await discoveryCache.refreshProviderDiscovery({
      discover: {
        ollama: vi.fn(async () => []),
        openaiCompat: vi.fn(async () => [
          {
            id: "claude-opus-5-5",
            name: "claude-opus-5-5",
            reasoning: true,
            input: ["text" as const],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 200_000,
            maxTokens: 32_000,
          },
        ]),
      },
      providers: [
        {
          id: "router-a",
          type: "openai_compat",
          baseUrl: "http://router-a/v1",
          enabled: true,
          discovery: true,
          position: 0,
        },
      ],
      resolveApiKeys: () => ({}),
      now: 1,
    });
    expect(discoveryCache.getDiscoveredModels("router-a")).toHaveLength(1);
  }

  it("providers.delete forgets the router's last list, so no pass records it again", async () => {
    await seedListed();
    expect(await call("providers.delete", { id: "router-a" })).toBe(true);
    expect(discoveryCache.getDiscoveredModels("router-a")).toEqual([]);
  });

  it("providers.set moving the router forgets the old endpoint's list", async () => {
    await seedListed();
    const provider = { id: "router-a", type: "openai_compat", baseUrl: "http://elsewhere/v1", discovery: true };
    expect(await call("providers.set", { provider })).toBe(true);
    expect(discoveryCache.getDiscoveredModels("router-a")).toEqual([]);
  });

  it("providers.set saving the router unchanged keeps its list", async () => {
    await seedListed();
    const provider = { id: "router-a", type: "openai_compat", baseUrl: "http://router-a/v1", discovery: true };
    expect(await call("providers.set", { provider })).toBe(true);
    expect(discoveryCache.getDiscoveredModels("router-a")).toHaveLength(1);
  });

  it("providers.delete", async () => {
    expect(await call("providers.delete", { id: "router-a" })).toBe(true);
    expect(serving()).toEqual(["router-b/claude-opus-5-5"]);
  });

  it("providers.setEnabled off", async () => {
    expect(await call("providers.setEnabled", { id: "router-a", enabled: false })).toBe(true);
    expect(serving()).toEqual(["router-b/claude-opus-5-5"]);
  });

  it("providers.set taking the router off discovery", async () => {
    const provider = { id: "router-a", type: "openai_compat", baseUrl: "http://router-a/v1", discovery: false };
    expect(await call("providers.set", { provider })).toBe(true);
    expect(serving()).toEqual(["router-b/claude-opus-5-5"]);
  });

  it("providers.set moving the router to another address", async () => {
    const provider = { id: "router-a", type: "openai_compat", baseUrl: "http://elsewhere/v1", discovery: true };
    expect(await call("providers.set", { provider })).toBe(true);
    expect(serving()).toEqual(["router-b/claude-opus-5-5"]);
  });

  it("providers.set saving the same router unchanged keeps its rows", async () => {
    const provider = { id: "router-a", type: "openai_compat", baseUrl: "http://router-a/v1", discovery: true };
    expect(await call("providers.set", { provider })).toBe(true);
    expect(serving()).toEqual(["router-a/claude-opus-5-5", "router-b/claude-opus-5-5"]);
  });
});
