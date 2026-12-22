/**
 * D-1207 done-gate gap B: `providers.delete` of a keyless provider (no stored auth profile) strips
 * its `<provider>:config` id from every account pool so no dead id remains in Default Pool.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeProvidersStore,
  getProvider,
  setProvidersDbPathForTests,
  upsertProvider,
} from "../../agents/providers/store.js";
import { DEFAULT_ACCOUNT_POOL_ID, readAccountPool, writeAccountPool } from "../../agents/routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";

vi.mock("./disconnect-references.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./disconnect-references.js")>()),
  disconnectGate: vi.fn(async () => ({ go: true })),
}));
vi.mock("../../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles.js")>()),
  deleteAuthProfilesForProvider: vi.fn(async () => ({
    status: "updated" as const,
    removedProfiles: [],
    derivedProfiles: [],
  })),
}));
vi.mock("../../vault/provider-credentials.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../vault/provider-credentials.js")>()),
  deleteProviderVaultCredentials: vi.fn(async () => []),
}));
vi.mock("../../agents/model-provider-cache.js", () => ({
  flushModelProviderCaches: vi.fn(() => ({ cleared: [], failed: [] })),
}));

const { providersHandlers } = await import("./providers.js");

let tmpDir = "";

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "t1207-providers-delete-config-"));
  closeProvidersStore();
  closeRoutingStore();
  setProvidersDbPathForTests(path.join(tmpDir, "providers.db"));
  setRoutingDbPathForTests(path.join(tmpDir, "routing.db"));
});

afterEach(() => {
  closeProvidersStore();
  closeRoutingStore();
  setProvidersDbPathForTests(null);
  setRoutingDbPathForTests(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("providers.delete strips keyless :config ids from account pools (D-1207 gap B)", () => {
  it("removes <provider>:config from Default and named pools even when no auth profiles were stored", async () => {
    upsertProvider(
      {
        id: "ollama",
        type: "ollama",
        baseUrl: "http://127.0.0.1:11434",
        api: "ollama",
        enabled: true,
        discovery: true,
      },
      "operator",
    );
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:a", "ollama:config"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["ollama:config", "openai:b"],
      strategy: { kind: "inherit" },
    });

    const unconfirmed = vi.fn();
    await providersHandlers["providers.delete"]({
      params: { id: "ollama" },
      respond: unconfirmed as never,
      context: {} as never,
      client: null,
      req: { type: "req", id: "1", method: "providers.delete" },
      isWebchatConnect: () => false,
    });
    expect(unconfirmed.mock.calls[0]?.[0]).toBe(false);
    expect(unconfirmed.mock.calls[0]?.[2]).toMatchObject({
      code: "pool_disconnect_confirm",
      details: {
        pools: [
          { id: DEFAULT_ACCOUNT_POOL_ID, name: "Default Pool" },
          { id: "g1", name: "G1" },
        ],
      },
    });
    expect(getProvider("ollama")).toBeDefined();

    const stale = vi.fn();
    await providersHandlers["providers.delete"]({
      params: { id: "ollama", confirmPoolIds: [DEFAULT_ACCOUNT_POOL_ID] },
      respond: stale as never,
      context: {} as never,
      client: null,
      req: { type: "req", id: "2", method: "providers.delete" },
      isWebchatConnect: () => false,
    });
    expect(stale.mock.calls[0]?.[0]).toBe(false);
    expect(stale.mock.calls[0]?.[2]).toMatchObject({ code: "pool_disconnect_confirm" });
    expect(getProvider("ollama")).toBeDefined();

    const respond = vi.fn();
    await providersHandlers["providers.delete"]({
      params: { id: "ollama", confirmPoolIds: [DEFAULT_ACCOUNT_POOL_ID, "g1"] },
      respond: respond as never,
      context: {} as never,
      client: null,
      req: { type: "req", id: "3", method: "providers.delete" },
      isWebchatConnect: () => false,
    });

    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect(getProvider("ollama")).toBeUndefined();
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["anthropic:a"]);
    expect(readAccountPool("g1")?.accountOrder).toEqual(["openai:b"]);
  });
});
