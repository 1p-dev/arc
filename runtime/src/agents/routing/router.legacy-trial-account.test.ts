/**
 * A stored chain entry still naming a trial plan account by its old id, `@player-one-provider:plan-<id>`, after the
 * trial's accounts moved to Player One Trial (T-1207 two extensions, step 2; D-1201 A2: plans never rewrite pins). The
 * config and the routing table keep the entry as written; routing passes over it as `account_removed`, the reason a
 * chat is told, and falls back to the chain's next entry as normal routing does. Nothing throws, and the entry's model
 * is never marked unavailable.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setProvidersDbPathForTests } from "../providers/store.js";
import { flushRouterCaches, primeRouterCatalog, resolveRoute } from "./router.js";
import { readRoutingTable, readUnavailableModelKeys, setRoutingDbPathForTests, writeRoutingTable } from "./store.js";

const held = vi.hoisted(() => ({
  store: { version: 1, profiles: {} } as {
    version: number;
    profiles: Record<string, Record<string, unknown>>;
    arcUse?: Record<string, { allowed: boolean; by: string; at: string }>;
  },
}));
const loadModelCatalog = vi.hoisted(() => vi.fn());
vi.mock("../model-catalog.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../model-catalog.runtime.js")>()),
  loadModelCatalog: (...args: unknown[]) => loadModelCatalog(...args),
}));
vi.mock("../auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/store.js")>()),
  ensureAuthProfileStore: () => held.store,
}));

const { clearRuntimeAuthProfileStoreSnapshots } = await import("../auth-profiles/store.js");

const ROWS = [
  { provider: "anthropic", id: "claude-test-opus", contextWindow: 200_000, input: ["text"], recommended: true },
  { provider: "openai", id: "gpt-test-4", contextWindow: 200_000, input: ["text"], recommended: true },
  { provider: "vendor-on", id: "model-y", contextWindow: 200_000, input: ["text"], recommended: true },
];


async function freshStores(): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-removed-account-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  flushRouterCaches();
  loadModelCatalog.mockReset();
  loadModelCatalog.mockResolvedValue(ROWS);
  await primeRouterCatalog({});
}

/** A credential-store write in this process: what the compiled routes are keyed on. */
function storeWritten(): void {
  clearRuntimeAuthProfileStoreSnapshots();
}

afterEach(() => {
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  flushRouterCaches();
  held.store = { version: 1, profiles: {} };
});

const OLD_ACCOUNT = "player-one-provider:plan-free-trial";
const OLD_ENTRY = `anthropic/claude-test-opus@${OLD_ACCOUNT}`;

describe("a chain entry naming a moved trial account by its old id", () => {
  it("is passed over as account_removed and the chain falls back to its next entry, as written", async () => {
    await freshStores();
    held.store = {
      version: 1,
      profiles: {
        // After the move: the trial's account under its new id, and the operator's own keys.
        "player-one-trial:plan-free-trial": { type: "api_key", provider: "player-one-trial" },
        "anthropic:default": { type: "oauth", provider: "anthropic" },
        "openai:default": { type: "api_key", provider: "openai" },
      },
    };
    storeWritten();
    writeRoutingTable({ default: { models: [OLD_ENTRY, "openai/gpt-test-4"] } });

    const route = resolveRoute({ cfg: {}, context: {} });
    expect(route.primary?.provider).toBe("openai");
    expect(route.dropped ?? []).toContainEqual({ ref: OLD_ENTRY, reason: "account_removed", wasPrimary: true });
    expect(readUnavailableModelKeys().has("anthropic/claude-test-opus")).toBe(false);
    // Routing never rewrites the stored entry: the pin stays as written.
    expect(readRoutingTable().default).toEqual({ models: [OLD_ENTRY, "openai/gpt-test-4"] });
  });
});
