import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearDiscoveredModelMetadata,
  discoveredRowsServingCanonical,
  setDiscoveredModelMetadata,
} from "../../agents/providers/router-feature-carry.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import { providersHandlers } from "./providers.js";

// A router removed, switched off, taken off discovery or moved to another address keeps no row for routing from the
// moment the operator does it, not from the next discovery pass (#758 review P1-4). The store is real (a temp file).

vi.mock("../../agents/model-provider-cache.js", () => ({
  flushModelProviderCaches: vi.fn(() => ({ cleared: [], failed: [] })),
}));
vi.mock("./disconnect-references.js", () => ({ disconnectGate: vi.fn(async () => ({ go: true })) }));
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
    clearDiscoveredModelMetadata();
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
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
